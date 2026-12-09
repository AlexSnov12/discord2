//! Linux system audio without Discord 2 in it: a PipeWire capture node that is
//! linked only to the playback streams of *other* applications.
//!
//! The sink monitor used before (`@DEFAULT_MONITOR@`) is the final mix of the
//! speakers, so it always contains the voices this engine plays (cpal →
//! `pipewire-alsa`) and Electron's own sounds; subtracting them afterwards
//! (the echo filter) is approximate and breaks whenever the sink processes the
//! signal (the Steam Deck speakers go through a filter-chain EQ). This is the
//! Linux counterpart of the Windows process-loopback exclusion:
//!
//! 1. A `pw_stream` capture node (`discord2-system-audio-<pid>`) is created
//!    with `node.autoconnect = false`, so the session manager links nothing to
//!    it, and `adapter.auto-port-config` so it exposes `input_FL`/`input_FR`.
//! 2. The registry is watched; every `Stream/Output/Audio` node whose client
//!    does not belong to the Discord 2 process tree (desktop app PID from
//!    `DISCORD2_HOST_PID` plus all descendants, this engine included) gets its
//!    output ports linked to ours (`link-factory`). An output port can feed
//!    several inputs, so the app still plays normally on the speakers.
//! 3. Links are owned by this connection: they disappear with the capture
//!    (or if the engine dies), nothing lingers in the user's graph.
//!
//! Works from the AppImage (libpipewire is already loaded for screen capture)
//! and in gamescope's Game Mode on the Steam Deck (same PipeWire daemon).
//! Captures before the sink volume (like Windows): lowering the Deck volume
//! does not lower the shared game audio; per-app volume still applies.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::rc::Rc;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

use crate::audio_stats::{IoReport, IoStats};
use crate::system_audio::{
    decode_pcm_le, FrameAssembler, FrameProcessor, PcmEncoding, SYSTEM_AUDIO_CHANNELS, SYSTEM_AUDIO_SAMPLE_RATE,
};

/// Prefix of our own nodes (never captured).
const OWN_NODE_PREFIX: &str = "discord2-";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(3);
const LOOP_TICK: Duration = Duration::from_millis(20);
/// Re-scan the process tree at least this often, besides every time a new
/// playback stream appears (it may come from a process spawned after we started).
const TREE_REFRESH: Duration = Duration::from_secs(2);

// ---------------------------------------------------------------------------
// Graph model and link planning (pure, unit-tested)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ClientInfo {
    /// `pipewire.sec.pid`: PID from the socket credentials (host PID namespace).
    pub sec_pid: Option<u32>,
    /// `application.process.id` as announced by the client library.
    pub app_pid: Option<u32>,
    /// `application.process.binary`.
    pub binary: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct NodeInfo {
    pub media_class: String,
    pub name: String,
    pub app_name: Option<String>,
    pub client_id: Option<u32>,
    pub app_pid: Option<u32>,
    pub binary: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct PortInfo {
    pub node_id: u32,
    pub output: bool,
    pub channel: Option<String>,
    pub monitor: bool,
}

#[derive(Debug, Default)]
pub(crate) struct Graph {
    pub clients: HashMap<u32, ClientInfo>,
    pub nodes: HashMap<u32, NodeInfo>,
    pub ports: HashMap<u32, PortInfo>,
}

/// What belongs to Discord 2 and must never be captured.
#[derive(Debug, Default, Clone)]
pub(crate) struct Exclusion {
    pub pids: HashSet<u32>,
    pub binaries: HashSet<String>,
}

impl Exclusion {
    fn pid_excluded(&self, pid: Option<u32>) -> bool {
        pid.is_some_and(|p| self.pids.contains(&p))
    }

    fn binary_excluded(&self, binary: Option<&str>) -> bool {
        binary.is_some_and(|b| self.binaries.contains(b))
    }

    pub fn excludes(&self, node: &NodeInfo, client: Option<&ClientInfo>) -> bool {
        node.name.starts_with(OWN_NODE_PREFIX)
            || self.pid_excluded(node.app_pid)
            || self.binary_excluded(node.binary.as_deref())
            || client.is_some_and(|c| {
                self.pid_excluded(c.sec_pid)
                    || self.pid_excluded(c.app_pid)
                    || self.binary_excluded(c.binary.as_deref())
            })
    }
}

/// Is this node an application's playback stream that we should capture?
pub(crate) fn is_captured_app(graph: &Graph, node: &NodeInfo, excl: &Exclusion) -> bool {
    node.media_class == "Stream/Output/Audio"
        && !excl.excludes(node, node.client_id.and_then(|id| graph.clients.get(&id)))
}

/// Which of our two inputs (left, right) an output channel feeds.
pub(crate) fn channel_sides(channel: Option<&str>) -> (bool, bool) {
    match channel.map(|c| c.trim().to_ascii_uppercase()) {
        None => (true, true),
        Some(c) => match c.as_str() {
            "LFE" | "LFE2" => (false, false),
            "FL" | "RL" | "SL" | "FLC" | "FLW" | "TFL" | "TRL" | "TSL" | "RLC" | "FLH" | "BLC" => (true, false),
            "FR" | "RR" | "SR" | "FRC" | "FRW" | "TFR" | "TRR" | "TSR" | "RRC" | "FRH" | "BRC" => (false, true),
            _ => (true, true), // MONO, FC, RC, TC, AUXn…
        },
    }
}

/// Links (output port, our input port) that should exist right now.
pub(crate) fn plan_links(graph: &Graph, capture_node: u32, excl: &Exclusion) -> BTreeSet<(u32, u32)> {
    let mut left = None;
    let mut right = None;
    for (&id, port) in &graph.ports {
        if port.node_id != capture_node || port.output {
            continue;
        }
        match port.channel.as_deref() {
            Some("FL") => left = Some(id),
            Some("FR") => right = Some(id),
            _ => {}
        }
    }
    let mut links = BTreeSet::new();
    let (Some(left), Some(right)) = (left, right) else {
        return links;
    };
    for (&port_id, port) in &graph.ports {
        if !port.output || port.monitor || port.node_id == capture_node {
            continue;
        }
        let Some(node) = graph.nodes.get(&port.node_id) else { continue };
        if !is_captured_app(graph, node, excl) {
            continue;
        }
        let (to_left, to_right) = channel_sides(port.channel.as_deref());
        if to_left {
            links.insert((port_id, left));
        }
        if to_right {
            links.insert((port_id, right));
        }
    }
    links
}

/// `root` plus every descendant in `parents` (`(pid, ppid)` pairs).
pub(crate) fn process_tree(root: u32, parents: &[(u32, u32)]) -> HashSet<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for &(pid, ppid) in parents {
        children.entry(ppid).or_default().push(pid);
    }
    let mut tree = HashSet::from([root]);
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        for &child in children.get(&pid).map(Vec::as_slice).unwrap_or(&[]) {
            if tree.insert(child) {
                stack.push(child);
            }
        }
    }
    tree
}

