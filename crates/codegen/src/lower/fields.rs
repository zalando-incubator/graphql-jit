use super::{
    ARGS, Access, Compiler, DEST, Job, OK, Position, VALUE,
    traverse::{At, Target, Task, Walk},
};
use crate::{
    layout::Scope,
    tables::Binding,
    wire::{Args, Condition, DecodeResult, Field, Operation, ValueKind},
};
use graphql_jit_js_ast::{Binary, Expr, Name, Property, Stmt};
use std::{slice, vec};

pub(super) struct Fields<'a> {
    parent: &'a str,
    remaining: slice::Iter<'a, Field<'a>>,
    pos: Position<'a>,
    access: Access,
    pub(super) properties: Vec<Property<'a>>,
}

pub(super) struct Jobs<'a> {
    pub(super) remaining: vec::IntoIter<Job<'a>>,
    pub(super) statements: Vec<Stmt>,
    pub(super) operation: Operation,
    pub(super) returned: Option<Expr>,
}

pub(super) fn fields_task<'a>(
    parent: &'a str,
    fields: &'a [Field<'a>],
    pos: Position<'a>,
    access: Access,
) -> Fields<'a> {
    Fields {
        parent,
        remaining: fields.iter(),
        pos,
        access,
        properties: Vec::with_capacity(fields.len()),
    }
}

