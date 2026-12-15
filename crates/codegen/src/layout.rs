use crate::{tables::Segment, wire::Field};
use graphql_jit_js_ast::Name;

pub(super) const PATH: Name = Name::fixed("path");

#[derive(Clone)]
pub(super) struct Position<'a> {
    pub(super) parent: &'a str,
    pub(super) nodes: &'a [usize],
    pub(super) field: usize,
    pub(super) path: Vec<Segment<'a>>,
    pub(super) depth: usize,
    pub(super) relative: bool,
}

impl<'a> Position<'a> {
    pub(super) fn field(&self, parent: &'a str, field: &'a Field<'a>) -> Self {
        let mut path = self.path.clone();
        path.push(Segment::Key(field.key));
        Self {
            parent,
            nodes: &field.nodes,
            field: field.id,
            path,
            ..*self
        }
    }

    pub(super) fn item(&self) -> Self {
        let mut path = self.path.clone();
        path.push(Segment::Index(self.depth));
        Self {
            path,
            depth: self.depth + 1,
            ..*self
        }
    }

    pub(super) fn parameters(&self) -> impl Iterator<Item = Name> {
        self.scope().parameters()
    }

    pub(super) fn scope(&self) -> Scope {
        Scope {
            relative: self.relative,
            depth: self.depth,
        }
    }
}

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
pub(super) struct Scope {
    pub(super) relative: bool,
    pub(super) depth: usize,
}

impl Scope {
    pub(super) fn parameters(self) -> impl Iterator<Item = Name> {
        self.relative
            .then_some(PATH)
            .into_iter()
            .chain((0..self.depth).map(index_name))
    }
}

pub(super) fn index_name(index: usize) -> Name {
    Name::numbered("i", index)
}
