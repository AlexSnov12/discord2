//! Clean, human-readable audio device lists.
//!
//! On Linux `cpal` (ALSA) enumerates raw PCM hints: `sysdefault`, `pipewire`,
//! `default`, `front:CARD=…`, `surround51:CARD=…`, `hdmi:CARD=…,DEV=0..5`…
//! None of those are what a person calls "my headset". When PipeWire is
//! running we list its real nodes instead (`pw-dump`: `Audio/Sink` and
//! `Audio/Source` with their `node.description`), give them ids of the form
//! `pw:<node.name>`, and open them through the ALSA `pipewire` PCM with the
//! target node as its argument (`pipewire:NODE="<node.name>"`, audit N9: no
//! `PIPEWIRE_NODE` environment variable). Without PipeWire the ALSA list is filtered down to
//! one entry per card plus HDMI outputs, with readable labels.
//!
//! Windows (WASAPI) and macOS (CoreAudio) already report friendly names; they
//! are only de-duplicated.
//!
//! "Predeterminado del sistema" is the empty id handled by the UI, so the
//! generic `default`/`pipewire`/`pulse` PCMs are never listed.

// Linux-only helpers stay compiled everywhere (their tests are platform-independent).
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use serde_json::Value;

use crate::audio::AudioDeviceInfo;

/// Prefix of device ids that name a PipeWire node.
pub const PIPEWIRE_ID_PREFIX: &str = "pw:";

/// Real input/output devices found in a `pw-dump` JSON document, or `None`
/// when it holds no audio node (PipeWire absent or the dump failed).
pub fn parse_pw_dump(json: &str) -> Option<(Vec<AudioDeviceInfo>, Vec<AudioDeviceInfo>)> {
    let root: Value = serde_json::from_str(json).ok()?;
    let objects = root.as_array()?;

    let mut default_sink = None;
    let mut default_source = None;
    for o in objects {
        if o.get("type").and_then(Value::as_str) != Some("PipeWire:Interface:Metadata") {
            continue;
        }
        let is_default = o
            .pointer("/props/metadata.name")
            .and_then(Value::as_str)
            == Some("default");
        if !is_default {
            continue;
        }
        for m in o.get("metadata").and_then(Value::as_array).into_iter().flatten() {
            let name = m.pointer("/value/name").and_then(Value::as_str).map(str::to_string);
            match m.get("key").and_then(Value::as_str) {
                Some("default.audio.sink") => default_sink = name,
                Some("default.audio.source") => default_source = name,
                _ => {}
            }
        }
    }

    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    for o in objects {
        if o.get("type").and_then(Value::as_str) != Some("PipeWire:Interface:Node") {
            continue;
        }
        let Some(props) = o.pointer("/info/props") else {
            continue;
        };
        let prop = |k: &str| props.get(k).and_then(Value::as_str).map(str::trim);
        let (Some(class), Some(node)) = (prop("media.class"), prop("node.name")) else {
            continue;
        };
        if node.is_empty() {
            continue;
        }
        let label = prop("node.description")
            .filter(|s| !s.is_empty() && *s != "(null)")
            .or_else(|| prop("node.nick").filter(|s| !s.is_empty()))
            .unwrap_or(node)
            .to_string();
        let (list, default) = match class {
            "Audio/Sink" => (&mut outputs, &default_sink),
            "Audio/Source" => (&mut inputs, &default_source),
            _ => continue,
        };
        list.push(AudioDeviceInfo {
            id: format!("{PIPEWIRE_ID_PREFIX}{node}"),
            name: label,
            is_default: default.as_deref() == Some(node),
        });
    }
    if inputs.is_empty() && outputs.is_empty() {
        return None;
    }
    disambiguate(&mut inputs);
    disambiguate(&mut outputs);
    Some((inputs, outputs))
}

/// Runs `pw-dump` and parses it. `None` when PipeWire is not available.
#[cfg(target_os = "linux")]
pub fn list_pipewire_devices() -> Option<(Vec<AudioDeviceInfo>, Vec<AudioDeviceInfo>)> {
    let out = std::process::Command::new("pw-dump")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    parse_pw_dump(&String::from_utf8_lossy(&out.stdout))
}

