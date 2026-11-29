use muse_core::{InstrumentName, MidiAction, MidiBinding, MidiMessage};
use serde::Serialize;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::collections::{HashMap, HashSet};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::{thread, time::Duration};

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use midir::{
    ConnectErrorKind, Ignore, MidiInput, MidiInputConnection, MidiInputPort, MidiOutput,
    MidiOutputConnection, MidiOutputPort,
};

/// Attempts to open a port before giving up. Windows fails the first `midiInOpen` /
/// `midiOutOpen` on an idle Bluetooth endpoint (for example a CME WIDI behind the KORG
/// BLE-MIDI driver) and then succeeds once the link has woken up.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const CONNECT_ATTEMPTS: u32 = 4;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const CONNECT_BACKOFF: Duration = Duration::from_millis(120);

/// Whether a failed open is worth retrying. A port another program holds
/// (`MMSYSERR_ALLOCATED`) and a port that has disappeared are reported at once.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn connect_is_transient(kind: ConnectErrorKind) -> bool {
    match kind {
        ConnectErrorKind::InvalidPort => false,
        ConnectErrorKind::Other(message) => !message.contains("ALLOCATED"),
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn connect_failure(kind: ConnectErrorKind, direction: &str, label: &str, detail: &str) -> String {
    match kind {
        ConnectErrorKind::InvalidPort => {
            format!("MIDI {direction} {label} disconnected; refresh devices in Settings")
        }
        ConnectErrorKind::Other(message) if message.contains("ALLOCATED") => {
            format!("MIDI {direction} {label} is in use by another program; close it and try again")
        }
        ConnectErrorKind::Other(_) => format!(
            "MIDI {direction} {label} failed to open after {CONNECT_ATTEMPTS} attempts ({detail}); \
             reconnect the device and try again"
        ),
    }
}

/// An open MIDI input. Dropping it stops delivery at once and closes the port on a
/// background thread: midir 0.11's WinMM close holds its handle lock while `midiInStop` and
/// `midiInReset` wait for a running callback, and that callback takes the same lock to
/// requeue a SysEx buffer. A SysEx arriving during close (a Genos sends a burst after every
/// Registration change) would otherwise deadlock the app's command thread.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
struct InputHandle {
    connection: Option<MidiInputConnection<()>>,
    listening: Arc<AtomicBool>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
impl Drop for InputHandle {
    fn drop(&mut self) {
        self.listening.store(false, Ordering::SeqCst);
        if let Some(connection) = self.connection.take() {
            // If the thread cannot start, the connection closes here as before.
            let _ = thread::Builder::new()
                .name("midi-input-close".into())
                .spawn(move || drop(connection));
        }
    }
}

/// Opens an exact input port, retrying the transient Windows open failure.
/// `make_callback` builds a fresh callback for each attempt because midir consumes it.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn connect_input<F>(
    mut device: MidiInput,
    port: &MidiInputPort,
    label: &str,
    client: &str,
    mut make_callback: impl FnMut() -> F,
) -> Result<InputHandle, String>
where
    F: FnMut(u64, &[u8], &mut ()) + Send + 'static,
{
    let listening = Arc::new(AtomicBool::new(true));
    let mut attempt = 1;
    loop {
        let mut callback = make_callback();
        let active = Arc::clone(&listening);
        let guarded = move |stamp: u64, data: &[u8], user: &mut ()| {
            // Nothing is delivered once the handle has been dropped.
            if active.load(Ordering::SeqCst) {
                callback(stamp, data, user);
            }
        };
        match device.connect(port, client, guarded, ()) {
            Ok(connection) => {
                return Ok(InputHandle {
                    connection: Some(connection),
                    listening,
                });
            }
            Err(e) if attempt < CONNECT_ATTEMPTS && connect_is_transient(e.kind()) => {
                device = e.into_inner();
                thread::sleep(CONNECT_BACKOFF * attempt);
                attempt += 1;
            }
            Err(e) => return Err(connect_failure(e.kind(), "input", label, &e.to_string())),
        }
    }
}

/// Opens an exact output port, retrying the transient Windows open failure.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn connect_output(
    mut device: MidiOutput,
    port: &MidiOutputPort,
    label: &str,
) -> Result<MidiOutputConnection, String> {
    let mut attempt = 1;
    loop {
        match device.connect(port, "SongBookMuse") {
            Ok(connection) => return Ok(connection),
            Err(e) if attempt < CONNECT_ATTEMPTS && connect_is_transient(e.kind()) => {
                device = e.into_inner();
                thread::sleep(CONNECT_BACKOFF * attempt);
                attempt += 1;
            }
            Err(e) => return Err(connect_failure(e.kind(), "output", label, &e.to_string())),
        }
    }
}

