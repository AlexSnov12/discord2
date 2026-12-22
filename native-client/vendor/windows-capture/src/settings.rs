use std::sync::{
    Arc,
    atomic::{AtomicI64, Ordering},
};

use windows::Graphics::Capture::GraphicsCaptureItem;

/// Discord 2: live `GraphicsCaptureSession.MinUpdateInterval`, in 100 ns units
/// (`0` = the system default). Read on every arrived frame and applied when it
/// changes, so the compositor stops producing frames the app would drop. Ignored
/// where the property does not exist (older builds; checked with `ApiInformation`).
#[derive(Clone, Debug, Default)]
pub struct MinUpdateInterval(Arc<AtomicI64>);

impl MinUpdateInterval {
    /// Sets the minimum interval from a frame-rate cap (`0` = no cap).
    pub fn set_fps(&self, fps: u32) {
        let ticks = if fps == 0 { 0 } else { 10_000_000 / i64::from(fps) };
        self.0.store(ticks, Ordering::Relaxed);
    }

    /// Current value in 100 ns units.
    #[must_use]
    pub fn ticks(&self) -> i64 {
        self.0.load(Ordering::Relaxed)
    }
}

impl PartialEq for MinUpdateInterval {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for MinUpdateInterval {}

#[derive(Eq, PartialEq, Clone, Copy, Debug)]
pub enum ColorFormat {
    Rgba16F = 10,
    Rgba8 = 28,
    Bgra8 = 87,
}

impl Default for ColorFormat {
    #[inline]
    fn default() -> Self {
        Self::Rgba8
    }
}

#[derive(Eq, PartialEq, Clone, Copy, Debug)]
pub enum CursorCaptureSettings {
    Default,
    WithCursor,
    WithoutCursor,
}

#[derive(Eq, PartialEq, Clone, Copy, Debug)]
pub enum DrawBorderSettings {
    Default,
    WithBorder,
    WithoutBorder,
}

#[derive(Eq, PartialEq, Clone, Debug)]
/// Represents the settings for screen capturing.
pub struct Settings<Flags, T: TryInto<GraphicsCaptureItem>> {
    /// The graphics capture item to capture.
    pub(crate) item: T,
    /// Specifies whether to capture the cursor.
    pub(crate) cursor_capture: CursorCaptureSettings,
    /// Specifies whether to draw a border around the captured region.
    pub(crate) draw_border: DrawBorderSettings,
    /// The color format for the captured graphics.
    pub(crate) color_format: ColorFormat,
    /// Optional DXGI adapter LUID (high, low) for the capture device.
    pub(crate) adapter_luid: Option<(i32, u32)>,
    /// Discord 2: live minimum update interval (see [`MinUpdateInterval`]).
    pub(crate) min_update_interval: Option<MinUpdateInterval>,
    /// Additional flags for capturing graphics.
    pub(crate) flags: Flags,
}

impl<Flags, T: TryInto<GraphicsCaptureItem>> Settings<Flags, T> {
    /// Create Capture Settings
    ///
    /// # Arguments
    ///
    /// * `item` - The graphics capture item.
    /// * `capture_cursor` - Whether to capture the cursor or not.
    /// * `draw_border` - Whether to draw a border around the captured region or not.
    /// * `color_format` - The desired color format for the captured frame.
    /// * `flags` - Additional flags for the capture settings that will be passed to user defined `new` function.
    #[must_use]
    #[inline]
    pub const fn new(
        item: T,
        cursor_capture: CursorCaptureSettings,
        draw_border: DrawBorderSettings,
        color_format: ColorFormat,
        flags: Flags,
    ) -> Self {
        Self {
            item,
            cursor_capture,
            draw_border,
            color_format,
            adapter_luid: None,
            min_update_interval: None,
            flags,
        }
    }

    /// Discord 2: follow `interval` as the session's minimum update interval.
    #[must_use]
    pub fn with_min_update_interval(mut self, interval: MinUpdateInterval) -> Self {
        self.min_update_interval = Some(interval);
        self
    }

    /// Create the capture device on the requested adapter for this session.
    #[must_use]
    pub const fn with_adapter_luid(mut self, luid: Option<(i32, u32)>) -> Self {
        self.adapter_luid = luid;
        self
    }

    /// Get the item
    ///
    /// # Returns
    ///
    /// The item to be captured
    #[must_use]
    #[inline]
    pub const fn item(&self) -> &T {
        &self.item
    }

    /// Get the cursor capture settings
    ///
    /// # Returns
    ///
    /// The cursor capture settings
    #[must_use]
    #[inline]
    pub const fn cursor_capture(&self) -> CursorCaptureSettings {
        self.cursor_capture
    }

    /// Get the draw border settings
    ///
    /// # Returns
    ///
    /// The draw border settings
    #[must_use]
    #[inline]
    pub const fn draw_border(&self) -> DrawBorderSettings {
        self.draw_border
    }

    /// Get the color format
    ///
    /// # Returns
    ///
    /// The color format
    #[must_use]
    #[inline]
    pub const fn color_format(&self) -> ColorFormat {
        self.color_format
    }

    /// Get the flags
    ///
    /// # Returns
    ///
    /// The flags
    #[must_use]
    #[inline]
    pub const fn flags(&self) -> &Flags {
        &self.flags
    }
}
