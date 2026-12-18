//! D3D11 video processing on the WGC capture device, before CPU readback.

use std::{mem::ManuallyDrop, slice};

use windows::{
    core::{Interface, BOOL},
    Win32::{
        Foundation::RECT,
        Graphics::{
            Direct3D11::*,
            Dxgi::Common::{
                DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601, DXGI_FORMAT,
                DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_NV12, DXGI_RATIONAL, DXGI_SAMPLE_DESC,
            },
        },
    },
};

use super::{copy_packed_rows, ColorFormat, Error, Frame, ReadMapping, ReadbackInfo};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct VideoSize {
    source: (u32, u32),
    output: (u32, u32),
    fps: u32,
}

/// Per-capture cache. The output and staging textures are both NV12 at the
/// selected resolution, so no full-size BGRA buffer needs to enter RAM.
#[derive(Default)]
pub struct GpuVideoReadback {
    pipeline: Option<Pipeline>,
}

impl GpuVideoReadback {
    pub fn read(
        &mut self,
        frame: &Frame<'_>,
        width: u32,
        height: u32,
        fps: u32,
        output: &mut Vec<u8>,
    ) -> Result<ReadbackInfo, Error> {
        if frame.color_format() != ColorFormat::Bgra8 {
            return Err(Error::UnsupportedVideoConversion);
        }
        let size = VideoSize {
            source: (frame.width(), frame.height()),
            output: (width, height),
            fps,
        };
        self.read_texture(
            frame.d3d_device,
            frame.context,
            &frame.frame_texture,
            size,
            output,
        )
    }

    fn read_texture(
        &mut self,
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
        source: &ID3D11Texture2D,
        size: VideoSize,
        output: &mut Vec<u8>,
    ) -> Result<ReadbackInfo, Error> {
        let recreated = self.prepare(device, context, size)?;
        let pipeline = self.pipeline.as_mut().ok_or(Error::InvalidSize)?;
        pipeline.blit(context, source)?;
        let allocated = pipeline.readback(context, output)?;
        Ok(ReadbackInfo { bytes: output.len(), recreated: recreated || allocated })
    }

    /// Process on the capture device without mapping to CPU. The returned
    /// address is borrowed until the next operation or drop of this cache.
    /// Consumers must synchronously copy or retain the contents before reuse.
    pub fn process_texture(
        &mut self, frame: &Frame<'_>, width: u32, height: u32, fps: u32,
    ) -> Result<usize, Error> {
        if frame.color_format() != ColorFormat::Bgra8 {
            return Err(Error::UnsupportedVideoConversion);
        }
        let size = VideoSize { source: (frame.width(), frame.height()), output: (width, height), fps };
        self.prepare(frame.d3d_device, frame.context, size)?;
        let pipeline = self.pipeline.as_mut().ok_or(Error::InvalidSize)?;
        pipeline.blit(frame.context, &frame.frame_texture)?;
        Ok(pipeline.output.as_raw() as usize)
    }

    fn prepare(&mut self, device: &ID3D11Device, context: &ID3D11DeviceContext, size: VideoSize) -> Result<bool, Error> {
        let (width, height) = size.output;
        if size.source.0 == 0
            || size.source.1 == 0
            || width == 0
            || height == 0
            || width % 2 != 0
            || height % 2 != 0
            || size.fps == 0
            || [size.source.0, size.source.1, width, height]
                .iter()
                .any(|&d| d > i32::MAX as u32)
        {
            return Err(Error::InvalidSize);
        }
        let recreated = self.pipeline.as_ref().is_none_or(|p| {
            p.size != size || p.device.as_raw() != device.as_raw()
        });
        if recreated {
            self.pipeline = Some(Pipeline::new(device, context, size)?);
        }
        Ok(recreated)
    }
}

struct Pipeline {
    size: VideoSize,
    device: ID3D11Device,
    video_device: ID3D11VideoDevice,
    video_context: ID3D11VideoContext1,
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    output: ID3D11Texture2D,
    output_view: ID3D11VideoProcessorOutputView,
    staging: Option<ID3D11Texture2D>,
    // Some capture surfaces cannot be used as a video processor input view.
    // For those drivers, retain one compatible GPU texture and its view.
    input_copy: Option<(ID3D11Texture2D, ID3D11VideoProcessorInputView)>,
}

