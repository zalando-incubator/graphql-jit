use super::Reader;
use crate::wire::DecodeResult;

impl<'a> Reader<'a> {
    pub(super) fn string_table(mut self) -> DecodeResult<(Vec<&'a str>, bool)> {
        let mut escaped = false;
        let strings = self.list(|r| {
            let size = u32::from_le_bytes(r.take(4)?.try_into().unwrap()) as usize;
            let text = std::str::from_utf8(r.take(size)?).map_err(|_| "invalid UTF-8")?;
            if text.contains(graphql_jit_js_ast::ESCAPE_MARKER) {
                if graphql_jit_js_ast::text::parts(text).any(|part| part.is_err()) {
                    return Err("invalid string escape");
                }
                escaped = true;
            }
            Ok(text)
        })?;
        self.done()?;
        Ok((strings, escaped))
    }
}
