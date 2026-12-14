use super::Compiler;
use crate::wire::{BoolValue, Condition, Input};
use graphql_jit_js_ast::{Ast, Binary, Expr, Name, Property};

enum ConditionTask<'a> {
    Visit(&'a Condition<'a>),
    Fold(Binary, usize),
}

type InputEntry<'a> = (&'a str, Input<'a>);

enum InputTask<'a> {
    Visit(&'a Input<'a>),
    List(&'a [Input<'a>]),
    Object(&'a [InputEntry<'a>], bool),
}

impl<'a> Compiler<'a> {
    pub(super) fn condition(&self, condition: &'a Condition<'a>) -> Expr {
        if let Some(atom) = self.condition_atom(condition) {
            return atom;
        }
        let mut work = vec![ConditionTask::Visit(condition)];
        let mut values = Vec::new();
        while let Some(task) = work.pop() {
            match task {
                ConditionTask::Fold(op, count) => {
                    let start = values.len() - count;
                    let expr = values
                        .drain(start..)
                        .reduce(|left, right| self.js.binary(op, left, right))
                        .unwrap();
                    values.push(expr);
                }
                ConditionTask::Visit(value) => {
                    if let Some(atom) = self.condition_atom(value) {
                        values.push(atom);
                        continue;
                    }
                    let (op, parts) = match value {
                        Condition::All(parts) => (Binary::And, parts),
                        Condition::Any(parts) => (Binary::Or, parts),
                        _ => unreachable!(),
                    };
                    if parts.is_empty() {
                        values.push(if op == Binary::And { self.yes } else { self.no });
                    } else {
                        work.push(ConditionTask::Fold(op, parts.len()));
                        work.extend(parts.iter().rev().map(ConditionTask::Visit));
                    }
                }
            }
        }
        values.pop().unwrap()
    }

    fn condition_atom(&self, condition: &Condition<'a>) -> Option<Expr> {
        Some(match condition {
            Condition::Always => self.yes,
            Condition::Shared(id) => self.js.index(self.context("conditions"), self.js.int(*id)),
            Condition::Directive { skip, include } => {
                let test = |value: &BoolValue<'a>, expected: bool| match value {
                    BoolValue::Absent => None,
                    BoolValue::Literal(value) => Some(if *value == expected {
                        self.yes
                    } else {
                        self.no
                    }),
                    BoolValue::Variable(name) => Some(self.js.binary(
                        Binary::StrictEqual,
                        self.js.key(self.context("variables"), *name),
                        if expected { self.yes } else { self.no },
                    )),
                };
                match (test(skip, false), test(include, true)) {
                    (Some(skip), Some(include)) => self.js.binary(Binary::And, skip, include),
                    (skip, include) => skip.or(include).unwrap_or(self.yes),
                }
            }
            Condition::All(_) | Condition::Any(_) => return None,
        })
    }

    pub(super) fn input_object(&self, entries: &'a [InputEntry<'a>], field: usize) -> Expr {
        let properties = entries
            .iter()
            .map(|(key, value)| {
                let value = input(&self.js, value, |index, parsed| {
                    if parsed {
                        self.js.name(Name::numbered("t", index))
                    } else {
                        self.literal_binding(field, index)
                    }
                });
                input_property(&self.js, key, value)
            })
            .collect();
        self.js.object(properties)
    }
}

fn input_property<'a>(js: &Ast<'a>, key: &'a str, value: Expr) -> Property<'a> {
    if key == "__proto__" {
        js.computed_property(js.str(key), value)
    } else {
        js.string_property(key, value)
    }
}

pub(super) fn input<'a>(
    js: &Ast<'a>,
    value: &'a Input<'a>,
    bind: impl Fn(usize, bool) -> Expr,
) -> Expr {
    if let Some(atom) = input_atom(js, value, &bind) {
        return atom;
    }
    let mut work = vec![InputTask::Visit(value)];
    let mut values = Vec::new();
    while let Some(task) = work.pop() {
        match task {
            InputTask::List(items) => {
                let start = values.len() - items.len();
                let items = items
                    .iter()
                    .zip(values.drain(start..))
                    .map(|(item, expr)| (!matches!(item, Input::Hole)).then_some(expr))
                    .collect();
                values.push(js.array(items));
            }
            InputTask::Object(entries, null_proto) => {
                let start = values.len() - entries.len();
                let mut properties = Vec::with_capacity(entries.len() + usize::from(null_proto));
                if null_proto {
                    properties.push(js.named_property("__proto__", js.null()));
                }
                properties.extend(
                    entries
                        .iter()
                        .zip(values.drain(start..))
                        .map(|((key, _), expr)| input_property(js, key, expr)),
                );
                values.push(js.object(properties));
            }
            InputTask::Visit(value) => match value {
                Input::List(items) => {
                    work.push(InputTask::List(items));
                    work.extend(items.iter().rev().map(InputTask::Visit));
                }
                Input::Object {
                    null_proto,
                    entries,
                } => {
                    work.push(InputTask::Object(entries, *null_proto));
                    work.extend(
                        entries
                            .iter()
                            .rev()
                            .map(|(_, value)| InputTask::Visit(value)),
                    );
                }
                _ => values.push(input_atom(js, value, &bind).unwrap()),
            },
        }
    }
    values.pop().unwrap()
}

fn input_atom<'a>(
    js: &Ast<'a>,
    value: &Input<'a>,
    bind: &impl Fn(usize, bool) -> Expr,
) -> Option<Expr> {
    Some(match value {
        Input::Hole | Input::Undefined => js.undefined(),
        Input::Null => js.null(),
        Input::Bool(value) => js.boolean(*value),
        Input::Number(value) => js.number(*value),
        Input::Date(value) => js.construct(Name::fixed("Date"), vec![js.number(*value)]),
        Input::String(text) => js.str(*text),
        Input::Bound {
            index,
            parsed,
            call,
        } => {
            let binding = bind(*index, *parsed);
            if *call { js.call(binding, []) } else { binding }
        }
        Input::List(_) | Input::Object { .. } => return None,
    })
}
