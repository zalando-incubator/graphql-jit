use super::{Access, CONTEXT, Compiler, Position};
use crate::{
    tables::Binding,
    wire::{DecodeResult, Operation},
};
use graphql_jit_js_ast::{Binary, Expr, Name, Stmt};

const NULLS_RESPONSE: &str = "nullsResponse";

impl<'a> Compiler<'a> {
    pub(super) fn operation(&mut self) -> DecodeResult<Expr> {
        let pos = Position {
            parent: self.plan.root,
            nodes: &[],
            field: 0,
            path: vec![],
            depth: 0,
            relative: false,
        };
        let mut body = Vec::new();
        let serial = self.plan.operation == Operation::Mutation;
        if serial {
            self.tables.bindings.push(Binding::NullsResponse {
                table: "literals",
                key: NULLS_RESPONSE,
            });
            body.push(self.assign(self.context("queue"), self.js.array(vec![])));
        }
        if !self.plan.conditions.is_empty() {
            let conditions = self.context("conditions");
            body.push(self.assign(conditions, self.js.array(vec![])));
            for (index, condition) in self.plan.conditions.iter().enumerate() {
                body.push(self.assign(
                    self.js.index(conditions, self.js.int(index)),
                    self.condition(condition),
                ));
            }
        }
        let at = Access {
            source: self.context("rootValue"),
            dest: self.context("data"),
        };
        let (object, frame) = self.fields(self.plan.root, &self.plan.fields, pos, at)?;
        body.extend(self.frame_slots(&frame));
        body.push(self.assign(at.dest, object));
        let mut body = self.jobs(body, frame.jobs, self.plan.operation)?;
        if serial {
            body.extend(self.finish_mutation());
        } else {
            let finalize = self.js.member(self.rt, "finalizeResult");
            body.push(self.js.return_stmt(self.js.call(finalize, [self.context])));
        }
        Ok(self
            .js
            .function_expr(Name::fixed("query"), vec![CONTEXT], body, true))
    }

    /// Synchronous jobs advance the queue directly. The runtime advances it
    /// when the last pending promise of a job settles.
    fn finish_mutation(&self) -> Vec<Stmt> {
        let js = &self.js;
        let queue = self.context("queue");
        let queue_length = js.member(queue, "length");
        let counter = self.context("jobCounter");
        let final_resolve = self.context("finalResolve");
        let done = js.binary(Binary::GreaterEqual, counter, queue_length);
        let null_check = js.member(self.context("literals"), NULLS_RESPONSE);
        let null_response = js.call(null_check, [self.context("nullErrors")]);
        let stop = js.binary(Binary::Or, done, null_response);
        let next = js.index(queue, js.post_increment(counter));
        let resolve = js.arrow_block(
            vec![CONTEXT],
            vec![
                js.if_stmt(
                    stop,
                    vec![
                        js.expr_stmt(js.call(final_resolve, [self.context])),
                        js.return_stmt(self.undef),
                    ],
                    vec![],
                ),
                js.expr_stmt(js.call(next, [self.context])),
            ],
        );
        let zero = js.int(0);
        let start = js.binary(Binary::Greater, queue_length, zero);
        let first = js.index(queue, zero);
        let waiting = js.binary(Binary::Greater, self.context("promiseCounter"), zero);
        let resolve_arg = Name::fixed("resolve");
        let executor = js.arrow_expr(
            vec![resolve_arg],
            js.assign(final_resolve, js.name(resolve_arg)),
        );
        let promise = js.construct(Name::fixed("Promise"), vec![executor]);
        vec![
            self.assign(final_resolve, js.arrow_block(vec![], vec![])),
            self.assign(self.context("resolve"), resolve),
            js.if_stmt(
                start,
                vec![
                    self.assign(counter, js.int(1)),
                    js.expr_stmt(js.call(first, [self.context])),
                ],
                vec![],
            ),
            js.if_stmt(waiting, vec![js.return_stmt(promise)], vec![]),
        ]
    }

    pub(super) fn advance_mutation(&self) -> Stmt {
        let idle = self.js.binary(
            Binary::StrictEqual,
            self.context("promiseCounter"),
            self.js.int(0),
        );
        let advance = self.js.call(self.context("resolve"), [self.context]);
        self.js
            .if_stmt(idle, vec![self.js.expr_stmt(advance)], vec![])
    }
}
