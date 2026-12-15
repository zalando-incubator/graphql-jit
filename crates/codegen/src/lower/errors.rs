use super::{
    Access, CONTEXT, Compiler, Position, VALUE,
    traverse::{At, Guard},
};
use crate::{
    layout::Scope,
    tables::Site,
    wire::{DecodeResult, Location, Value, ValueKind},
};
use graphql_jit_js_ast::{Binary, Expr, Name, Stmt};

#[derive(Eq, Hash, PartialEq)]
pub(super) struct LeafReader<'a> {
    field: &'a str,
    scalar: &'a str,
    scope: Scope,
    non_null: bool,
    raw: bool,
}

impl<'a> Compiler<'a> {
    pub(super) fn catch_completion(
        &self,
        body: Vec<Stmt>,
        site: Expr,
        scope: Scope,
        dest: Option<Expr>,
    ) -> Stmt {
        let err = Name::fixed("e");
        let failed = self.rt_in_scope(
            "completionError",
            vec![self.context, self.js.name(err), site],
            scope,
        );
        let catch = match dest {
            Some(dest) => self.assign(dest, failed),
            None => self.js.return_stmt(failed),
        };
        self.js.try_catch(body, err, vec![catch])
    }

    pub(super) fn inline_leaf(
        &mut self,
        field: &'a str,
        scalar: &'a str,
        parent: Expr,
        at: At<'a>,
        non_null: bool,
        raw: bool,
    ) -> Expr {
        let scope = at.pos.scope();
        let key = LeafReader {
            field,
            scalar,
            scope,
            non_null,
            raw,
        };
        let args = self.scoped_args(vec![self.context, parent, at.site], &at.pos);
        let name = if let Some(&name) = self.leaf_readers.get(&key) {
            name
        } else {
            // Keep property reads static so the shared reader can be optimized
            // for this schema field. The caller supplies its own error site.
            let name = Name::numbered("read", self.leaf_readers.len());
            let parent = Name::fixed("parent");
            let site = Name::fixed("site");
            let mut params = vec![CONTEXT, parent, site];
            params.extend(scope.parameters());
            let read = self.js.key(self.js.name(parent), field);
            let at = At {
                site: self.js.name(site),
                access: Access {
                    source: self.js.name(VALUE),
                    ..at.access
                },
                ..at
            };
            let completed = self.leaf(&at, non_null, scalar, raw);
            let body = vec![
                self.js.const_stmt(VALUE, read),
                self.js.return_stmt(completed),
            ];
            let guarded = self.catch_completion(body, at.site, scope, None);
            self.hoisted
                .push(self.js.function_decl(name, params, vec![guarded]));
            self.leaf_readers.insert(key, name);
            name
        };
        self.js.call(self.js.name(name), args)
    }

    pub(super) fn site(
        &mut self,
        pos: &Position<'a>,
        value: &Value<'a>,
        error: Option<(&[Location], String)>,
    ) -> DecodeResult<Expr> {
        let mut locations = Vec::new();
        let mut name = String::with_capacity(pos.parent.len() + 16);
        if pos.nodes.is_empty() {
            return Err("missing field nodes");
        }
        name.push_str(pos.parent);
        name.push('.');
        if pos.nodes.len() > 1 {
            name.push('(');
        }
        for (index, &id) in pos.nodes.iter().enumerate() {
            let node = self.plan.nodes.get(id).ok_or("unknown field node")?;
            if index > 0 {
                name.push(',');
            }
            name.push_str(node.name);
            if let Some(location) = node.location {
                locations.push(location);
            }
        }
        if pos.nodes.len() > 1 {
            name.push(')');
        }
        let message = error.map(|(at, message)| {
            locations = at.to_vec();
            message
        });
        let ty = match value.kind {
            ValueKind::Abstract { name, .. }
            | ValueKind::Object {
                name,
                is_type_of: true,
                ..
            } => Some(name),
            _ => None,
        };
        let id = self.tables.sites.len();
        self.tables.sites.push(Site {
            dest: if value.non_null {
                "nullErrors"
            } else {
                "errors"
            },
            locations,
            path: pos.path.clone(),
            base: pos.relative,
            field: name,
            ty,
            message,
        });
        Ok(self.js.int(id))
    }

    pub(super) fn leaf(&mut self, at: &At<'a>, non_null: bool, name: &'a str, raw: bool) -> Expr {
        if raw {
            return self.guard(
                Guard {
                    scope: at.pos.scope(),
                    source: at.access.source,
                    site: at.site,
                    non_null,
                },
                at.access.source,
            );
        }
        let serializer = if let Some(serializer) = self.serializers.get(name) {
            *serializer
        } else {
            let key = format!("{name}Serializer");
            self.bind_type("serializers", name, &key);
            let serializer = self.js.key(self.context("serializers"), key);
            self.serializers.insert(name, serializer);
            serializer
        };
        let helper = if non_null { "nonNullLeaf" } else { "leaf" };
        self.rt(
            helper,
            vec![self.context, at.access.source, at.site, serializer],
            &at.pos,
        )
    }

    pub(super) fn guard(&self, guard: Guard, completed: Expr) -> Expr {
        let Guard {
            scope,
            source,
            site,
            non_null,
        } = guard;
        let failed = self
            .js
            .binary(Binary::InstanceOf, source, self.js.id("Error"));
        let field_error = self.rt_in_scope("fieldError", vec![self.context, source, site], scope);
        let non_null_value = self.js.conditional(failed, field_error, completed);
        let is_null = self.js.binary(Binary::Equal, source, self.null);
        let null_result = if non_null {
            self.rt_in_scope("nullError", vec![self.context, site], scope)
        } else {
            self.null
        };
        self.js.conditional(is_null, null_result, non_null_value)
    }

    pub(super) fn type_check(&mut self, name: &'a str, source: Expr, info: Expr) -> Expr {
        let key = format!("{name}IsTypeOf");
        self.bind_type("isTypeOfs", name, &key);
        let hook = self.js.key(self.context("isTypeOfs"), key);
        self.js.call(hook, [source, self.context("context"), info])
    }

    pub(super) fn write_result(&self, dest: Expr) -> Expr {
        let result = Name::fixed("result");
        self.js
            .arrow_expr(vec![result], self.js.assign(dest, self.js.name(result)))
    }

    pub(super) fn complete_type(
        &self,
        result: Expr,
        complete: Expr,
        write: Expr,
        site: Expr,
        scope: Scope,
    ) -> Expr {
        self.rt_in_scope(
            "completeType",
            vec![self.context, result, complete, write, site],
            scope,
        )
    }
}