impl<'a> Compiler<'a> {
    pub(super) fn property(&self, field: &'a Field<'a>, expr: Expr) -> Property<'a> {
        let value = if matches!(field.condition, Condition::Always) {
            expr
        } else {
            self.js
                .conditional(self.condition(&field.condition), expr, self.undef)
        };
        // Response keys retain the object literal's prototype semantics.
        self.js.string_property(field.key, value)
    }

    pub(super) fn visit_fields(
        &mut self,
        walk: &mut Walk<'a>,
        mut state: Fields<'a>,
    ) -> DecodeResult<()> {
        for field in state.remaining.by_ref() {
            let value = if matches!(field.value.kind, ValueKind::Typename) {
                self.js.str(state.parent)
            } else if let Some(args) = &field.args {
                walk.scopes.last_mut().unwrap().jobs.push(Job {
                    field,
                    args,
                    pos: state.pos.field(state.parent, field),
                    at: state.access,
                });
                let set = self
                    .js
                    .assign(self.js.name(Name::numbered("j", field.id)), self.yes);
                self.js.sequence(set, self.null)
            } else {
                let pos = state.pos.field(state.parent, field);
                let site = self.site(&pos, &field.value, None)?;
                let source = Name::numbered("f", field.id);
                let at = At {
                    pos,
                    access: Access {
                        source: self.js.name(source),
                        dest: self.js.key(state.access.dest, field.key),
                    },
                    site,
                    info: None,
                    write: None,
                };
                if let ValueKind::Leaf { name, raw } = field.value.kind {
                    self.inline_leaf(
                        field.name,
                        name,
                        state.access.source,
                        at,
                        field.value.non_null,
                        raw,
                    )
                } else if let ValueKind::Object {
                    name,
                    is_type_of: false,
                    fields,
                } = &field.value.kind
                {
                    // The runtime read also checks null and Error. Each child
                    // handles its own completion, so this needs no type guard.
                    let value = self.rt(
                        "objectField",
                        vec![
                            self.context,
                            state.access.source,
                            self.js.str(field.name),
                            site,
                        ],
                        &at.pos,
                    );
                    let test = self.js.binary(
                        Binary::StrictEqual,
                        self.js.assign(self.js.name(source), value),
                        self.null,
                    );
                    walk.scopes.last_mut().unwrap().sources.push(source);
                    walk.pending.push(Task::ObjectFieldReady {
                        parent: state,
                        field,
                        test,
                    });
                    walk.pending
                        .push(Task::Fields(fields_task(name, fields, at.pos, at.access)));
                    return Ok(());
                } else {
                    let read = self.js.key(state.access.source, field.name);
                    let previous_jobs = walk.scopes.last().unwrap().jobs.len();
                    walk.pending.push(Task::FieldReady {
                        parent: state,
                        field,
                        read,
                        site,
                        scope: at.pos.scope(),
                        previous_jobs,
                    });
                    return self.visit_value(walk, &field.value, at);
                }
            };
            state.properties.push(self.property(field, value));
        }
        walk.expr = Some(self.js.object(state.properties));
        Ok(())
    }

    pub(super) fn inline_field(&self, read: Stmt, value: Expr, site: Expr, scope: Scope) -> Expr {
        let body = vec![read, self.js.return_stmt(value)];
        let guarded = self.catch_completion(body, site, scope, None);
        self.js.call(self.js.arrow_block(vec![], vec![guarded]), [])
    }

    pub(super) fn visit_jobs(
        &mut self,
        walk: &mut Walk<'a>,
        mut state: Jobs<'a>,
    ) -> DecodeResult<()> {
        if let Some(job) = state.remaining.next() {
            let field = job.field;
            let (invoke, site, pos) = self.job_call(job, state.operation)?;
            let dest = self.js.key(self.js.name(DEST), field.key);
            let access = Access {
                source: self.js.name(VALUE),
                dest,
            };
            walk.pending.push(Task::JobReady {
                parent: state,
                id: field.id,
                scope: pos.scope(),
                invoke,
            });
            walk.scope(
                &field.value,
                At {
                    pos,
                    access,
                    site,
                    info: None,
                    write: None,
                },
                Target::Assign(dest),
            );
        } else {
            if let Some(value) = state.returned {
                state.statements.push(self.js.return_stmt(value));
            }
            walk.statements = Some(state.statements);
        }
        Ok(())
    }

    pub(super) fn slots(&self, jobs: &[Job<'_>]) -> Vec<Stmt> {
        jobs.iter()
            .map(|job| self.js.let_stmt(Name::numbered("j", job.field.id), self.no))
            .collect()
    }

    fn job_call(
        &mut self,
        Job {
            field,
            args,
            pos,
            at,
        }: Job<'a>,
        operation: Operation,
    ) -> DecodeResult<(Vec<Stmt>, Expr, Position<'a>)> {
        let id = field.id;
        let resolver = format!("{}${}$Resolver", pos.parent, field.name);
        let serial = operation == Operation::Mutation;
        self.tables.bindings.push(Binding::Field {
            table: "resolvers",
            key: resolver.clone(),
            field: id,
        });
        let info = self.field_info(&pos);
        for index in 0..args.literals {
            self.tables.bindings.push(Binding::Literal {
                table: "literals",
                key: format!("l{id}_{index}"),
                field: id,
                index,
            });
        }
        let name = Name::numbered("r", id);
        let site = self.site(&pos, &field.value, None)?;
        let checked =
            !args.parsed.is_empty() || args.variables.iter().any(|v| v.non_null.is_some());
        let (mut job, args) = if args.values.is_empty() && args.variables.is_empty() && !checked {
            (Vec::new(), self.js.object(vec![]))
        } else {
            (self.args(args, field, &pos, checked)?, self.js.name(ARGS))
        };
        let resolver = self.js.key(self.context("resolvers"), resolver);
        let call = self
            .js
            .call(resolver, [at.source, args, self.context("context"), info]);
        let success = self.js.call(
            self.js.name(name),
            self.scoped_args(vec![self.context, at.dest, self.js.name(VALUE)], &pos),
        );
        let err = Name::fixed("e");
        let report = Name::fixed("report");
        let on_error = self.js.call(
            self.js.name(report),
            self.scoped_args(vec![self.context, self.js.name(err), site], &pos),
        );
        let failure = self.js.assign(self.js.key(at.dest, field.key), on_error);
        let invoke = self.js.expr_stmt(self.js.call(
            self.js.member(self.rt, "callResolver"),
            [
                self.context,
                self.js.arrow_expr(vec![], call),
                self.js.arrow_expr(vec![VALUE], success),
                self.js.arrow_expr(vec![err, report], failure),
            ],
        ));
        job.push(if checked {
            self.js.if_stmt(self.js.name(OK), vec![invoke], vec![])
        } else {
            invoke
        });
        if serial {
            job.push(self.advance_mutation());
        }

        Ok((job, site, pos))
    }

    fn arg_error(&self, pos: &Position<'_>, site: Expr) -> Vec<Stmt> {
        vec![
            self.js
                .expr_stmt(self.rt("siteError", vec![self.context, site], pos)),
            self.assign(self.js.name(OK), self.no),
        ]
    }

    fn args(
        &mut self,
        args: &'a Args<'a>,
        field: &Field<'a>,
        pos: &Position<'a>,
        checked: bool,
    ) -> DecodeResult<Vec<Stmt>> {
        let id = field.id;
        let mut body = Vec::new();
        if checked {
            body.push(self.js.let_stmt(OK, self.yes));
        }
        for (index, parsed) in args.parsed.iter().enumerate() {
            let message = format!(
                "Argument \"{}\" of type \"{}\" has invalid value {}.",
                parsed.arg, parsed.ty, parsed.printed
            );
            let site = self.site(pos, &field.value, Some((&parsed.at, message)))?;
            let name = Name::numbered("t", index);
            body.push(self.js.const_stmt(
                name,
                self.js.call(self.literal_binding(id, parsed.index), []),
            ));
            let missing = self
                .js
                .binary(Binary::StrictEqual, self.js.name(name), self.undef);
            let test = self.js.binary(Binary::And, missing, self.js.name(OK));
            body.push(self.js.if_stmt(test, self.arg_error(pos, site), vec![]));
        }
        body.push(
            self.js
                .const_stmt(ARGS, self.input_object(&args.values, id)),
        );
        let mut earlier_check = !args.parsed.is_empty();
        for variable in &args.variables {
            let variables = self.context("variables");
            let key = self.js.str(variable.name);
            let access = self.js.index(variables, key);
            let mut present = Vec::new();
            let mut absent = Vec::new();
            if let Some(required) = &variable.non_null {
                let site = self.site(
                    pos,
                    &field.value,
                    Some((&required.at, required.null_message.to_owned())),
                )?;
                let mut test = self.js.binary(Binary::Equal, access, self.null);
                if earlier_check {
                    test = self.js.binary(Binary::And, self.js.name(OK), test);
                }
                present.push(self.js.if_stmt(test, self.arg_error(pos, site), vec![]));
                if let Some(message) = required.missing_message {
                    let site =
                        self.site(pos, &field.value, Some((&required.at, message.to_owned())))?;
                    absent = self.arg_error(pos, site);
                    if earlier_check {
                        absent = vec![self.js.if_stmt(self.js.name(OK), absent, vec![])];
                    }
                }
                earlier_check = true;
            }
            let mut target = self.js.name(ARGS);
            for key in &variable.path {
                target = self.js.key(target, *key);
            }
            present.push(self.assign(target, access));
            let prototype = self.js.member(self.js.id("Object"), "prototype");
            let has_own = self.js.member(prototype, "hasOwnProperty");
            let test = self
                .js
                .call(self.js.member(has_own, "call"), [variables, key]);
            body.push(self.js.if_stmt(test, present, absent));
        }
        Ok(body)
    }
}