/// The PipeWire node named by a `pw:` device id.
pub fn pipewire_node(id: Option<&str>) -> Option<&str> {
    id?.strip_prefix(PIPEWIRE_ID_PREFIX)
        .map(str::trim)
        .filter(|n| !n.is_empty())
}

/// A readable label for an ALSA PCM hint that names a real device, or `None`
/// for aliases (`default`, `sysdefault`, `front`, `surround*`, `dmix`, …).
/// Keeps one `sysdefault:CARD=X` per card and the HDMI outputs.
pub fn alsa_device_label(name: &str) -> Option<String> {
    let (kind, args) = name.split_once(':')?;
    let field = |key: &str| {
        args.split(',')
            .find_map(|kv| kv.strip_prefix(key).and_then(|v| v.strip_prefix('=')))
            .map(str::to_string)
    };
    let card = field("CARD")?;
    match kind {
        "sysdefault" => Some(card),
        "hdmi" => {
            let dev = field("DEV").and_then(|d| d.parse::<u32>().ok()).unwrap_or(0);
            Some(format!("{card} · HDMI {}", dev + 1))
        }
        _ => None,
    }
}

/// Filters a raw ALSA device list (names = ids) to real devices with labels.
pub fn clean_alsa_devices(devices: Vec<AudioDeviceInfo>) -> Vec<AudioDeviceInfo> {
    let mut out: Vec<AudioDeviceInfo> = devices
        .into_iter()
        .filter_map(|d| {
            alsa_device_label(&d.id).map(|name| AudioDeviceInfo {
                name,
                ..d
            })
        })
        .collect();
    dedupe_ids(&mut out);
    out
}

/// Windows / macOS: names are already readable; drop exact duplicates.
pub fn clean_named_devices(mut devices: Vec<AudioDeviceInfo>) -> Vec<AudioDeviceInfo> {
    dedupe_ids(&mut devices);
    disambiguate(&mut devices);
    devices
}

fn dedupe_ids(devices: &mut Vec<AudioDeviceInfo>) {
    let mut seen = std::collections::HashSet::new();
    devices.retain(|d| seen.insert(d.id.clone()));
}

