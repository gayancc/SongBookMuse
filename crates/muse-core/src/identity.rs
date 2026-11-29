//! MIDI Universal Identity Reply parsing (`F0 7E <dev> 06 02 <mfr> <family:2> <member:2> <ver:4> F7`).
//! Used to show the instrument actually connected behind a MIDI port instead of the port name.

use serde::Serialize;

/// The Universal Non-Realtime Identity Request, sent to every device on a port.
pub const IDENTITY_REQUEST: [u8; 6] = [0xf0, 0x7e, 0x7f, 0x06, 0x01, 0xf7];

/// CME makes the WIDI Bluetooth MIDI adapters, which answer Identity Requests themselves.
const CME: &[u8] = &[0x00, 0x20, 0x63];

/// Manufacturers whose replies come from a MIDI interface rather than the instrument.
const INTERFACE_MANUFACTURERS: &[&[u8]] = &[CME];

const MANUFACTURERS: &[(&[u8], &str)] = &[
    (&[0x01], "Sequential"),
    (&[0x04], "Moog"),
    (&[0x07], "Kurzweil"),
    (&[0x0f], "Ensoniq"),
    (&[0x10], "Oberheim"),
    (&[0x18], "E-mu"),
    (&[0x33], "Clavia"),
    (&[0x3e], "Waldorf"),
    (&[0x40], "Kawai"),
    (&[0x41], "Roland"),
    (&[0x42], "Korg"),
    (&[0x43], "Yamaha"),
    (&[0x44], "Casio"),
    (&[0x47], "Akai"),
    (&[0x00, 0x00, 0x0e], "Alesis"),
    (&[0x00, 0x20, 0x29], "Novation"),
    (&[0x00, 0x20, 0x32], "Behringer"),
    (&[0x00, 0x20, 0x33], "Access"),
    (&[0x00, 0x20, 0x63], "CME"),
    (&[0x00, 0x20, 0x6b], "Arturia"),
    (&[0x00, 0x21, 0x09], "Native Instruments"),
];

struct Model {
    manufacturer: &'static [u8],
    family: [u8; 2],
    member: [u8; 2],
    name: &'static str,
}

/// Models confirmed from a live Identity Reply.
const MODELS: &[Model] = &[Model {
    manufacturer: &[0x43],
    family: [0x00, 0x44],
    member: [0x42, 0x1c],
    name: "Genos",
}];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    pub manufacturer: Vec<u8>,
    pub family: [u8; 2],
    pub member: [u8; 2],
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct InstrumentName {
    pub manufacturer: String,
    pub model: Option<String>,
    /// Display name, for example "Yamaha Genos" or "Roland".
    pub name: String,
}

/// Parses a Universal Identity Reply. Returns `None` for any other message.
pub fn parse_identity_reply(bytes: &[u8]) -> Option<Identity> {
    let body = bytes.strip_prefix(&[0xf0, 0x7e])?.strip_suffix(&[0xf7])?;
    let [_device, 0x06, 0x02, rest @ ..] = body else {
        return None;
    };
    if rest.iter().any(|&b| b > 0x7f) {
        return None;
    }
    let id_len = if rest.first() == Some(&0x00) { 3 } else { 1 };
    // Manufacturer + family (2) + member (2) + version (4).
    if rest.len() != id_len + 8 {
        return None;
    }
    Some(Identity {
        manufacturer: rest[..id_len].to_vec(),
        family: [rest[id_len], rest[id_len + 1]],
        member: [rest[id_len + 2], rest[id_len + 3]],
    })
}

/// Names a parsed identity; `None` when the manufacturer is not known.
pub fn describe_identity(identity: &Identity) -> Option<InstrumentName> {
    let manufacturer = MANUFACTURERS
        .iter()
        .find(|(id, _)| *id == identity.manufacturer.as_slice())
        .map(|(_, name)| (*name).to_string())?;
    let model = MODELS
        .iter()
        .find(|model| {
            model.manufacturer == identity.manufacturer.as_slice()
                && model.family == identity.family
                && model.member == identity.member
        })
        .map(|model| model.name.to_string());
    let name = match &model {
        Some(model) => format!("{manufacturer} {model}"),
        None => manufacturer.clone(),
    };
    Some(InstrumentName {
        manufacturer,
        model,
        name,
    })
}

/// Picks the instrument from all Identity Replies heard on one port. A wireless adapter
/// (CME WIDI) answers for itself, so its reply is ignored; `None` when only it answered.
pub fn identify_instrument(replies: &[Vec<u8>]) -> Option<InstrumentName> {
    replies
        .iter()
        .filter_map(|bytes| parse_identity_reply(bytes))
        .filter(|id| !INTERFACE_MANUFACTURERS.contains(&id.manufacturer.as_slice()))
        .find_map(|id| describe_identity(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    const GENOS: [u8; 15] = [
        0xf0, 0x7e, 0x7f, 0x06, 0x02, 0x43, 0x00, 0x44, 0x42, 0x1c, 0x0b, 0x00, 0x00, 0x01, 0xf7,
    ];
    const WIDI: [u8; 17] = [
        0xf0, 0x7e, 0x7f, 0x06, 0x02, 0x00, 0x20, 0x63, 0x0f, 0x09, 0x00, 0x00, 0x30, 0x32, 0x36,
        0x30, 0xf7,
    ];

    #[test]
    fn names_a_genos_behind_a_widi_adapter() {
        let found = identify_instrument(&[WIDI.to_vec(), GENOS.to_vec()]).unwrap();
        assert_eq!(found.name, "Yamaha Genos");
        assert_eq!(found.model.as_deref(), Some("Genos"));
    }

    #[test]
    fn ignores_an_adapter_that_answers_alone() {
        assert_eq!(identify_instrument(&[WIDI.to_vec()]), None);
    }

    #[test]
    fn names_the_manufacturer_of_an_unlisted_model() {
        let roland = [
            0xf0, 0x7e, 0x10, 0x06, 0x02, 0x41, 0x01, 0x02, 0x03, 0x04, 0, 0, 0, 0, 0xf7,
        ];
        let found = identify_instrument(&[roland.to_vec()]).unwrap();
        assert_eq!(found.name, "Roland");
        assert_eq!(found.model, None);
    }

    #[test]
    fn rejects_other_and_malformed_messages() {
        assert_eq!(parse_identity_reply(&IDENTITY_REQUEST), None);
        assert_eq!(parse_identity_reply(&GENOS[..10]), None);
        assert_eq!(
            parse_identity_reply(&[
                0xf0, 0x43, 0x73, 0x01, 0x52, 0x25, 0x11, 0x01, 0x01, 0x00, 0xf7
            ]),
            None
        );
    }
}
