pub const ESCAPE_MARKER: char = '\u{f0000}';

pub enum Part<'a> {
    Text(&'a str),
    Surrogate(u16),
}

/// Decode the reversible UTF-8 spelling of JavaScript code units.
pub fn parts(mut text: &str) -> impl Iterator<Item = Result<Part<'_>, ()>> {
    std::iter::from_fn(move || {
        if text.is_empty() {
            return None;
        }
        let Some(next) = text.find(ESCAPE_MARKER) else {
            return Some(Ok(Part::Text(std::mem::take(&mut text))));
        };
        if next > 0 {
            let (head, tail) = text.split_at(next);
            text = tail;
            return Some(Ok(Part::Text(head)));
        }
        let (marker, tail) = text.split_at(ESCAPE_MARKER.len_utf8());
        if let Some(rest) = tail.strip_prefix(ESCAPE_MARKER) {
            text = rest;
            return Some(Ok(Part::Text(marker)));
        }
        text = "";
        let Some((hex, rest)) = tail.split_at_checked(4) else {
            return Some(Err(()));
        };
        let value = u16::from_str_radix(hex, 16).ok();
        Some(match value {
            Some(unit @ 0xd800..=0xdfff) if hex.bytes().all(|b| b.is_ascii_hexdigit()) => {
                text = rest;
                Ok(Part::Surrogate(unit))
            }
            _ => Err(()),
        })
    })
}

/// For pre-quoted JSON, only the transport escapes remain to be translated.
pub fn json_text(encoded: &str) -> String {
    let mut result = String::with_capacity(encoded.len());
    for part in parts(encoded) {
        match part.expect("validated wire string") {
            Part::Text(text) => result.push_str(text),
            Part::Surrogate(unit) => escape_unit(&mut result, unit),
        }
    }
    result
}

pub(crate) fn escape_unit(out: &mut String, unit: u16) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push_str("\\u");
    for shift in [12, 8, 4, 0] {
        out.push(char::from(HEX[usize::from(unit >> shift & 15)]));
    }
}