#[derive(Serialize)]
pub struct Ports {
    supported: bool,
    inputs: Vec<Port>,
    outputs: Vec<Port>,
    connected_input: Option<String>,
    connected_output: Option<String>,
    connected_outputs: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct Port {
    id: String,
    label: String,
}

/// The instrument that answered an Identity Request behind an output port.
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]
pub struct DetectedInstrument {
    /// Output port label, as stored in song MIDI targets.
    output: String,
    #[serde(flatten)]
    instrument: InstrumentName,
}

/// How long to collect Identity Replies. A Genos behind a CME WIDI answers within ~15 ms;
/// the margin covers a Bluetooth link waking from idle.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const IDENTIFY_WAIT: Duration = Duration::from_millis(700);

#[cfg(not(any(target_os = "android", target_os = "ios")))]
type IdentityReplies = Arc<Mutex<HashMap<String, Vec<Vec<u8>>>>>;

#[derive(Clone, Serialize)]
pub struct CapturedMidi {
    pub port: String,
    pub message: MidiMessage,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
struct ConnectedOutput {
    id: String,
    label: String,
    conn: MidiOutputConnection,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
struct SavedInput {
    id: String,
    bindings: Vec<MidiBinding>,
    notify: Arc<dyn Fn(MidiAction) + Send + Sync>,
}

#[derive(Default)]
pub struct Midi {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    input: Option<InputHandle>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    outputs: Vec<ConnectedOutput>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    input_id: Option<String>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    saved_input: Option<SavedInput>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    capture_inputs: Vec<InputHandle>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn assign_port_ids<P>(items: Vec<(P, String, String)>) -> Vec<(P, Port)> {
    let mut seen: HashMap<String, usize> = HashMap::new();
    items
        .into_iter()
        .map(|(port, raw_id, label)| {
            let trimmed = raw_id.trim();
            let base = if !trimmed.is_empty() {
                format!("id:{trimmed}")
            } else {
                format!("name:{label}")
            };
            let occurrence = *seen
                .entry(base.clone())
                .and_modify(|count| *count += 1)
                .or_insert(0);
            let id = if occurrence == 0 {
                base
            } else {
                format!("{base}#{occurrence}")
            };
            (port, Port { id, label })
        })
        .collect()
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn list_inputs(device: &MidiInput) -> Vec<(midir::MidiInputPort, Port)> {
    let items = device
        .ports()
        .into_iter()
        .filter_map(|p| {
            let label = device.port_name(&p).ok()?;
            let raw_id = p.id();
            Some((p, raw_id, label))
        })
        .collect();
    assign_port_ids(items)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn list_outputs(device: &MidiOutput) -> Vec<(midir::MidiOutputPort, Port)> {
    let items = device
        .ports()
        .into_iter()
        .filter_map(|p| {
            let label = device.port_name(&p).ok()?;
            let raw_id = p.id();
            Some((p, raw_id, label))
        })
        .collect();
    assign_port_ids(items)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn strip_in_suffix(label: &str) -> &str {
    let trimmed = label.trim();
    for suffix in [" (IN)", " IN", "-IN", "_IN", " (in)", " in"] {
        if let Some(base) = trimmed.strip_suffix(suffix) {
            return base.trim();
        }
    }
    trimmed
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn strip_out_suffix(label: &str) -> &str {
    let trimmed = label.trim();
    for suffix in [" (OUT)", " OUT", "-OUT", "_OUT", " (out)", " out"] {
        if let Some(base) = trimmed.strip_suffix(suffix) {
            return base.trim();
        }
    }
    trimmed
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn guess_output_for_input(input_label: &str, output_labels: &[String]) -> Option<String> {
    let base = strip_in_suffix(input_label);
    output_labels
        .iter()
        .find(|out| strip_out_suffix(out).eq_ignore_ascii_case(base))
        .cloned()
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn open_input(
    id: &str,
    bindings: Vec<MidiBinding>,
    notify: Arc<dyn Fn(MidiAction) + Send + Sync>,
) -> Result<InputHandle, String> {
    let mut device = MidiInput::new("SongBookMuse").map_err(|e| e.to_string())?;
    device.ignore(Ignore::All);
    let (port, info) = list_inputs(&device)
        .into_iter()
        .find(|(_, p)| p.id == id)
        .ok_or("MIDI input is no longer available")?;
    let bindings = Arc::new(bindings);
    connect_input(device, &port, &info.label, "SongBookMuse", || {
        let bindings = Arc::clone(&bindings);
        let notify = Arc::clone(&notify);
        move |_: u64, data: &[u8], _: &mut ()| {
            if let Some(mapping) = bindings.iter().find(|binding| binding.matches(data)) {
                notify(mapping.action);
            }
        }
    })
}

/// Opens `info` to collect Identity Replies for the output port labelled `output`.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn listen_for_identity(
    info: &Port,
    output: &str,
    replies: &IdentityReplies,
) -> Option<InputHandle> {
    let mut device = MidiInput::new("SongBookMuse").ok()?;
    device.ignore(Ignore::Time | Ignore::ActiveSense);
    let (port, _) = list_inputs(&device)
        .into_iter()
        .find(|(_, p)| p.id == info.id)?;
    connect_input(device, &port, &info.label, "SongBookMuse-Identify", || {
        let replies = Arc::clone(replies);
        let output = output.to_string();
        move |_: u64, data: &[u8], _: &mut ()| {
            if muse_core::parse_identity_reply(data).is_some() {
                if let Ok(mut heard) = replies.lock() {
                    heard.entry(output.clone()).or_default().push(data.to_vec());
                }
            }
        }
    })
    .ok()
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn reopen_output(id: &str) -> Result<MidiOutputConnection, String> {
    let device = MidiOutput::new("SongBookMuse").map_err(|e| e.to_string())?;
    let (port, info) = list_outputs(&device)
        .into_iter()
        .find(|(_, p)| p.id == id)
        .ok_or_else(|| format!("MIDI output is no longer available ({id})"))?;
    connect_output(device, &port, &info.label)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
impl Midi {
    pub fn ports(&self) -> Result<Ports, String> {
        let input = MidiInput::new("SongBookMuse").map_err(|e| e.to_string())?;
        let output = MidiOutput::new("SongBookMuse").map_err(|e| e.to_string())?;
        let connected_outputs: Vec<String> = self.outputs.iter().map(|o| o.id.clone()).collect();
        Ok(Ports {
            supported: true,
            inputs: list_inputs(&input).into_iter().map(|(_, p)| p).collect(),
            outputs: list_outputs(&output).into_iter().map(|(_, p)| p).collect(),
            connected_input: self.input_id.clone(),
            connected_output: connected_outputs.first().cloned(),
            connected_outputs,
        })
    }

    pub fn connect(
        &mut self,
        input_id: Option<String>,
        output_ids: Vec<String>,
        bindings: Vec<MidiBinding>,
        notify: impl Fn(MidiAction) + Send + Sync + 'static,
    ) -> Result<(), String> {
        if bindings.len() > 64
            || bindings
                .iter()
                .any(|b| !(1..=16).contains(&b.channel) || b.number > 127)
        {
            return Err("Invalid MIDI mapping".into());
        }
        self.capture_inputs.clear();
        self.input.take();
        self.outputs.clear();
        self.input_id = None;
        self.saved_input = None;

        let mut seen = HashSet::new();
        let mut connected_outputs = Vec::new();
        for id in output_ids.into_iter().filter(|id| !id.is_empty()) {
            if !seen.insert(id.clone()) {
                continue;
            }
            let device = MidiOutput::new("SongBookMuse").map_err(|e| e.to_string())?;
            let (port, info) = list_outputs(&device)
                .into_iter()
                .find(|(_, p)| p.id == id || p.label == id)
                .ok_or_else(|| format!("MIDI output is no longer available ({id})"))?;
            let conn = connect_output(device, &port, &info.label)?;
            connected_outputs.push(ConnectedOutput {
                id: info.id,
                label: info.label,
                conn,
            });
        }

        let notify: Arc<dyn Fn(MidiAction) + Send + Sync> = Arc::new(notify);
        let input = if let Some(ref id) = input_id {
            Some(open_input(id, bindings.clone(), Arc::clone(&notify))?)
        } else {
            None
        };
        if let Some(ref id) = input_id {
            self.saved_input = Some(SavedInput {
                id: id.clone(),
                bindings,
                notify,
            });
        }
        self.input = input;
        self.outputs = connected_outputs;
        self.input_id = input_id;
        Ok(())
    }

    pub fn start_capture(
        &mut self,
        on_capture: impl Fn(CapturedMidi) + Send + Sync + 'static,
    ) -> Result<usize, String> {
        self.capture_inputs.clear();
        // Release the active input temporarily so BLE/WinMM drivers don't fail with MMSYSERR_ALLOCATED.
        self.input.take();

        let output_labels: Vec<String> = {
            let out_dev = MidiOutput::new("SongBookMuse").map_err(|e| e.to_string())?;
            list_outputs(&out_dev)
                .into_iter()
                .map(|(_, p)| p.label)
                .collect()
        };

        let probe = MidiInput::new("SongBookMuse").map_err(|e| e.to_string())?;
        let available: Vec<Port> = list_inputs(&probe).into_iter().map(|(_, p)| p).collect();
        if available.is_empty() {
            self.restore_input();
            return Err("No MIDI input ports found to capture from".into());
        }

        let callback: Arc<dyn Fn(CapturedMidi) + Send + Sync> = Arc::new(on_capture);
        let mut opened = Vec::new();
        for port_info in available {
            let mut dev = match MidiInput::new("SongBookMuse") {
                Ok(d) => d,
                Err(_) => continue,
            };
            dev.ignore(Ignore::Time | Ignore::ActiveSense);
            let Some((port, _)) = list_inputs(&dev)
                .into_iter()
                .find(|(_, p)| p.id == port_info.id)
            else {
                continue;
            };
            let target = guess_output_for_input(&port_info.label, &output_labels);
            let opened_port =
                connect_input(dev, &port, &port_info.label, "SongBookMuse-Capture", || {
                    let cb = Arc::clone(&callback);
                    let label = port_info.label.clone();
                    let target = target.clone();
                    move |_: u64, data: &[u8], _: &mut ()| {
                        if let Some(msg) = muse_core::decode_midi_bytes(data) {
                            cb(CapturedMidi {
                                port: label.clone(),
                                message: msg.with_target(target.clone()),
                            });
                        }
                    }
                });
            if let Ok(handle) = opened_port {
                opened.push(handle);
            }
        }
        if opened.is_empty() {
            self.restore_input();
            return Err("Could not open any MIDI input port for capture".into());
        }
        let count = opened.len();
        self.capture_inputs = opened;
        Ok(count)
    }

    pub fn stop_capture(&mut self) {
        self.capture_inputs.clear();
        self.restore_input();
    }

    fn restore_input(&mut self) {
        if self.input.is_some() {
            return;
        }
        if let Some(ref saved) = self.saved_input {
            if let Ok(conn) =
                open_input(&saved.id, saved.bindings.clone(), Arc::clone(&saved.notify))
            {
                self.input = Some(conn);
            }
        }
    }

    /// Asks every output port that has a matching input port which instrument is behind it.
    /// Ports whose instrument does not answer (or only the wireless adapter answers) are omitted.
    pub fn identify(&mut self) -> Result<Vec<DetectedInstrument>, String> {
        if !self.capture_inputs.is_empty() {
            return Err("Stop recording before detecting instruments".into());
        }
        // Release the active input so BLE/WinMM drivers don't fail with MMSYSERR_ALLOCATED.
        self.input.take();
        let detected = self.identify_ports();
        self.restore_input();
        detected
    }

    fn identify_ports(&mut self) -> Result<Vec<DetectedInstrument>, String> {
        let out_dev = MidiOutput::new("SongBookMuse").map_err(|e| e.to_string())?;
        let outputs: Vec<Port> = list_outputs(&out_dev).into_iter().map(|(_, p)| p).collect();
        let labels: Vec<String> = outputs.iter().map(|p| p.label.clone()).collect();
        let probe = MidiInput::new("SongBookMuse").map_err(|e| e.to_string())?;

        let replies: IdentityReplies = Arc::default();
        let mut listeners = Vec::new();
        let mut paired: Vec<String> = Vec::new();
        for info in list_inputs(&probe).into_iter().map(|(_, p)| p) {
            let Some(output) = guess_output_for_input(&info.label, &labels) else {
                continue;
            };
            if paired.contains(&output) {
                continue;
            }
            if let Some(handle) = listen_for_identity(&info, &output, &replies) {
                listeners.push(handle);
                paired.push(output);
            }
        }

        // Temporary connections stay open until the replies are in.
        let temporary: Vec<MidiOutputConnection> = outputs
            .iter()
            .filter(|port| paired.contains(&port.label))
            .filter_map(|port| self.send_identity_request(port))
            .collect();
        thread::sleep(IDENTIFY_WAIT);
        drop(listeners);
        drop(temporary);

        let heard = replies
            .lock()
            .map_err(|_| "MIDI identification failed")?
            .clone();
        Ok(paired
            .into_iter()
            .filter_map(|output| {
                let instrument = muse_core::identify_instrument(heard.get(&output)?)?;
                Some(DetectedInstrument { output, instrument })
            })
            .collect())
    }

    /// Sends the Identity Request on an already connected output, or on a temporary
    /// connection that is returned so it stays open while replies arrive.
    fn send_identity_request(&mut self, port: &Port) -> Option<MidiOutputConnection> {
        let request = &muse_core::IDENTITY_REQUEST;
        if let Some(open) = self.outputs.iter_mut().find(|o| o.id == port.id) {
            if open.conn.send(request).is_err() {
                // A stale Bluetooth handle fails once after the link sleeps; reopen and retry.
                if let Ok(fresh) = reopen_output(&open.id) {
                    open.conn = fresh;
                    let _ = open.conn.send(request);
                }
            }
            return None;
        }
        let mut conn = reopen_output(&port.id).ok()?;
        conn.send(request).ok()?;
        Some(conn)
    }

    pub fn send(&mut self, messages: &[MidiMessage]) -> Result<(), String> {
        let bytes = muse_core::encode_sequence(messages).map_err(|error| error.to_string())?;
        if bytes.is_empty() {
            return Ok(());
        }
        if self.outputs.is_empty() {
            return Err("Connect a MIDI output to send this song's events".into());
        }

        let mut lost_indices: Vec<usize> = Vec::new();
        let mut missing_targets: Vec<String> = Vec::new();
        let mut send_error: Option<String> = None;

        for (msg, packet) in messages.iter().zip(bytes.iter()) {
            let matching_indices: Vec<usize> = if let Some(target) = msg.target() {
                let matches: Vec<usize> = self
                    .outputs
                    .iter()
                    .enumerate()
                    .filter(|(i, o)| {
                        !lost_indices.contains(i) && (o.id == target || o.label == target)
                    })
                    .map(|(i, _)| i)
                    .collect();
                if matches.is_empty() && !missing_targets.iter().any(|t| t == target) {
                    missing_targets.push(target.to_string());
                }
                matches
            } else {
                (0..self.outputs.len())
                    .filter(|i| !lost_indices.contains(i))
                    .collect()
            };

            for idx in matching_indices {
                let first = self.outputs[idx].conn.send(packet);
                // A stale Bluetooth handle fails once after the link sleeps; reopen and retry.
                let result = first.or_else(|_| {
                    let fresh = reopen_output(&self.outputs[idx].id)?;
                    self.outputs[idx].conn = fresh;
                    self.outputs[idx]
                        .conn
                        .send(packet)
                        .map_err(|e| e.to_string())
                });
                if let Err(error) = result {
                    let label = self.outputs[idx].label.clone();
                    lost_indices.push(idx);
                    if send_error.is_none() {
                        send_error = Some(format!(
                            "MIDI output lost ({label}). Reconnect in Settings. {error}"
                        ));
                    }
                }
            }
        }

        if !lost_indices.is_empty() {
            lost_indices.sort_unstable();
            for idx in lost_indices.into_iter().rev() {
                self.outputs.remove(idx);
            }
        }

        if let Some(error) = send_error {
            return Err(error);
        }
        if !missing_targets.is_empty() {
            return Err(format!(
                "MIDI output not connected: {}. Enable it in Settings → Controllers.",
                missing_targets.join(", ")
            ));
        }
        Ok(())
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
impl Midi {
    pub fn ports(&self) -> Result<Ports, String> {
        Ok(Ports {
            supported: false,
            inputs: vec![],
            outputs: vec![],
            connected_input: None,
            connected_output: None,
            connected_outputs: vec![],
        })
    }
    pub fn connect(
        &mut self,
        _: Option<String>,
        _: Vec<String>,
        _: Vec<MidiBinding>,
        _: impl Fn(MidiAction) + Send + Sync + 'static,
    ) -> Result<(), String> {
        Err("MIDI device access is unavailable on this build".into())
    }
    pub fn start_capture(
        &mut self,
        _: impl Fn(CapturedMidi) + Send + Sync + 'static,
    ) -> Result<usize, String> {
        Err("MIDI capture is unavailable on this build".into())
    }
    pub fn stop_capture(&mut self) {}
    pub fn identify(&mut self) -> Result<Vec<DetectedInstrument>, String> {
        Ok(vec![])
    }
    pub fn send(&mut self, messages: &[MidiMessage]) -> Result<(), String> {
        if messages.is_empty() {
            return Ok(());
        }
        Err("MIDI output is unavailable on this build".into())
    }
}

#[cfg(all(test, not(any(target_os = "android", target_os = "ios"))))]
mod tests {
    use super::*;

    #[test]
    fn assigns_unique_non_empty_ids_when_driver_returns_empty_ids() {
        let assigned = assign_port_ids(vec![
            (0usize, String::new(), "FCB1010 IN".to_string()),
            (1usize, String::new(), "Genos IN".to_string()),
            (2usize, String::new(), "Genos IN".to_string()),
            (3usize, "usb-1".to_string(), "USB MIDI".to_string()),
            (4usize, "usb-1".to_string(), "USB MIDI 2".to_string()),
        ]);
        let ids: Vec<(&str, &str)> = assigned
            .iter()
            .map(|(_, p)| (p.id.as_str(), p.label.as_str()))
            .collect();
        assert_eq!(
            ids,
            vec![
                ("name:FCB1010 IN", "FCB1010 IN"),
                ("name:Genos IN", "Genos IN"),
                ("name:Genos IN#1", "Genos IN"),
                ("id:usb-1", "USB MIDI"),
                ("id:usb-1#1", "USB MIDI 2"),
            ]
        );
    }

    #[test]
    fn retries_only_transient_open_failures() {
        assert!(connect_is_transient(ConnectErrorKind::Other(
            "could not create Windows MM MIDI input port"
        )));
        assert!(!connect_is_transient(ConnectErrorKind::Other(
            "MMSYSERR_ALLOCATED: the device is already in use"
        )));
        assert!(!connect_is_transient(ConnectErrorKind::InvalidPort));
    }

    #[test]
    fn explains_open_failures_by_cause() {
        assert!(
            connect_failure(ConnectErrorKind::InvalidPort, "output", "Genos OUT", "x")
                .contains("disconnected")
        );
        assert!(
            connect_failure(
                ConnectErrorKind::Other("MMSYSERR_ALLOCATED"),
                "input",
                "Genos IN",
                "x"
            )
            .contains("in use by another program")
        );
        assert!(
            connect_failure(
                ConnectErrorKind::Other("busy"),
                "output",
                "Genos OUT",
                "busy"
            )
            .contains("after 4 attempts")
        );
    }

    #[test]
    fn guesses_matching_output_port_for_input_label() {
        let outputs = vec![
            "Microsoft GS Wavetable Synth".to_string(),
            "FCB1010 OUT".to_string(),
            "Genos OUT".to_string(),
        ];
        assert_eq!(
            guess_output_for_input("FCB1010 IN", &outputs).as_deref(),
            Some("FCB1010 OUT")
        );
        assert_eq!(
            guess_output_for_input("Genos IN", &outputs).as_deref(),
            Some("Genos OUT")
        );
        assert_eq!(guess_output_for_input("Unknown IN", &outputs), None);
    }
}