/// Parses the PPID out of `/proc/<pid>/stat` (the command may contain spaces or ')').
pub(crate) fn parse_stat_ppid(stat: &str) -> Option<u32> {
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(1)?.parse().ok()
}

fn read_process_parents() -> Vec<(u32, u32)> {
    let Ok(dir) = std::fs::read_dir("/proc") else { return Vec::new() };
    dir.filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok())
        .filter_map(|pid| {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            Some((pid, parse_stat_ppid(&stat)?))
        })
        .collect()
}

fn exe_basename(pid: u32) -> Option<String> {
    let exe = std::fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    let name = exe.file_name()?.to_str()?.trim_end_matches(" (deleted)").to_string();
    (!name.is_empty()).then_some(name)
}

/// Discord 2's process tree: the desktop app (when it told us its PID) and us.
fn build_exclusion(host_pid: Option<u32>) -> Exclusion {
    let own = std::process::id();
    let root = host_pid.unwrap_or(own);
    let parents = read_process_parents();
    let mut pids = process_tree(root, &parents);
    pids.insert(own);
    let mut binaries = HashSet::new();
    // All Chromium/Electron processes share the main executable: this also covers
    // a sandboxed audio service whose `application.process.id` is namespaced.
    binaries.extend(exe_basename(root));
    binaries.extend(exe_basename(own));
    Exclusion { pids, binaries }
}

fn parse_u32(v: Option<&str>) -> Option<u32> {
    v.and_then(|s| s.trim().parse().ok())
}

fn client_from_props(props: &pipewire::spa::utils::dict::DictRef) -> ClientInfo {
    ClientInfo {
        sec_pid: parse_u32(props.get("pipewire.sec.pid")),
        app_pid: parse_u32(props.get("application.process.id")),
        binary: props.get("application.process.binary").map(str::to_string),
    }
}

fn node_from_props(props: &pipewire::spa::utils::dict::DictRef) -> NodeInfo {
    NodeInfo {
        media_class: props.get("media.class").unwrap_or_default().to_string(),
        name: props.get("node.name").unwrap_or_default().to_string(),
        app_name: props.get("application.name").map(str::to_string),
        client_id: parse_u32(props.get("client.id")),
        app_pid: parse_u32(props.get("application.process.id")),
        binary: props.get("application.process.binary").map(str::to_string),
    }
}

