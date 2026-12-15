use crate::text;

pub(super) fn quote(out: &mut String, value: &str, escaped: bool) {
    out.push('"');
    if escaped {
        for part in text::parts(value) {
            match part.expect("validated wire string") {
                text::Part::Text(text) => quote_body(out, text),
                text::Part::Surrogate(unit) => text::escape_unit(out, unit),
            }
        }
    } else {
        quote_body(out, value);
    }
    out.push('"');
}

#[allow(clippy::single_match)] // Keep the UTF-8 byte pattern next to the other byte cases.
fn quote_body(out: &mut String, text: &str) {
    let mut start = 0;
    let bytes = text.as_bytes();
    for (index, &byte) in bytes.iter().enumerate() {
        match byte {
            b'"' | b'\\' => {
                out.push_str(&text[start..index]);
                out.push('\\');
                out.push(char::from(byte));
                start = index + 1;
            }
            0..=31 => {
                out.push_str(&text[start..index]);
                text::escape_unit(out, u16::from(byte));
                start = index + 1;
            }
            // The UTF-8 lead byte is on a character boundary. The trailing
            // bytes cannot match any of the cases in this loop.
            0xe2 => match bytes.get(index + 1..index + 3) {
                Some([0x80, last @ (0xa8 | 0xa9)]) => {
                    out.push_str(&text[start..index]);
                    text::escape_unit(out, 0x2028 + u16::from(*last - 0xa8));
                    start = index + 3;
                }
                _ => {}
            },
            _ => {}
        }
    }
    out.push_str(&text[start..]);
}
