use super::{Compiler, Position};
use crate::{
    layout::{PATH, Scope, index_name},
    tables::{Binding, Segment},
};
use graphql_jit_js_ast::{Expr, Stmt};

impl<'a> Compiler<'a> {
    pub(super) fn context(&self, property: &'static str) -> Expr {
        self.js.member(self.context, property)
    }

    pub(super) fn assign(&self, left: Expr, right: Expr) -> Stmt {
        self.js.expr_stmt(self.js.assign(left, right))
    }

    pub(super) fn literal_binding(&self, field: usize, index: usize) -> Expr {
        self.js
            .key(self.context("literals"), format!("l{field}_{index}"))
    }

    pub(super) fn scoped_args(&self, mut args: Vec<Expr>, pos: &Position<'_>) -> Vec<Expr> {
        args.extend(pos.parameters().map(|name| self.js.name(name)));
        args
    }

    pub(super) fn rt(&self, helper: &'static str, args: Vec<Expr>, pos: &Position<'_>) -> Expr {
        self.rt_in_scope(helper, args, pos.scope())
    }

    pub(super) fn rt_in_scope(
        &self,
        helper: &'static str,
        mut args: Vec<Expr>,
        scope: Scope,
    ) -> Expr {
        args.extend(scope.parameters().map(|name| self.js.name(name)));
        self.js.call(self.js.member(self.rt, helper), args)
    }

    pub(super) fn runtime_path(&self, pos: &Position<'a>) -> Expr {
        self.linked_path(pos.relative, &pos.path)
    }

    fn linked_path(&self, relative: bool, segments: &[Segment<'a>]) -> Expr {
        let mut path = if relative {
            self.js.name(PATH)
        } else {
            self.undef
        };
        for segment in segments {
            let value = match segment {
                Segment::Key(key) => self.js.str(*key),
                Segment::Index(index) => self.js.name(index_name(*index)),
            };
            path = self.js.object(vec![
                self.js.named_property("key", value),
                self.js.named_property("prev", path),
            ]);
        }
        path
    }

    pub(super) fn field_info(&mut self, pos: &Position<'a>) -> Expr {
        let key = format!("info{}", pos.field);
        if self.bound_infos.insert(pos.field) {
            self.tables.bindings.push(Binding::Field {
                table: "resolveInfos",
                key: key.clone(),
                field: pos.field,
            });
        }
        // List completion uses item paths for errors, but the type hooks
        // receive the path of the field that returned the list.
        let field_len = pos
            .path
            .iter()
            .rposition(|segment| matches!(segment, Segment::Key(_)))
            .map_or(0, |index| index + 1);
        self.js.call(
            self.js.key(self.context("resolveInfos"), key),
            [
                self.context("rootValue"),
                self.context("variables"),
                self.linked_path(pos.relative, &pos.path[..field_len]),
            ],
        )
    }

    pub(super) fn bind_type(&mut self, table: &'static str, ty: &'a str, key: &str) {
        if self.bound_types.insert((table, ty)) {
            self.tables.bindings.push(Binding::Type {
                table,
                key: key.to_owned(),
                r#type: ty,
            });
        }
    }
}