fn port_from_props(props: &pipewire::spa::utils::dict::DictRef) -> Option<PortInfo> {
    Some(PortInfo {
        node_id: parse_u32(props.get("node.id"))?,
        output: props.get("port.direction")? == "out",
        channel: props.get("audio.channel").map(str::to_string),
        monitor: props.get("port.monitor") == Some("true"),
    })
}

/// Fills gaps from the full info props (global props are a subset).
fn merge_client(into: &mut ClientInfo, from: ClientInfo) {
    into.sec_pid = into.sec_pid.or(from.sec_pid);
    into.app_pid = into.app_pid.or(from.app_pid);
    into.binary = into.binary.take().or(from.binary);
}

fn merge_node(into: &mut NodeInfo, from: NodeInfo) {
    if into.media_class.is_empty() {
        into.media_class = from.media_class;
    }
    if into.name.is_empty() {
        into.name = from.name;
    }
    into.app_name = into.app_name.take().or(from.app_name);
    into.client_id = into.client_id.or(from.client_id);
    into.app_pid = into.app_pid.or(from.app_pid);
    into.binary = into.binary.take().or(from.binary);
}

// ---------------------------------------------------------------------------
// Capture thread
// ---------------------------------------------------------------------------

/// Starts the PipeWire per-application capture. Fails (so the caller falls back
/// to the sink monitor + echo filter) when PipeWire is unreachable or our node
/// never exposes its ports.
pub(crate) fn start(
    pcm_tx: &mpsc::Sender<Vec<i16>>,
    running: &Arc<AtomicBool>,
    host_pid: Option<u32>,
) -> Result<JoinHandle<()>> {
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<()>>();
    let pcm_tx = pcm_tx.clone();
    let running_t = Arc::clone(running);
    let worker = std::thread::Builder::new()
        .name("native-sysaudio-pw".to_string())
        .spawn(move || {
            if let Err(err) = run(pcm_tx, &running_t, host_pid, &ready_tx) {
                // Before readiness the error goes to `start`; afterwards it ends the capture.
                if ready_tx.send(Err(anyhow!("{err:#}"))).is_err() {
                    warn!(error = %format!("{err:#}"), "PipeWire system audio capture stopped");
                }
            }
        })
        .context("Failed to spawn PipeWire system audio thread")?;
    match ready_rx.recv_timeout(STARTUP_TIMEOUT + Duration::from_secs(2)) {
        Ok(Ok(())) => Ok(worker),
        Ok(Err(err)) => {
            let _ = worker.join();
            Err(err)
        }
        Err(_) => {
            running.store(false, Ordering::Relaxed);
            let _ = worker.join();
            bail!("PipeWire system audio capture did not start in time")
        }
    }
}

struct StreamData {
    assembler: FrameAssembler,
    processor: FrameProcessor,
    samples: Vec<i16>,
    stats: IoStats,
    consumer_gone: Rc<Cell<bool>>,
}

