//! Compile nested completions and scopes in depth-first order. A suspended
//! parent lives on the work stack until the child yields its expression or
//! statements; the JavaScript runtime's evaluation order is unchanged. This
//! keeps deep operations off the WASM call stack (see `wasm-plan.test.ts`).
use super::{
    Access, CONCRETE, CONTEXT, Compiler, DEST, Job, Position, VALUE,
    abstract_types::Dispatch,
    fields::{Fields, Jobs, fields_task},
};
use crate::{
    layout::Scope,
    wire::{DecodeResult, Field, Operation, Value, ValueKind},
};
use graphql_jit_js_ast::{Expr, Name, Stmt};

pub(super) struct At<'a> {
    pub(super) pos: Position<'a>,
    pub(super) access: Access,
    pub(super) site: Expr,
    /// The dispatch caller's field info, when completing a concrete case.
    pub(super) info: Option<Expr>,
    /// Abstract cases write back to the dispatch caller's response slot.
    pub(super) write: Option<Expr>,
}

pub(super) struct Guard {
    pub(super) scope: Scope,
    pub(super) source: Expr,
    pub(super) site: Expr,
    pub(super) non_null: bool,
}

pub(super) enum Target {
    Assign(Expr),
    Concrete(Expr),
}

pub(super) enum Task<'a> {
    Fields(Fields<'a>),
    FieldReady {
        parent: Fields<'a>,
        field: &'a Field<'a>,
        read: Expr,
        site: Expr,
        scope: Scope,
        previous_jobs: usize,
    },
    ObjectFieldReady {
        parent: Fields<'a>,
        field: &'a Field<'a>,
        test: Expr,
    },
    Value(&'a Value<'a>, At<'a>),
    Guard(Guard),
    CheckedObject {
        guard: Guard,
        check: Expr,
        write: Expr,
    },
    ListReady {
        id: usize,
        at: At<'a>,
        item_site: Expr,
        small: bool,
    },
    Dispatch(Dispatch<'a>),
    CaseReady(Dispatch<'a>, &'a str),
    ScopeReady(Target),
    Jobs(Jobs<'a>),
    JobReady {
        parent: Jobs<'a>,
        id: usize,
        scope: Scope,
        invoke: Vec<Stmt>,
    },
}

pub(super) struct Walk<'a> {
    pub(super) pending: Vec<Task<'a>>,
    pub(super) scopes: Vec<Frame<'a>>,
    pub(super) expr: Option<Expr>,
    pub(super) statements: Option<Vec<Stmt>>,
}

#[derive(Default)]
pub(super) struct Frame<'a> {
    pub(super) jobs: Vec<Job<'a>>,
    pub(super) sources: Vec<Name>,
}

impl<'a> Walk<'a> {
    fn new() -> Self {
        Self {
            pending: Vec::new(),
            scopes: Vec::new(),
            expr: None,
            statements: None,
        }
    }

    pub(super) fn scope(&mut self, value: &'a Value<'a>, at: At<'a>, target: Target) {
        self.scopes.push(Frame::default());
        self.pending.push(Task::ScopeReady(target));
        self.pending.push(Task::Value(value, at));
    }
}

impl<'a> Compiler<'a> {
    pub(super) fn fields(
        &mut self,
        parent: &'a str,
        fields: &'a [Field<'a>],
        pos: Position<'a>,
        access: Access,
    ) -> DecodeResult<(Expr, Frame<'a>)> {
        let mut walk = Walk::new();
        walk.scopes.push(Frame::default());
        walk.pending
            .push(Task::Fields(fields_task(parent, fields, pos, access)));
        self.walk(&mut walk)?;
        Ok((walk.expr.unwrap(), walk.scopes.pop().unwrap()))
    }

    pub(super) fn jobs(
        &mut self,
        statements: Vec<Stmt>,
        jobs: Vec<Job<'a>>,
        operation: Operation,
    ) -> DecodeResult<Vec<Stmt>> {
        let mut walk = Walk::new();
        walk.pending.push(Task::Jobs(Jobs {
            statements,
            remaining: jobs.into_iter(),
            operation,
            returned: None,
        }));
        self.walk(&mut walk)?;
        Ok(walk.statements.unwrap())
    }

    pub(super) fn object_body(
        &mut self,
        value: &'a Value<'a>,
        pos: Position<'a>,
        source: Expr,
        info: Option<Expr>,
        write: Option<Expr>,
    ) -> DecodeResult<Vec<Stmt>> {
        let mut walk = Walk::new();
        self.visit_case(&mut walk, value, pos, source, info, write)?;
        self.walk(&mut walk)?;
        Ok(walk.statements.unwrap())
    }

    fn walk(&mut self, walk: &mut Walk<'a>) -> DecodeResult<()> {
        while let Some(task) = walk.pending.pop() {
            match task {
                Task::Fields(fields) => self.visit_fields(walk, fields)?,
                Task::FieldReady {
                    mut parent,
                    field,
                    read,
                    site,
                    scope,
                    previous_jobs,
                } => {
                    let expr = walk.expr.take().unwrap();
                    let source = Name::numbered("f", field.id);
                    let frame = walk.scopes.last_mut().unwrap();
                    let read = if frame.jobs.len() > previous_jobs {
                        // Resolver jobs run after the object literal is built.
                        frame.sources.push(source);
                        self.assign(self.js.name(source), read)
                    } else {
                        self.js.const_stmt(source, read)
                    };
                    let guarded = self.inline_field(read, expr, site, scope);
                    parent.properties.push(self.property(field, guarded));
                    self.visit_fields(walk, parent)?;
                }
                Task::ObjectFieldReady {
                    mut parent,
                    field,
                    test,
                } => {
                    let expr = walk.expr.take().unwrap();
                    let value = self.js.conditional(test, self.null, expr);
                    parent.properties.push(self.property(field, value));
                    self.visit_fields(walk, parent)?;
                }
                Task::Value(value, at) => self.visit_value(walk, value, at)?,
                Task::Guard(guard) => {
                    let result = walk.expr.take().unwrap();
                    walk.expr = Some(self.guard(guard, result));
                }
                Task::CheckedObject {
                    guard,
                    check,
                    write,
                } => {
                    let body = walk.statements.take().unwrap();
                    let passed = Name::fixed("passed");
                    let error = self.rt_in_scope(
                        "typeOfError",
                        vec![self.context, guard.source, guard.site],
                        guard.scope,
                    );
                    let mut completion = vec![self.js.if_stmt(
                        self.js.not(self.js.name(passed)),
                        vec![self.js.return_stmt(error)],
                        vec![],
                    )];
                    completion.extend(body);
                    let completed = self.complete_type(
                        check,
                        self.js.arrow_block(vec![passed], completion),
                        write,
                        guard.site,
                        guard.scope,
                    );
                    walk.expr = Some(self.guard(guard, completed));
                }
                Task::ListReady {
                    id,
                    at,
                    item_site,
                    small,
                } => {
                    let body = walk.statements.take().unwrap();
                    walk.expr = Some(self.finish_list(id, at, item_site, small, body));
                }
                Task::Dispatch(dispatch) => self.visit_dispatch(walk, dispatch)?,
                Task::CaseReady(mut dispatch, name) => {
                    let body = walk.statements.take().unwrap();
                    dispatch
                        .cases
                        .push(self.js.case(Some(self.js.str(name)), body));
                    self.visit_dispatch(walk, dispatch)?;
                }
                Task::ScopeReady(target) => {
                    let scope = walk.scopes.pop().unwrap();
                    let value = walk.expr.take().unwrap();
                    let mut statements = self.frame_slots(&scope);
                    let returned = match target {
                        Target::Assign(dest) => {
                            statements.push(self.assign(dest, value));
                            None
                        }
                        Target::Concrete(dest) => {
                            statements.push(self.js.const_stmt(CONCRETE, value));
                            Some(dest)
                        }
                    };
                    self.visit_jobs(
                        walk,
                        Jobs {
                            statements,
                            remaining: scope.jobs.into_iter(),
                            operation: Operation::Query,
                            returned,
                        },
                    )?;
                }
                Task::Jobs(jobs) => self.visit_jobs(walk, jobs)?,
                Task::JobReady {
                    mut parent,
                    id,
                    scope,
                    mut invoke,
                } => {
                    let body = walk.statements.take().unwrap();
                    let mut params = vec![CONTEXT, DEST, VALUE];
                    params.extend(scope.parameters());
                    self.hoisted
                        .push(self.js.function_decl(Name::numbered("r", id), params, body));
                    if parent.operation == Operation::Mutation {
                        let name = Name::numbered("m", id);
                        self.hoisted
                            .push(self.js.function_decl(name, vec![CONTEXT], invoke));
                        let push = self.js.member(self.context("queue"), "push");
                        invoke = vec![self.js.expr_stmt(self.js.call(push, [self.js.name(name)]))];
                    }
                    let slot = self.js.name(Name::numbered("j", id));
                    parent
                        .statements
                        .push(self.js.if_stmt(slot, invoke, vec![]));
                    self.visit_jobs(walk, parent)?;
                }
            }
        }
        Ok(())
    }

    pub(super) fn frame_slots(&self, frame: &Frame<'a>) -> Vec<Stmt> {
        let mut slots = self.slots(&frame.jobs);
        slots.extend(
            frame
                .sources
                .iter()
                .map(|&name| self.js.let_stmt(name, self.undef)),
        );
        slots
    }

    pub(super) fn visit_value(
        &mut self,
        walk: &mut Walk<'a>,
        value: &'a Value<'a>,
        at: At<'a>,
    ) -> DecodeResult<()> {
        match &value.kind {
            ValueKind::Typename => return Err("unexpected typename completion"),
            ValueKind::Leaf { name, raw } => {
                walk.expr = Some(self.leaf(&at, value.non_null, name, *raw))
            }
            ValueKind::Object {
                name,
                is_type_of,
                fields,
            } => {
                let guard = Guard {
                    scope: at.pos.scope(),
                    source: at.access.source,
                    site: at.site,
                    non_null: value.non_null,
                };
                if *is_type_of {
                    let info = at.info.unwrap_or_else(|| self.field_info(&at.pos));
                    let check = self.type_check(name, at.access.source, info);
                    let write = at
                        .write
                        .unwrap_or_else(|| self.write_result(at.access.dest));
                    let dest = self.js.name(CONCRETE);
                    // Child jobs must start only after the check succeeds, and
                    // write into the object produced by this continuation.
                    walk.scopes.push(Frame::default());
                    walk.pending.push(Task::CheckedObject {
                        guard,
                        check,
                        write,
                    });
                    walk.pending.push(Task::ScopeReady(Target::Concrete(dest)));
                    walk.pending.push(Task::Fields(fields_task(
                        name,
                        fields,
                        at.pos,
                        Access { dest, ..at.access },
                    )));
                } else {
                    walk.pending.push(Task::Guard(guard));
                    walk.pending
                        .push(Task::Fields(fields_task(name, fields, at.pos, at.access)));
                }
            }
            ValueKind::List(item) => self.visit_list(walk, item, at)?,
            ValueKind::Abstract { name, sync, cases } => {
                let dispatch = self.dispatch(name, *sync, cases, at);
                let at = &dispatch.at;
                walk.pending.push(Task::Guard(Guard {
                    scope: at.pos.scope(),
                    source: at.access.source,
                    site: at.site,
                    non_null: value.non_null,
                }));
                walk.pending.push(Task::Dispatch(dispatch));
            }
        }
        Ok(())
    }
}
