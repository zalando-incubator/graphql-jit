use crate::wire::{DecodeResult, Location};
use serde::Serialize;

#[derive(Clone, Copy, Serialize)]
#[serde(untagged)]
pub(super) enum Segment<'a> {
    Key(&'a str),
    Index(usize),
}

#[derive(Serialize)]
pub(super) struct Site<'a> {
    pub(super) dest: &'static str,
    pub(super) locations: Vec<Location>,
    pub(super) path: Vec<Segment<'a>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(super) base: bool,
    pub(super) field: String,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub(super) ty: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) message: Option<String>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Binding<'a> {
    Field {
        table: &'static str,
        key: String,
        field: usize,
    },
    Literal {
        table: &'static str,
        key: String,
        field: usize,
        index: usize,
    },
    NullsResponse {
        table: &'static str,
        key: &'static str,
    },
    Type {
        table: &'static str,
        key: String,
        r#type: &'a str,
    },
}

#[derive(Default, Serialize)]
pub(super) struct Tables<'a> {
    pub(super) sites: Vec<Site<'a>>,
    pub(super) bindings: Vec<Binding<'a>>,
}

impl Tables<'_> {
    pub(super) fn serialize(&self, escaped: bool) -> DecodeResult<String> {
        let mut tables =
            serde_json::to_string(self).map_err(|_| "could not write runtime tables")?;
        if escaped {
            tables = graphql_jit_js_ast::text::json_text(&tables);
        }
        Ok(tables)
    }
}