enum Bound {
    Node(#[allow(dead_code)] pipewire::node::Node, #[allow(dead_code)] pipewire::node::NodeListener),
    Client(#[allow(dead_code)] pipewire::client::Client, #[allow(dead_code)] pipewire::client::ClientListener),
}

fn run(
    pcm_tx: mpsc::Sender<Vec<i16>>,
    running: &AtomicBool,
    host_pid: Option<u32>,
    ready_tx: &std::sync::mpsc::Sender<Result<()>>,
) -> Result<()> {
    use pipewire as pw;
    use pw::spa::param::audio::{AudioFormat, AudioInfoRaw};
    use pw::spa::pod::Pod;
    use pw::spa::utils::Direction;
    use pw::stream::{StreamFlags, StreamState};
    use pw::types::ObjectType;

    ensure_pipewire_stubs()?;
    pw::init();
    crate::audio_rt::promote_current_thread();

    let mainloop = pw::main_loop::MainLoop::new(None).map_err(|e| anyhow!("PipeWire main loop: {e}"))?;
    let context = pw::context::Context::new(&mainloop).map_err(|e| anyhow!("PipeWire context: {e}"))?;
    let core = context.connect(None).map_err(|e| anyhow!("Cannot connect to PipeWire: {e}"))?;
    let registry = Rc::new(core.get_registry().map_err(|e| anyhow!("PipeWire registry: {e}"))?);

    let graph: Rc<RefCell<Graph>> = Rc::default();
    let bound: Rc<RefCell<HashMap<u32, Bound>>> = Rc::default();
    let dirty = Rc::new(Cell::new(true));
    let failed: Rc<RefCell<Option<String>>> = Rc::default();

    let _core_listener = {
        let failed = Rc::clone(&failed);
        core.add_listener_local()
            .error(move |id, _seq, res, message| {
                if id == 0 {
                    failed.borrow_mut().get_or_insert_with(|| format!("PipeWire core error: {message} ({res})"));
                } else {
                    debug!(id, res, error = message, "PipeWire object error (system audio)");
                }
            })
            .register()
    };

    let _registry_listener = {
        let graph_add = Rc::clone(&graph);
        let bound_add = Rc::clone(&bound);
        let dirty_add = Rc::clone(&dirty);
        let registry_weak = Rc::downgrade(&registry);
        let graph_rm = Rc::clone(&graph);
        let bound_rm = Rc::clone(&bound);
        let dirty_rm = Rc::clone(&dirty);
        registry
            .add_listener_local()
            .global(move |global| {
                let Some(props) = global.props else { return };
                let id = global.id;
                match global.type_ {
                    ObjectType::Client => {
                        graph_add.borrow_mut().clients.insert(id, client_from_props(props));
                        // Full props carry application.process.* (not always in the global).
                        let Some(registry) = registry_weak.upgrade() else { return };
                        let Ok(client) = registry.bind::<pw::client::Client, _>(global) else { return };
                        let graph = Rc::clone(&graph_add);
                        let dirty = Rc::clone(&dirty_add);
                        let listener = client
                            .add_listener_local()
                            .info(move |info| {
                                if let Some(props) = info.props() {
                                    if let Some(c) = graph.borrow_mut().clients.get_mut(&id) {
                                        merge_client(c, client_from_props(props));
                                        dirty.set(true);
                                    }
                                }
                            })
                            .register();
                        bound_add.borrow_mut().insert(id, Bound::Client(client, listener));
                    }
                    ObjectType::Node => {
                        let node = node_from_props(props);
                        let is_app = node.media_class == "Stream/Output/Audio";
                        graph_add.borrow_mut().nodes.insert(id, node);
                        dirty_add.set(true);
                        if !is_app {
                            return;
                        }
                        let Some(registry) = registry_weak.upgrade() else { return };
                        let Ok(proxy) = registry.bind::<pw::node::Node, _>(global) else { return };
                        let graph = Rc::clone(&graph_add);
                        let dirty = Rc::clone(&dirty_add);
                        let listener = proxy
                            .add_listener_local()
                            .info(move |info| {
                                if let Some(props) = info.props() {
                                    if let Some(n) = graph.borrow_mut().nodes.get_mut(&id) {
                                        merge_node(n, node_from_props(props));
                                        dirty.set(true);
                                    }
                                }
                            })
                            .register();
                        bound_add.borrow_mut().insert(id, Bound::Node(proxy, listener));
                    }
                    ObjectType::Port => {
                        if let Some(port) = port_from_props(props) {
                            graph_add.borrow_mut().ports.insert(id, port);
                            dirty_add.set(true);
                        }
                    }
                    _ => {}
                }
            })
            .global_remove(move |id| {
                let mut g = graph_rm.borrow_mut();
                let removed = g.clients.remove(&id).is_some()
                    | g.nodes.remove(&id).is_some()
                    | g.ports.remove(&id).is_some();
                drop(g);
                bound_rm.borrow_mut().remove(&id);
                if removed {
                    dirty_rm.set(true);
                }
            })
            .register()
    };

    let own_name = format!("{OWN_NODE_PREFIX}system-audio-{}", std::process::id());
    let stream = pw::stream::Stream::new(
        &core,
        "Discord 2 system audio",
        pw::properties::properties! {
            *pw::keys::MEDIA_TYPE => "Audio",
            *pw::keys::MEDIA_CATEGORY => "Capture",
            *pw::keys::NODE_NAME => own_name.as_str(),
            *pw::keys::NODE_DESCRIPTION => "Discord 2 (audio compartido)",
            "node.autoconnect" => "false",
            "node.dont-reconnect" => "true",
            "node.always-process" => "true",
            "adapter.auto-port-config" => "{ mode = dsp monitor = false control = false position = preserve }",
        },
    )
    .map_err(|e| anyhow!("PipeWire stream creation failed: {e}"))?;

    let consumer_gone = Rc::new(Cell::new(false));
    let (report_tx, report_rx) = std::sync::mpsc::sync_channel::<IoReport>(4);
    let data = StreamData {
        assembler: FrameAssembler::new(SYSTEM_AUDIO_SAMPLE_RATE, SYSTEM_AUDIO_CHANNELS),
        processor: FrameProcessor::new(None, pcm_tx),
        samples: Vec::with_capacity(4096),
        stats: IoStats::new("system-audio", SYSTEM_AUDIO_SAMPLE_RATE, SYSTEM_AUDIO_CHANNELS, Some(report_tx)),
        consumer_gone: Rc::clone(&consumer_gone),
    };
    let stream_failed = Rc::clone(&failed);
    let _stream_listener = stream
        .add_local_listener_with_user_data(data)
        .state_changed(move |_s, _d, old, new| {
            debug!(?old, ?new, "System audio PipeWire stream state");
            if let StreamState::Error(msg) = new {
                stream_failed
                    .borrow_mut()
                    .get_or_insert_with(|| format!("PipeWire stream error: {msg}"));
            }
        })
        .process(|stream, data| {
            let Some(mut buffer) = stream.dequeue_buffer() else { return };
            let datas = buffer.datas_mut();
            let Some(plane) = datas.first_mut() else { return };
            if plane.as_raw().chunk.is_null() {
                return;
            }
            let chunk = plane.chunk();
            let (offset, size) = (chunk.offset() as usize, chunk.size() as usize);
            let Some(bytes) = plane.data() else { return };
            let end = offset.saturating_add(size).min(bytes.len());
            let bytes = &bytes[offset.min(end)..end];
            data.samples.clear();
            decode_pcm_le(bytes, PcmEncoding::I16, &mut data.samples);
            data.stats.on_callback(data.samples.len());
            let StreamData { assembler, processor, samples, consumer_gone, .. } = data;
            let mut alive = true;
            assembler.push(samples, |frame| alive &= processor.process(frame));
            if !alive {
                consumer_gone.set(true);
            }
        })
        .register()
        .map_err(|e| anyhow!("PipeWire stream listener: {e}"))?;

    let mut info = AudioInfoRaw::new();
    info.set_format(AudioFormat::S16LE);
    info.set_rate(SYSTEM_AUDIO_SAMPLE_RATE);
    info.set_channels(SYSTEM_AUDIO_CHANNELS as u32);
    let mut position = [0u32; pw::spa::param::audio::MAX_CHANNELS];
    position[0] = pw::spa::sys::SPA_AUDIO_CHANNEL_FL;
    position[1] = pw::spa::sys::SPA_AUDIO_CHANNEL_FR;
    info.set_position(position);
    let format = pw::spa::pod::serialize::PodSerializer::serialize(
        std::io::Cursor::new(Vec::new()),
        &pw::spa::pod::Value::Object(pw::spa::pod::Object {
            type_: pw::spa::sys::SPA_TYPE_OBJECT_Format,
            id: pw::spa::sys::SPA_PARAM_EnumFormat,
            properties: info.into(),
        }),
    )
    .map_err(|e| anyhow!("Audio format pod: {e:?}"))?
    .0
    .into_inner();
    let mut params = [Pod::from_bytes(&format).ok_or_else(|| anyhow!("Invalid audio format pod"))?];
    stream
        .connect(Direction::Input, None, StreamFlags::MAP_BUFFERS, &mut params)
        .map_err(|e| anyhow!("PipeWire capture stream connect failed: {e}"))?;

    // Wait until our node shows its two input ports.
    let pw_loop = mainloop.loop_();
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    let capture_node = loop {
        pw_loop.iterate(LOOP_TICK);
        if let Some(msg) = failed.borrow().clone() {
            bail!(msg);
        }
        if !running.load(Ordering::Relaxed) {
            bail!("System audio capture start aborted");
        }
        let node_id = stream.node_id();
        if node_id != pw::constants::ID_ANY {
            let g = graph.borrow();
            let inputs: Vec<_> = g
                .ports
                .values()
                .filter(|p| p.node_id == node_id && !p.output)
                .filter_map(|p| p.channel.clone())
                .collect();
            if inputs.iter().any(|c| c == "FL") && inputs.iter().any(|c| c == "FR") {
                break node_id;
            }
        }
        if Instant::now() >= deadline {
            bail!(
                "PipeWire capture node exposes no FL/FR input ports (node {}); per-app capture unavailable",
                stream.node_id()
            );
        }
    };

    let host = host_pid.filter(|&p| p != 0);
    let mut exclusion = build_exclusion(host);
    let mut tree_refreshed = Instant::now();
    info!(
        node = capture_node,
        name = %own_name,
        host_pid = ?host,
        excluded_pids = exclusion.pids.len(),
        excluded_binaries = ?exclusion.binaries,
        "Capturing system audio per application (PipeWire), excluding Discord 2"
    );
    let _ = ready_tx.send(Ok(()));

    let mut links: HashMap<(u32, u32), pw::link::Link> = HashMap::new();
    let mut captured_apps: BTreeSet<String> = BTreeSet::new();
    let mut known_app_nodes: HashSet<u32> = HashSet::new();
    while running.load(Ordering::Relaxed) {
        pw_loop.iterate(LOOP_TICK);
        crate::audio_stats::drain_reports(&report_rx, |_| None);
        if consumer_gone.get() {
            info!("System audio consumer dropped; stopping PipeWire capture");
            break;
        }
        if let Some(msg) = failed.borrow().clone() {
            let _ = stream.disconnect();
            bail!(msg);
        }
        if !dirty.replace(false) {
            continue;
        }
        let g = graph.borrow();
        let app_nodes: HashSet<u32> = g
            .nodes
            .iter()
            .filter(|(_, n)| n.media_class == "Stream/Output/Audio")
            .map(|(&id, _)| id)
            .collect();
        if tree_refreshed.elapsed() >= TREE_REFRESH || !app_nodes.is_subset(&known_app_nodes) {
            exclusion = build_exclusion(host);
            tree_refreshed = Instant::now();
        }
        known_app_nodes = app_nodes;
        let desired = plan_links(&g, capture_node, &exclusion);
        links.retain(|pair, _| desired.contains(pair));
        for &(out_port, in_port) in &desired {
            if links.contains_key(&(out_port, in_port)) {
                continue;
            }
            let Some(out_node) = g.ports.get(&out_port).map(|p| p.node_id) else { continue };
            let props = pw::properties::properties! {
                "link.output.node" => out_node.to_string(),
                "link.output.port" => out_port.to_string(),
                "link.input.node" => capture_node.to_string(),
                "link.input.port" => in_port.to_string(),
                "object.linger" => "false",
            };
            match core.create_object::<pw::link::Link>("link-factory", &props) {
                Ok(link) => {
                    links.insert((out_port, in_port), link);
                }
                Err(err) => warn!(error = %err, out_port, in_port, "Failed to link app audio to the capture"),
            }
        }
        // Log which apps are being shared whenever that changes (diagnosis).
        let apps: BTreeSet<String> = desired
            .iter()
            .filter_map(|(out, _)| g.ports.get(out))
            .filter_map(|p| g.nodes.get(&p.node_id))
            .map(|n| n.app_name.clone().unwrap_or_else(|| n.name.clone()))
            .collect();
        let skipped: BTreeSet<String> = g
            .nodes
            .values()
            .filter(|n| n.media_class == "Stream/Output/Audio" && !is_captured_app(&g, n, &exclusion))
            .map(|n| n.app_name.clone().unwrap_or_else(|| n.name.clone()))
            .collect();
        if apps != captured_apps {
            info!(apps = ?apps, excluded = ?skipped, links = links.len(), "System audio sources changed");
            captured_apps = apps;
        }
    }

    drop(links);
    let _ = stream.disconnect();
    info!("PipeWire system audio capture stopped");
    Ok(())
}

/// Binds libwebrtc's weak `pw_*` stubs to the real libpipewire before the first
/// `pw::init()` (see `capture::linux::ensure_pipewire_stubs`, which does the same
/// for screen capture; whichever runs first initialises them, the call is idempotent).
fn ensure_pipewire_stubs() -> Result<()> {
    use std::ffi::{c_char, c_int, c_void, CStr};
    use std::sync::OnceLock;

    extern "C" {
        fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
        fn dlerror() -> *mut c_char;
        #[link_name = "_ZN14modules_portal18InitializePipewireEPv"]
        fn webrtc_initialize_pipewire_stubs(module: *mut c_void);
        #[link_name = "_ZN14modules_portal21IsPipewireInitializedEv"]
        fn webrtc_is_pipewire_stubs_initialized() -> bool;
    }
    const RTLD_NOW: c_int = 0x2;
    const RTLD_GLOBAL: c_int = 0x100;

    static RESULT: OnceLock<std::result::Result<(), String>> = OnceLock::new();
    RESULT
        .get_or_init(|| unsafe {
            if webrtc_is_pipewire_stubs_initialized() {
                return Ok(());
            }
            let handle = dlopen(c"libpipewire-0.3.so.0".as_ptr(), RTLD_NOW | RTLD_GLOBAL);
            if handle.is_null() {
                let err = dlerror();
                let msg = if err.is_null() {
                    "unknown error".to_owned()
                } else {
                    CStr::from_ptr(err).to_string_lossy().into_owned()
                };
                return Err(format!("cannot load libpipewire-0.3.so.0: {msg}"));
            }
            webrtc_initialize_pipewire_stubs(handle);
            if webrtc_is_pipewire_stubs_initialized() {
                Ok(())
            } else {
                Err("libpipewire-0.3.so.0 is missing symbols required by the PipeWire stubs".to_owned())
            }
        })
        .clone()
        .map_err(|e| anyhow!("PipeWire unavailable: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CAPTURE: u32 = 100;
    const OUR_ENGINE: u32 = 4000;
    const ELECTRON_AUDIO: u32 = 3001;

    fn port(node_id: u32, output: bool, ch: &str) -> PortInfo {
        PortInfo { node_id, output, channel: Some(ch.to_string()), monitor: false }
    }

    fn app(class: &str, name: &str, client: u32) -> NodeInfo {
        NodeInfo {
            media_class: class.to_string(),
            name: name.to_string(),
            client_id: Some(client),
            ..Default::default()
        }
    }

    /// Game (Proton), our engine's voices (pipewire-alsa), Electron's sounds and
    /// the speakers' sink with its monitor.
    fn deck_graph() -> Graph {
        let mut g = Graph::default();
        g.clients.insert(1, ClientInfo { sec_pid: Some(5000), ..Default::default() }); // game
        g.clients.insert(2, ClientInfo { sec_pid: Some(OUR_ENGINE), ..Default::default() });
        g.clients.insert(3, ClientInfo { sec_pid: Some(ELECTRON_AUDIO), ..Default::default() });
        g.nodes.insert(10, app("Stream/Output/Audio", "isaac-ng.exe", 1));
        g.nodes.insert(20, app("Stream/Output/Audio", "alsa_playback.discord2-native-client", 2));
        g.nodes.insert(30, app("Stream/Output/Audio", "Chromium", 3));
        g.nodes.insert(40, app("Audio/Sink", "alsa_output.speakers", 9));
        g.nodes.insert(CAPTURE, app("Stream/Input/Audio", "discord2-system-audio-4000", 2));
        g.ports.insert(11, port(10, true, "FL"));
        g.ports.insert(12, port(10, true, "FR"));
        g.ports.insert(21, port(20, true, "FL"));
        g.ports.insert(22, port(20, true, "FR"));
        g.ports.insert(31, port(30, true, "MONO"));
        g.ports.insert(41, port(40, false, "FL"));
        g.ports.insert(42, PortInfo { monitor: true, ..port(40, true, "FL") });
        g.ports.insert(101, port(CAPTURE, false, "FL"));
        g.ports.insert(102, port(CAPTURE, false, "FR"));
        g
    }

    fn discord_tree() -> Exclusion {
        Exclusion {
            pids: process_tree(3000, &[(3001, 3000), (OUR_ENGINE, 3000), (4100, OUR_ENGINE), (5000, 1)]),
            binaries: HashSet::new(),
        }
    }

    #[test]
    fn links_other_apps_and_never_discord() {
        let g = deck_graph();
        let links = plan_links(&g, CAPTURE, &discord_tree());
        assert_eq!(links, BTreeSet::from([(11, 101), (12, 102)]));
    }

    #[test]
    fn mono_and_center_feed_both_sides_and_lfe_is_dropped() {
        let mut g = deck_graph();
        g.clients.insert(3, ClientInfo { sec_pid: Some(7000), ..Default::default() });
        g.nodes.insert(50, app("Stream/Output/Audio", "surround", 1));
        g.ports.insert(51, port(50, true, "LFE"));
        g.ports.insert(52, port(50, true, "RR"));
        let links = plan_links(&g, CAPTURE, &discord_tree());
        assert!(links.contains(&(31, 101)) && links.contains(&(31, 102)), "{links:?}");
        assert!(links.contains(&(52, 102)) && !links.contains(&(52, 101)));
        assert!(!links.iter().any(|(o, _)| *o == 51));
    }

    #[test]
    fn excludes_by_announced_pid_binary_or_own_node_name() {
        let excl = Exclusion {
            pids: HashSet::from([42]),
            binaries: HashSet::from(["discord2-desktop".to_string()]),
        };
        let mut node = app("Stream/Output/Audio", "x", 1);
        let client = ClientInfo { sec_pid: Some(9), ..Default::default() };
        assert!(!excl.excludes(&node, Some(&client)));
        // Sandboxed Chromium audio service: namespaced PID, but the same executable.
        let sandboxed = ClientInfo { sec_pid: Some(9), app_pid: Some(2), binary: Some("discord2-desktop".into()) };
        assert!(excl.excludes(&node, Some(&sandboxed)));
        node.app_pid = Some(42);
        assert!(excl.excludes(&node, Some(&client)));
        let own = app("Stream/Output/Audio", "discord2-anything", 1);
        assert!(excl.excludes(&own, None));
    }

    #[test]
    fn no_links_until_our_ports_exist() {
        let mut g = deck_graph();
        g.ports.remove(&102);
        assert!(plan_links(&g, CAPTURE, &discord_tree()).is_empty());
    }

    #[test]
    fn process_tree_and_stat_parsing() {
        let tree = process_tree(10, &[(11, 10), (12, 11), (13, 1), (14, 12)]);
        assert_eq!(tree, HashSet::from([10, 11, 12, 14]));
        assert_eq!(parse_stat_ppid("1234 (Web Content) S 77 1234 1234 0"), Some(77));
        assert_eq!(parse_stat_ppid("99 (a) b) (c) R 5 6"), Some(5));
        assert_eq!(parse_stat_ppid("garbage"), None);
        // Our own process is visible in /proc and has a parent.
        let parents = read_process_parents();
        assert!(parents.iter().any(|&(pid, _)| pid == std::process::id()));
    }

    /// Goertzel power of `freq` in interleaved stereo `samples` (left channel).
    fn tone_power(samples: &[i16], freq: f64) -> f64 {
        let k = 2.0 * (2.0 * std::f64::consts::PI * freq / 48_000.0).cos();
        let (mut s1, mut s2) = (0.0f64, 0.0f64);
        for &x in samples.iter().step_by(2) {
            let s0 = x as f64 + k * s1 - s2;
            s2 = s1;
            s1 = s0;
        }
        (s1 * s1 + s2 * s2 - k * s1 * s2) / (samples.len() as f64 / 2.0).powi(2)
    }

    fn write_tone_wav(path: &std::path::Path, freq: f64) {
        let n = 48_000 * 4;
        let mut data = Vec::with_capacity(44 + n * 2);
        data.extend_from_slice(b"RIFF");
        data.extend_from_slice(&((36 + n * 2) as u32).to_le_bytes());
        data.extend_from_slice(b"WAVEfmt ");
        data.extend_from_slice(&16u32.to_le_bytes());
        data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&48_000u32.to_le_bytes());
        data.extend_from_slice(&96_000u32.to_le_bytes());
        data.extend_from_slice(&2u16.to_le_bytes());
        data.extend_from_slice(&16u16.to_le_bytes());
        data.extend_from_slice(b"data");
        data.extend_from_slice(&((n * 2) as u32).to_le_bytes());
        for i in 0..n {
            let v = (8000.0 * (2.0 * std::f64::consts::PI * freq * i as f64 / 48_000.0).sin()) as i16;
            data.extend_from_slice(&v.to_le_bytes());
        }
        std::fs::write(path, data).unwrap();
    }

    /// Live check against the running PipeWire daemon (not in CI: needs a session).
    /// Plays 440 Hz from an unrelated process and 1 kHz from our own process tree
    /// (quietly, 4 s): only the 440 Hz tone may reach the capture.
    /// `cargo test -- --ignored live_per_app_capture --nocapture`
    #[test]
    #[ignore]
    fn live_per_app_capture_excludes_our_process_tree() {
        let _ = tracing_subscriber::fmt().with_env_filter("info").try_init();
        let dir = std::env::temp_dir().join(format!("d2-pw-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (foreign, own) = (dir.join("foreign.wav"), dir.join("own.wav"));
        write_tone_wav(&foreign, 440.0);
        write_tone_wav(&own, 1000.0);

        let (tx, mut rx) = mpsc::channel::<Vec<i16>>(1024);
        let running = Arc::new(AtomicBool::new(true));
        let worker = start(&tx, &running, Some(std::process::id())).expect("per-app capture starts");

        // Detached through `sh … &`: re-parented away from us, so not in our tree.
        std::process::Command::new("sh")
            .arg("-c")
            .arg(format!("pw-play --volume 0.1 '{}' >/dev/null 2>&1 &", foreign.display()))
            .status()
            .unwrap();
        // Direct child: part of our tree, like the engine's own voices.
        let mut child = std::process::Command::new("pw-play")
            .args(["--volume", "0.1"])
            .arg(&own)
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(3000));
        running.store(false, Ordering::Relaxed);
        worker.join().unwrap();
        let _ = child.kill();
        let _ = child.wait();

        let mut captured = Vec::new();
        while let Ok(frame) = rx.try_recv() {
            captured.extend(frame);
        }
        let _ = std::fs::remove_dir_all(&dir);
        assert!(captured.len() > 48_000 * 2, "captured {} samples", captured.len());
        // Skip the first 500 ms (links being made).
        let tail = &captured[48_000..];
        let (p440, p1k) = (tone_power(tail, 440.0), tone_power(tail, 1000.0));
        eprintln!("power 440 Hz = {p440:.1}, 1 kHz = {p1k:.1}");
        assert!(p440 > 1000.0, "foreign app missing from the capture: {p440}");
        assert!(p1k < p440 / 1000.0, "our own audio leaked: 1 kHz {p1k} vs 440 Hz {p440}");
    }

    #[test]
    fn channel_mapping() {
        assert_eq!(channel_sides(Some("FL")), (true, false));
        assert_eq!(channel_sides(Some("fr")), (false, true));
        assert_eq!(channel_sides(Some("MONO")), (true, true));
        assert_eq!(channel_sides(Some("LFE")), (false, false));
        assert_eq!(channel_sides(None), (true, true));
    }
}
