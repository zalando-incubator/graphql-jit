use crate::wire::{Coercer, CoercionInput, InputLeaf};
use graphql_jit_js_ast::{Ast, Expr, Name, Stmt};

mod compound;
mod input;

const ERRORS: Name = Name::fixed("errors");
const VALUE: Name = Name::fixed("value");
const PATH: Name = Name::fixed("path");
const LOC: Name = Name::fixed("loc");

struct Site {
    value: Expr,
    target: Expr,
    path: Expr,
    has_value: Expr,
    // A singleton variable list must check the input's own key lazily.
    variable_input: Option<Expr>,
    loc: Expr,
    // The enclosing value supplies the prefix of nested nullability errors.
    parent: Option<Expr>,
}

#[derive(Clone, Copy)]
enum Present<'a> {
    Leaf(InputLeaf<'a>),
    List(usize),
}

struct Lowerer<'a> {
    js: Ast<'a>,
    lists: Vec<Stmt>,
    next_list: usize,
}

pub(crate) fn print<'a>(plan: &'a Coercer<'a>, js: Ast<'a>) -> String {
    Lowerer {
        js,
        lists: Vec::new(),
        next_list: 0,
    }
    .print(plan)
}

impl<'a> Lowerer<'a> {
    fn print(mut self, plan: &'a Coercer<'a>) -> String {
        let js = &self.js;
        let object_proto = js.member(js.id("Object"), "prototype");
        let mut init = vec![js.const_stmt(
            Name::fixed("hasOwn"),
            js.member(object_proto, "hasOwnProperty"),
        )];
        let errors = js.name(ERRORS);
        let mut body = vec![
            js.const_stmt(ERRORS, js.array(vec![])),
            js.const_stmt(Name::fixed("coerced"), js.object(vec![])),
        ];
        for (id, variable) in plan.variables.iter().enumerate() {
            self.variable(id, variable, &mut init, &mut body);
        }
        for (id, object) in plan.objects.iter().enumerate() {
            self.object(id, object, &mut init);
        }
        init.append(&mut self.lists);
        let js = &self.js;
        body.push(js.if_stmt(
            js.member(errors, "length"),
            vec![js.return_stmt(js.object(vec![
                js.shorthand_property("errors"),
                js.named_property("coerced", js.undefined()),
            ]))],
            vec![],
        ));
        body.push(js.return_stmt(js.object(vec![
            js.named_property("errors", js.undefined()),
            js.shorthand_property("coerced"),
        ])));
        let guarded = js.try_catch(
            body,
            Name::fixed("error"),
            vec![js.return_stmt(self.runtime("caught", vec![js.id("error")]))],
        );
        init.push(js.return_stmt(js.function_expr(
            Name::fixed("getVariables"),
            vec![Name::fixed("input")],
            vec![guarded],
            false,
        )));
        let factory = js.call(js.arrow_block(vec![], init), []);
        let program = vec![js.return_stmt(factory)];
        self.js.print(program)
    }

    fn lower_input(&mut self, plan: &'a CoercionInput<'a>, site: Site) -> Stmt {
        let mut present = Present::Leaf(plan.leaf);
        for layer in plan.layers.iter().skip(1).rev() {
            let id = self.next_list;
            self.next_list += 1;
            let parser = self.list(id, layer, present);
            self.lists.push(parser);
            present = Present::List(id);
        }
        self.layer(&plan.layers[0], plan.default.as_ref(), present, site)
    }

    fn runtime(&self, method: &'static str, args: Vec<Expr>) -> Expr {
        self.js.call(self.js.member(self.js.id("rt"), method), args)
    }

    fn has_own(&self, value: Expr, key: Expr) -> Expr {
        self.js
            .call(self.js.member(self.js.id("hasOwn"), "call"), [value, key])
    }

    fn path(&self, prev: Expr, key: Expr) -> Expr {
        self.js.object(vec![
            self.js.named_property("prev", prev),
            self.js.named_property("key", key),
        ])
    }

    fn is_array(&self, value: Expr) -> Expr {
        self.js
            .call(self.js.member(self.js.id("Array"), "isArray"), [value])
    }

    fn report(
        &self,
        method: &'static str,
        loc: Expr,
        path: Expr,
        details: impl IntoIterator<Item = Expr>,
    ) -> Stmt {
        let mut args = vec![self.js.name(ERRORS), loc, path];
        args.extend(details);
        self.js.expr_stmt(self.runtime(method, args))
    }

    fn set(&self, target: Expr, value: Expr) -> Stmt {
        self.js.expr_stmt(self.js.assign(target, value))
    }

    fn binding(&self, index: usize) -> Expr {
        self.js.index(self.js.id("deps"), self.js.int(index))
    }
}
