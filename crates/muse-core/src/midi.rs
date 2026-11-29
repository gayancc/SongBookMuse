use crate::{Result, invalid};
use serde::{Deserialize, Serialize};

pub const MAX_SYSEX_BYTES: usize = 512;
pub const MAX_TARGET_LEN: usize = 128;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MidiMessage {
    Program {
        channel: u8,
        program: u8,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
    },
    Control {
        channel: u8,
        controller: u8,
        value: u8,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
    },
    NoteOn {
        channel: u8,
        note: u8,
        velocity: u8,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
    },
    NoteOff {
        channel: u8,
        note: u8,
        velocity: u8,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
    },
    Sysex {
        data: Vec<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
    },
}

fn validate_target(target: Option<&str>) -> Result<()> {
    if let Some(name) = target {
        if name.len() > MAX_TARGET_LEN || name.chars().any(char::is_control) {
            return Err(invalid("MIDI output target name is invalid"));
        }
    }
    Ok(())
}

impl MidiMessage {
    pub fn target(&self) -> Option<&str> {
        let target = match self {
            Self::Program { target, .. }
            | Self::Control { target, .. }
            | Self::NoteOn { target, .. }
            | Self::NoteOff { target, .. }
            | Self::Sysex { target, .. } => target.as_deref(),
        };
        target.map(str::trim).filter(|name| !name.is_empty())
    }

    pub fn with_target(mut self, next: Option<String>) -> Self {
        let cleaned = next.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        match &mut self {
            Self::Program { target, .. }
            | Self::Control { target, .. }
            | Self::NoteOn { target, .. }
            | Self::NoteOff { target, .. }
            | Self::Sysex { target, .. } => *target = cleaned,
        }
        self
    }

    pub fn bytes(&self) -> Result<Vec<u8>> {
        validate_target(self.target())?;
        if let Self::Sysex { data, .. } = self {
            if data.len() < 3 || data.len() > MAX_SYSEX_BYTES {
                return Err(invalid(
                    "SysEx messages must be 3–512 bytes starting with F0 and ending with F7",
                ));
            }
            if data.first() != Some(&0xf0)
                || data.last() != Some(&0xf7)
                || data[1..data.len() - 1].iter().any(|&b| b > 0x7f)
            {
                return Err(invalid(
                    "SysEx messages must start with F0, end with F7, and contain 7-bit data bytes",
                ));
            }
            return Ok(data.clone());
        }
        let (channel, status, one, two) = match *self {
            Self::Program {
                channel, program, ..
            } => (channel, 0xc0, program, None),
            Self::Control {
                channel,
                controller,
                value,
                ..
            } => (channel, 0xb0, controller, Some(value)),
            Self::NoteOn {
                channel,
                note,
                velocity,
                ..
            } => (channel, 0x90, note, Some(velocity)),
            Self::NoteOff {
                channel,
                note,
                velocity,
                ..
            } => (channel, 0x80, note, Some(velocity)),
            Self::Sysex { .. } => unreachable!(),
        };
        if !(1..=16).contains(&channel) || one > 127 || two.is_some_and(|d| d > 127) {
            return Err(invalid("MIDI channels are 1–16 and data values are 0–127"));
        }
        let mut bytes = vec![status | (channel - 1), one];
        bytes.extend(two);
        Ok(bytes)
    }
}

/// Decodes a raw incoming MIDI packet into a storable `MidiMessage` for MIDI capture.
/// Returns `None` for realtime/unsupported packets or malformed frames.
pub fn decode_midi_bytes(bytes: &[u8]) -> Option<MidiMessage> {
    if bytes.is_empty() {
        return None;
    }
    if bytes[0] == 0xf0 {
        if bytes.len() >= 3
            && bytes.len() <= MAX_SYSEX_BYTES
            && bytes.last() == Some(&0xf7)
            && bytes[1..bytes.len() - 1].iter().all(|&b| b <= 0x7f)
        {
            return Some(MidiMessage::Sysex {
                data: bytes.to_vec(),
                target: None,
            });
        }
        return None;
    }
    let status = bytes[0] & 0xf0;
    let channel = (bytes[0] & 0x0f) + 1;
    match (status, bytes) {
        (0xc0, [_, program]) if *program <= 127 => Some(MidiMessage::Program {
            channel,
            program: *program,
            target: None,
        }),
        (0xb0, [_, controller, value]) if *controller <= 127 && *value <= 127 => {
            Some(MidiMessage::Control {
                channel,
                controller: *controller,
                value: *value,
                target: None,
            })
        }
        (0x90, [_, note, velocity]) if *note <= 127 && *velocity <= 127 => {
            if *velocity == 0 {
                None
            } else {
                Some(MidiMessage::NoteOn {
                    channel,
                    note: *note,
                    velocity: *velocity,
                    target: None,
                })
            }
        }
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MidiAction {
    PreviousSong,
    NextSong,
    PageUp,
    PageDown,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MidiBinding {
    pub channel: u8,
    pub number: u8,
    pub note: bool,
    pub action: MidiAction,
}

impl MidiBinding {
    pub fn matches(&self, bytes: &[u8]) -> bool {
        let [status, number, value] = bytes else {
            return false;
        };
        (1..=16).contains(&self.channel)
            && (*status & 0x0f) == self.channel - 1
            && *number == self.number
            && (1..=127).contains(value)
            && (*status & 0xf0) == if self.note { 0x90 } else { 0xb0 }
    }
}

pub fn encode_sequence(messages: &[MidiMessage]) -> Result<Vec<Vec<u8>>> {
    if messages.len() > 64 {
        return Err(invalid("A song supports up to 64 MIDI events"));
    }
    messages.iter().map(MidiMessage::bytes).collect()
}