/// Two devices with the same label get " (2)", " (3)"… so they can be told apart.
fn disambiguate(devices: &mut [AudioDeviceInfo]) {
    let mut counts = std::collections::HashMap::<String, u32>::new();
    for d in devices.iter_mut() {
        let n = counts.entry(d.name.clone()).or_insert(0);
        *n += 1;
        if *n > 1 {
            d.name = format!("{} ({n})", d.name);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PW_DUMP: &str = r#"[
      {"id":30,"type":"PipeWire:Interface:Metadata","props":{"metadata.name":"default"},
       "metadata":[
         {"subject":0,"key":"default.audio.sink","type":"Spa:String:JSON","value":{"name":"alsa_output.usb-G535.analog-stereo"}},
         {"subject":0,"key":"default.audio.source","type":"Spa:String:JSON","value":{"name":"alsa_input.usb-G535.mono-fallback"}}
       ]},
      {"id":40,"type":"PipeWire:Interface:Node","info":{"props":{"media.class":"Audio/Sink","node.name":"alsa_output.usb-G535.analog-stereo","node.description":"G535 Wireless Gaming Headset Estéreo analógico"}}},
      {"id":41,"type":"PipeWire:Interface:Node","info":{"props":{"media.class":"Audio/Source","node.name":"alsa_input.usb-G535.mono-fallback","node.description":"G535 Wireless Gaming Headset Mono"}}},
      {"id":42,"type":"PipeWire:Interface:Node","info":{"props":{"media.class":"Audio/Sink","node.name":"raop_sink.Recamara","node.description":"Recámara principal"}}},
      {"id":43,"type":"PipeWire:Interface:Node","info":{"props":{"media.class":"Audio/Sink","node.name":"hdmi-extra3","node.description":"(null)","node.nick":"MSI MP223"}}},
      {"id":44,"type":"PipeWire:Interface:Node","info":{"props":{"media.class":"Stream/Output/Audio","node.name":"Firefox"}}},
      {"id":45,"type":"PipeWire:Interface:Node","info":{"props":{"media.class":"Video/Source","node.name":"v4l2_input"}}},
      {"id":46,"type":"PipeWire:Interface:Node","info":{"props":{"media.class":"Audio/Source","node.name":"usb-mic","node.description":"G535 Wireless Gaming Headset Mono"}}}
    ]"#;

    #[test]
    fn pw_dump_lists_real_nodes_with_readable_names_and_defaults() {
        let (inputs, outputs) = parse_pw_dump(PW_DUMP).unwrap();
        let names = |v: &[AudioDeviceInfo]| v.iter().map(|d| d.name.clone()).collect::<Vec<_>>();
        assert_eq!(
            names(&outputs),
            [
                "G535 Wireless Gaming Headset Estéreo analógico",
                "Recámara principal",
                "MSI MP223"
            ]
        );
        assert_eq!(
            names(&inputs),
            [
                "G535 Wireless Gaming Headset Mono",
                "G535 Wireless Gaming Headset Mono (2)"
            ]
        );
        assert_eq!(outputs[0].id, "pw:alsa_output.usb-G535.analog-stereo");
        assert!(outputs[0].is_default && !outputs[1].is_default);
        assert!(inputs[0].is_default && !inputs[1].is_default);
    }

    #[test]
    fn pw_dump_without_audio_nodes_or_garbage_is_none() {
        assert!(parse_pw_dump("[]").is_none());
        assert!(parse_pw_dump("not json").is_none());
        assert!(parse_pw_dump(r#"[{"type":"PipeWire:Interface:Node","info":{"props":{"media.class":"Video/Source","node.name":"cam"}}}]"#).is_none());
    }

    #[test]
    fn pipewire_ids_round_trip() {
        assert_eq!(pipewire_node(Some("pw:alsa_output.x")), Some("alsa_output.x"));
        assert_eq!(pipewire_node(Some("front:CARD=X,DEV=0")), None);
        assert_eq!(pipewire_node(Some("pw:")), None);
        assert_eq!(pipewire_node(None), None);
    }

    #[test]
    fn alsa_aliases_are_dropped_and_cards_get_readable_labels() {
        let raw = [
            "null", "sysdefault", "pipewire", "default",
            "hdmi:CARD=HDMI,DEV=0", "hdmi:CARD=HDMI,DEV=1",
            "sysdefault:CARD=Headset", "front:CARD=Headset,DEV=0",
            "surround21:CARD=Headset,DEV=0", "surround51:CARD=Headset,DEV=0",
            "surround71:CARD=Headset,DEV=0", "dmix:CARD=Headset,DEV=0",
            "iec958:CARD=Generic,DEV=0", "sysdefault:CARD=Headset",
        ];
        let devices = raw
            .iter()
            .map(|n| AudioDeviceInfo { id: n.to_string(), name: n.to_string(), is_default: false })
            .collect();
        let clean = clean_alsa_devices(devices);
        let pairs: Vec<(&str, &str)> = clean.iter().map(|d| (d.id.as_str(), d.name.as_str())).collect();
        assert_eq!(
            pairs,
            [
                ("hdmi:CARD=HDMI,DEV=0", "HDMI · HDMI 1"),
                ("hdmi:CARD=HDMI,DEV=1", "HDMI · HDMI 2"),
                ("sysdefault:CARD=Headset", "Headset"),
            ]
        );
    }

    #[test]
    fn named_devices_are_deduplicated() {
        let d = |id: &str| AudioDeviceInfo { id: id.into(), name: "Altavoces (Realtek)".into(), is_default: false };
        let clean = clean_named_devices(vec![d("a"), d("a"), d("b")]);
        assert_eq!(clean.len(), 2);
        assert_eq!(clean[1].name, "Altavoces (Realtek) (2)");
    }
}