impl Pipeline {
    fn new(
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
        size: VideoSize,
    ) -> Result<Self, Error> {
        let video_device: ID3D11VideoDevice = device.cast()?;
        let video_context: ID3D11VideoContext1 = context.cast()?;
        let (sw, sh) = size.source;
        let (dw, dh) = size.output;
        let rate = DXGI_RATIONAL { Numerator: size.fps, Denominator: 1 };
        let desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
            InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            InputFrameRate: rate,
            InputWidth: sw,
            InputHeight: sh,
            OutputFrameRate: rate,
            OutputWidth: dw,
            OutputHeight: dh,
            Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
        };
        let enumerator = unsafe { video_device.CreateVideoProcessorEnumerator(&desc)? };
        let format_check: ID3D11VideoProcessorEnumerator1 = enumerator.cast()?;
        // Match libyuv's current BT.601 limited-range I420 output. Require the
        // exact conversion instead of relying on the driver's default matrix.
        let supported = unsafe {
            format_check.CheckVideoProcessorFormatConversion(
                DXGI_FORMAT_B8G8R8A8_UNORM,
                DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                DXGI_FORMAT_NV12,
                DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601,
            )?
        };
        if !supported.as_bool() {
            return Err(Error::UnsupportedVideoConversion);
        }
        let processor = unsafe { video_device.CreateVideoProcessor(&enumerator, 0)? };
        let src_rect = RECT { left: 0, top: 0, right: sw as i32, bottom: sh as i32 };
        let dst_rect = RECT { left: 0, top: 0, right: dw as i32, bottom: dh as i32 };
        unsafe {
            video_context.VideoProcessorSetStreamColorSpace1(
                &processor, 0, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
            );
            video_context.VideoProcessorSetOutputColorSpace1(
                &processor, DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601,
            );
            video_context.VideoProcessorSetStreamFrameFormat(
                &processor, 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            );
            video_context.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
            video_context.VideoProcessorSetStreamSourceRect(&processor, 0, true, Some(&src_rect));
            video_context.VideoProcessorSetStreamDestRect(&processor, 0, true, Some(&dst_rect));
            video_context.VideoProcessorSetOutputTargetRect(&processor, true, Some(&dst_rect));
        }
        let mut desc = texture_desc(dw, dh, DXGI_FORMAT_NV12);
        desc.BindFlags = D3D11_BIND_RENDER_TARGET.0 as u32;
        let output = create_texture(device, &desc)?;
        let mut output_view = None;
        let view_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
            ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
            ..Default::default()
        };
        unsafe {
            video_device.CreateVideoProcessorOutputView(
                &output, &enumerator, &view_desc, Some(&mut output_view),
            )?;
        }
        Ok(Self {
            size,
            device: device.clone(),
            video_device,
            video_context,
            enumerator,
            processor,
            output,
            output_view: output_view.ok_or(Error::InvalidSize)?,
            staging: None,
            input_copy: None,
        })
    }

    fn input_view(
        &mut self,
        context: &ID3D11DeviceContext,
        source: &ID3D11Texture2D,
    ) -> Result<ID3D11VideoProcessorInputView, Error> {
        if self.input_copy.is_none() {
            if let Ok(view) = self.create_input_view(source) {
                return Ok(view);
            }
            let (w, h) = self.size.source;
            let texture = create_texture(
                &self.device,
                &texture_desc(w, h, DXGI_FORMAT_B8G8R8A8_UNORM),
            )?;
            let view = self.create_input_view(&texture)?;
            self.input_copy = Some((texture, view));
        }
        let (texture, view) = self.input_copy.as_ref().ok_or(Error::InvalidSize)?;
        unsafe { context.CopyResource(texture, source) };
        Ok(view.clone())
    }

    fn create_input_view(
        &self,
        texture: &ID3D11Texture2D,
    ) -> Result<ID3D11VideoProcessorInputView, Error> {
        let mut view = None;
        let desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
            ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
            ..Default::default()
        };
        unsafe {
            self.video_device.CreateVideoProcessorInputView(
                texture, &self.enumerator, &desc, Some(&mut view),
            )?;
        }
        view.ok_or(Error::InvalidSize)
    }

    fn blit(
        &mut self,
        context: &ID3D11DeviceContext,
        source: &ID3D11Texture2D,
    ) -> Result<(), Error> {
        let input = self.input_view(context, source)?;
        let stream = D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: BOOL(1),
            pInputSurface: ManuallyDrop::new(Some(input)),
            ..Default::default()
        };
        let result = unsafe {
            self.video_context.VideoProcessorBlt(
                &self.processor, &self.output_view, 0, slice::from_ref(&stream),
            )
        };
        // The generated struct uses ManuallyDrop for COM pointers.
        drop(ManuallyDrop::into_inner(stream.pInputSurface));
        Ok(result?)
    }

    fn readback(&mut self, context: &ID3D11DeviceContext, output: &mut Vec<u8>) -> Result<bool, Error> {
        let (width, height) = self.size.output;
        let allocated = self.staging.is_none();
        if allocated {
            let mut desc = texture_desc(width, height, DXGI_FORMAT_NV12);
            desc.Usage = D3D11_USAGE_STAGING;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            self.staging = Some(create_texture(&self.device, &desc)?);
        }
        let staging = self.staging.as_ref().ok_or(Error::InvalidSize)?;
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            context.CopyResource(staging, &self.output);
            context.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
        }
        let _mapping = ReadMapping { context, texture: staging };
        let pitch = mapped.RowPitch as usize;
        // NV12 stores h Y rows followed by h/2 UV rows at the same pitch.
        let rows = height as usize + height as usize / 2;
        let len = pitch
            .checked_mul(rows)
            .filter(|&n| n <= isize::MAX as usize)
            .ok_or(Error::InvalidSize)?;
        if mapped.pData.is_null() || pitch < width as usize {
            return Err(Error::InvalidSize);
        }
        let bytes = unsafe { slice::from_raw_parts(mapped.pData.cast::<u8>(), len) };
        copy_packed_rows(bytes, width as usize, pitch, rows, output)?;
        Ok(allocated)
    }
}

