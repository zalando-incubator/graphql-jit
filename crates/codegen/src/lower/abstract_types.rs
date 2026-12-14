use super::{
    Access, CONCRETE, CONTEXT, Compiler, FIELD_INFO, Position, VALUE,
    traverse::{At, Target, Task, Walk},
};
use crate::{
    layout::PATH,
    wire::{Case as WireCase, DecodeResult, Value, ValueKind},
};
use graphql_jit_js_ast::{Case, Expr, Name};
use std::slice;

const NODE_TYPE: Name = Name::fixed("nodeType");
const CALL_VALUE: Name = Name::fixed("callValue");
const CALL_PATH: Name = Name::fixed("callPath");
const WRITE: Name = Name::fixed("write");

pub(super) struct Dispatch<'a> {
    pub(super) at: At<'a>,
    pub(super) remaining: slice::Iter<'a, WireCase<'a>>,
    pub(super) params: Vec<Name>,
    pub(super) args: Vec<Expr>,
    pub(super) cases: Vec<Case>,
    resolve_type: Expr,
    sync: bool,
}

impl<'a> Compiler<'a> {
    pub(super) fn visit_dispatch(
        &mut self,
        walk: &mut Walk<'a>,
        mut dispatch: Dispatch<'a>,
    ) -> DecodeResult<()> {
        for case in dispatch.remaining.by_ref() {
            match case {
                WireCase::Call { name, id } => dispatch.cases.push(self.call_case(name, *id)?),
                WireCase::Inline(value) => {
                    let ValueKind::Object { name, .. } = value.kind else {
                        return Err("invalid inline case");
                    };
                    let pos = dispatch.at.pos.clone();
                    let source = self.js.name(CALL_VALUE);
                    walk.pending.push(Task::CaseReady(dispatch, name));
                    return self.visit_case(
                        walk,
                        value,
                        pos,
                        source,
                        Some(self.js.name(FIELD_INFO)),
                        Some(self.js.name(WRITE)),
                    );
                }
            }
        }
        walk.expr = Some(self.finish_dispatch(dispatch));
        Ok(())
    }

    pub(super) fn visit_case(
        &mut self,
        walk: &mut Walk<'a>,
        value: &'a Value<'a>,
        pos: Position<'a>,
        source: Expr,
        info: Option<Expr>,
        write: Option<Expr>,
    ) -> DecodeResult<()> {
        let site = self.site(&pos, value, None)?;
        let dest = self.js.name(CONCRETE);
        walk.scope(
            value,
            At {
                pos,
                access: Access { source, dest },
                site,
                info,
                write,
            },
            Target::Concrete(dest),
        );
        Ok(())
    }

    pub(super) fn dispatch(
        &mut self,
        name: &'a str,
        sync: bool,
        cases: &'a [WireCase<'a>],
        at: At<'a>,
    ) -> Dispatch<'a> {
        let key = format!("{name}TypeResolver");
        self.bind_type("typeResolvers", name, &key);
        let resolve_type = self.js.key(self.context("typeResolvers"), key);
        let resolve_type = self.js.call(
            resolve_type,
            [
                self.js.name(CALL_VALUE),
                self.context("context"),
                self.js.name(FIELD_INFO),
            ],
        );
        let mut args = vec![at.access.source, self.field_info(&at.pos)];
        let mut params = vec![CALL_VALUE, FIELD_INFO];
        if cases
            .iter()
            .any(|case| matches!(case, WireCase::Call { .. }))
        {
            params.push(CALL_PATH);
            args.push(self.runtime_path(&at.pos));
        }
        Dispatch {
            at,
            remaining: cases.iter(),
            params,
            args,
            cases: Vec::with_capacity(cases.len() + 2),
            resolve_type,
            sync: sync
                && !cases.iter().any(|case| match case {
                    WireCase::Call { id, .. } => self
                        .plan
                        .procedures
                        .get(*id)
                        .is_some_and(|p| checks_type(&p.value)),
                    WireCase::Inline(value) => checks_type(value),
                }),
        }
    }

    fn call_case(&mut self, name: &'a str, id: usize) -> DecodeResult<Case> {
        let used = self.used_procs.get_mut(id).ok_or("unknown procedure")?;
        if !std::mem::replace(used, true) {
            self.pending_procs.push(id);
        }
        let target = self.js.name(Name::numbered("p", id));
        let mut args = vec![
            self.context,
            self.js.name(CALL_VALUE),
            self.js.name(CALL_PATH),
        ];
        if self.procedure_checks_type(id) {
            args.push(self.js.name(FIELD_INFO));
            args.push(self.js.name(WRITE));
        }
        let invoke = self.js.call(target, args);
        Ok(self
            .js
            .case(Some(self.js.str(name)), vec![self.js.return_stmt(invoke)]))
    }

    fn finish_dispatch(&self, dispatch: Dispatch<'a>) -> Expr {
        let Dispatch {
            at,
            params,
            args,
            mut cases,
            resolve_type,
            sync,
            ..
        } = dispatch;
        let node_type = self.js.name(NODE_TYPE);
        cases.push(
            self.js
                .case(Some(self.null), vec![self.js.return_stmt(self.null)]),
        );
        let type_error = self.rt("typeError", vec![self.context, node_type, at.site], &at.pos);
        cases.push(self.js.case(None, vec![self.js.return_stmt(type_error)]));
        let concrete = self.rt("typeName", vec![self.context, node_type, at.site], &at.pos);
        let switch = self.js.switch_stmt(concrete, cases);
        let body = if sync {
            vec![self.js.const_stmt(NODE_TYPE, resolve_type), switch]
        } else {
            vec![
                self.js.const_stmt(WRITE, self.write_result(at.access.dest)),
                self.js.return_stmt(self.complete_type(
                    resolve_type,
                    self.js.arrow_block(vec![NODE_TYPE], vec![switch]),
                    self.js.name(WRITE),
                    at.site,
                    at.pos.scope(),
                )),
            ]
        };
        self.js.call(self.js.arrow_block(params, body), args)
    }

    fn procedure_checks_type(&self, id: usize) -> bool {
        checks_type(&self.plan.procedures[id].value)
    }

    pub(super) fn procedure(&mut self, id: usize) -> DecodeResult<()> {
        let proc = &self.plan.procedures[id];
        let pos = Position {
            parent: proc.parent,
            nodes: &proc.nodes,
            field: 0,
            path: vec![],
            depth: 0,
            relative: true,
        };
        let mut params = vec![CONTEXT, VALUE, PATH];
        let checked = self.procedure_checks_type(id);
        let info = checked.then(|| {
            params.push(FIELD_INFO);
            params.push(WRITE);
            self.js.name(FIELD_INFO)
        });
        let body = self.object_body(
            &proc.value,
            pos,
            self.js.name(VALUE),
            info,
            checked.then(|| self.js.name(WRITE)),
        )?;
        self.hoisted
            .push(self.js.function_decl(Name::numbered("p", id), params, body));
        Ok(())
    }
}

fn checks_type(value: &Value<'_>) -> bool {
    matches!(
        value.kind,
        ValueKind::Object {
            is_type_of: true,
            ..
        }
    )
}
