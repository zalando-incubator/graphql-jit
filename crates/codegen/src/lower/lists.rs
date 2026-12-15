use super::{
    Access, CONTEXT, Compiler, DEST, Position, VALUE,
    traverse::{At, Target, Task, Walk},
};
use crate::{
    layout::{Scope, index_name},
    wire::{Condition, DecodeResult, Value, ValueKind},
};
use graphql_jit_js_ast::{Expr, Name, Stmt};

/// Match the JS layout's bound on the size of a directly called item handler.
fn small_item_handler(value: &Value<'_>) -> bool {
    match &value.kind {
        ValueKind::Leaf { .. } => true,
        ValueKind::Object {
            fields,
            is_type_of: false,
            ..
        } if fields.len() <= 4 => fields.iter().all(|field| {
            matches!(field.condition, Condition::Always)
                && matches!(
                    field.value.kind,
                    ValueKind::Leaf { .. } | ValueKind::Typename
                )
                && field.args.as_ref().is_none_or(|args| {
                    fields.len() <= 2
                        && args.values.is_empty()
                        && args.variables.is_empty()
                        && args.parsed.is_empty()
                        && args.literals == 0
                })
        }),
        _ => false,
    }
}

impl<'a> Compiler<'a> {
    pub(super) fn visit_list(
        &mut self,
        walk: &mut Walk<'a>,
        item: &'a Value<'a>,
        at: At<'a>,
    ) -> DecodeResult<()> {
        let id = self.next_list;
        self.next_list += 1;
        let pos = at.pos.item();
        let site = self.site(&pos, item, None)?;
        let dest = self
            .js
            .index(self.js.name(DEST), self.js.name(index_name(at.pos.depth)));
        let access = Access {
            source: self.js.name(VALUE),
            dest,
        };
        walk.pending.push(Task::ListReady {
            id,
            at,
            item_site: site,
            small: small_item_handler(item),
        });
        walk.scope(
            item,
            At {
                pos,
                access,
                site,
                info: None,
                write: None,
            },
            Target::Assign(dest),
        );
        Ok(())
    }

    pub(super) fn finish_list(
        &mut self,
        id: usize,
        at: At<'a>,
        item_site: Expr,
        small: bool,
        body: Vec<Stmt>,
    ) -> Expr {
        let name = Name::numbered("l", id);
        let At {
            pos, access, site, ..
        } = at;
        let scope = Scope {
            depth: pos.depth + 1,
            ..pos.scope()
        };
        let mut params = vec![CONTEXT, DEST, VALUE];
        params.extend(scope.parameters());
        let body = if small {
            // Preserve the direct call in the hot inline loop. The shared
            // runtime loop provides the boundary for larger item handlers.
            let index = self.js.name(index_name(pos.depth));
            let dest = self.js.index(self.js.name(DEST), index);
            vec![self.catch_completion(body, item_site, scope, Some(dest))]
        } else {
            body
        };
        self.hoisted.push(self.js.function_decl(name, params, body));
        if small {
            let loop_name = Name::numbered("loop", id);
            let loop_body = self.list_loop(loop_name, name, &pos, site, item_site);
            self.hoisted.push(loop_body);
            let args = self.scoped_args(vec![self.context, access.source], &pos);
            self.js.call(self.js.name(loop_name), args)
        } else {
            self.rt(
                "list",
                vec![
                    self.context,
                    access.source,
                    site,
                    item_site,
                    self.js.name(name),
                ],
                &pos,
            )
        }
    }

    fn list_loop(
        &self,
        name: Name,
        handler: Name,
        pos: &Position<'a>,
        site: Expr,
        item_site: Expr,
    ) -> Stmt {
        let js = &self.js;
        let list = Name::fixed("items");
        let index = index_name(pos.depth);
        let mut ready_args = vec![self.context, js.name(list), site];
        let current = js.name(VALUE);
        let result = js.name(DEST);
        let pending = js.call(js.member(self.rt, "isListItemPromise"), [current]);
        let mut promise_args = vec![
            self.context,
            current,
            result,
            js.name(index),
            item_site,
            js.name(handler),
        ];
        let outer: Vec<_> = pos.parameters().map(|name| Some(js.name(name))).collect();
        if !outer.is_empty() {
            let scope = js.array(outer);
            ready_args.push(scope);
            promise_args.push(scope);
        }
        let ready = js.call(js.member(self.rt, "listReady"), ready_args);
        let promise = js.call(js.member(self.rt, "listItemPromise"), promise_args);
        let mut sync_args = self.scoped_args(vec![self.context, result, current], pos);
        sync_args.push(js.name(index));
        let sync = js.call(js.name(handler), sync_args);
        let body = vec![
            js.if_stmt(js.not(ready), vec![js.return_stmt(self.null)], vec![]),
            js.const_stmt(DEST, js.array(vec![])),
            js.let_stmt(index, js.int(0)),
            js.for_of(
                VALUE,
                js.name(list),
                vec![
                    js.if_stmt(
                        pending,
                        vec![js.expr_stmt(promise)],
                        vec![js.expr_stmt(sync)],
                    ),
                    js.expr_stmt(js.post_increment(js.name(index))),
                ],
            ),
            js.return_stmt(result),
        ];
        let mut parameters = vec![CONTEXT, list];
        parameters.extend(pos.parameters());
        js.function_decl(name, parameters, body)
    }
}
