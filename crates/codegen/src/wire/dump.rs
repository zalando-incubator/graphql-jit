use super::{decode, decode_coercer};

/// Decode a wire buffer into a human-readable semantic plan.
pub fn dump(bytes: &[u8]) -> Result<String, &'static str> {
    if bytes.get(9) == Some(&1) {
        Ok(format!("{:#?}", decode_coercer(bytes)?))
    } else {
        Ok(format!("{:#?}", decode(bytes)?))
    }
}