fn texture_desc(width: u32, height: u32, format: DXGI_FORMAT) -> D3D11_TEXTURE2D_DESC {
    D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: format,
        SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
        Usage: D3D11_USAGE_DEFAULT,
        ..Default::default()
    }
}

fn create_texture(
    device: &ID3D11Device,
    desc: &D3D11_TEXTURE2D_DESC,
) -> Result<ID3D11Texture2D, Error> {
    let mut texture = None;
    unsafe { device.CreateTexture2D(desc, None, Some(&mut texture))? };
    texture.ok_or(Error::InvalidSize)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires a Windows D3D11 device with BGRA to NV12 video processing"]
    fn gpu_conversion_preserves_color_scales_and_reuses_textures() {
        let (device, context) = crate::d3d11::create_d3d_device().unwrap();
        let mut readback = GpuVideoReadback::default();
        let mut packed = Vec::new();
        // Uniform opaque BGRA colors with expected BT.601 limited-range YUV.
        for (source, output, color, expected, recreated) in [
            ((128, 64), (64, 32), [0u8, 0, 0, 255], [16, 128, 128], true),
            ((128, 64), (64, 32), [0, 0, 255, 255], [82, 90, 240], false),
            ((128, 64), (32, 16), [255, 255, 255, 255], [235, 128, 128], true),
            ((64, 32), (32, 16), [0, 255, 0, 255], [145, 54, 34], true),
        ] {
            let pixels = color.repeat((source.0 * source.1) as usize);
            let initial = D3D11_SUBRESOURCE_DATA {
                pSysMem: pixels.as_ptr().cast(),
                SysMemPitch: source.0 * 4,
                SysMemSlicePitch: 0,
            };
            let mut texture = None;
            let desc = texture_desc(source.0, source.1, DXGI_FORMAT_B8G8R8A8_UNORM);
            unsafe { device.CreateTexture2D(&desc, Some(&initial), Some(&mut texture)).unwrap() };
            let size = VideoSize { source, output, fps: 60 };
            let info = readback.read_texture(&device, &context, &texture.unwrap(), size, &mut packed).unwrap();
            let y_len = (output.0 * output.1) as usize;
            assert_eq!(info, ReadbackInfo { bytes: y_len * 3 / 2, recreated });
            for &y in &packed[..y_len] {
                assert!(y.abs_diff(expected[0]) <= 4, "Y={y}, expected {}", expected[0]);
            }
            for uv in packed[y_len..].chunks_exact(2) {
                assert!(uv[0].abs_diff(expected[1]) <= 4, "U={}, expected {}", uv[0], expected[1]);
                assert!(uv[1].abs_diff(expected[2]) <= 4, "V={}, expected {}", uv[1], expected[2]);
            }
        }
    }
}
