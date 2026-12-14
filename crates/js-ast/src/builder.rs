use super::{
    ast::{ArrowBody, Ast, Case, Expr, Expression, Function, Property, Stmt},
    printer,
};
use crate::{Binary, Name};
use std::borrow::Cow;

// Only the typed JavaScript syntax needed by lowering is exposed here.
impl<'a> Ast<'a> {
    pub fn name(&self, name: Name) -> Expr {
        self.expr(Expression::Name(name))
    }

    pub fn id(&self, name: &'static str) -> Expr {
        self.name(Name::fixed(name))
    }

    pub fn str(&self, value: impl Into<Cow<'a, str>>) -> Expr {
        self.expr(Expression::String(value.into()))
    }

    pub fn int(&self, value: usize) -> Expr {
        self.expr(Expression::Integer(value))
    }

    pub fn number(&self, value: f64) -> Expr {
        self.expr(Expression::Number(value))
    }

    pub fn boolean(&self, value: bool) -> Expr {
        self.expr(Expression::Boolean(value))
    }

    pub fn null(&self) -> Expr {
        self.expr(Expression::Null)
    }

    pub fn undefined(&self) -> Expr {
        self.expr(Expression::Undefined)
    }

    pub fn member(&self, object: Expr, property: &'static str) -> Expr {
        self.expr(Expression::Member(object, property))
    }

    pub fn index(&self, object: Expr, key: Expr) -> Expr {
        self.expr(Expression::Index(object, key))
    }

    pub fn key(&self, object: Expr, key: impl Into<Cow<'a, str>>) -> Expr {
        self.index(object, self.str(key))
    }

    pub fn call(&self, callee: Expr, args: impl Into<Vec<Expr>>) -> Expr {
        self.expr(Expression::Call(callee, args.into()))
    }

    pub fn construct(&self, constructor: Name, args: Vec<Expr>) -> Expr {
        self.expr(Expression::Construct(constructor, args))
    }

    pub fn array(&self, items: Vec<Option<Expr>>) -> Expr {
        self.expr(Expression::Array(items))
    }

    pub fn object(&self, properties: Vec<Property<'a>>) -> Expr {
        self.expr(Expression::Object(properties))
    }

    pub fn named_property(&self, key: &'static str, value: Expr) -> Property<'a> {
        Property::Named(key, value)
    }

    pub fn shorthand_property(&self, name: &'static str) -> Property<'a> {
        Property::Shorthand(name)
    }

    pub fn string_property(&self, key: &'a str, value: Expr) -> Property<'a> {
        Property::String(key, value)
    }

    pub fn computed_property(&self, key: Expr, value: Expr) -> Property<'a> {
        Property::Computed(key, value)
    }

    pub fn binary(&self, op: Binary, left: Expr, right: Expr) -> Expr {
        self.expr(Expression::Binary(op, left, right))
    }

    pub fn not(&self, value: Expr) -> Expr {
        self.expr(Expression::Not(value))
    }

    pub fn typeof_expr(&self, value: Expr) -> Expr {
        self.expr(Expression::Typeof(value))
    }

    pub fn post_increment(&self, target: Expr) -> Expr {
        self.expr(Expression::PostIncrement(target))
    }

    pub fn assign(&self, left: Expr, right: Expr) -> Expr {
        self.expr(Expression::Assign(left, right))
    }

    pub fn sequence(&self, first: Expr, second: Expr) -> Expr {
        self.expr(Expression::Sequence(first, second))
    }

    pub fn conditional(&self, test: Expr, yes: Expr, no: Expr) -> Expr {
        self.expr(Expression::Conditional(test, yes, no))
    }

    pub fn arrow_expr(&self, parameters: Vec<Name>, expr: Expr) -> Expr {
        self.expr(Expression::Arrow(parameters, ArrowBody::Expression(expr)))
    }

    pub fn arrow_block(&self, parameters: Vec<Name>, body: Vec<Stmt>) -> Expr {
        self.expr(Expression::Arrow(parameters, ArrowBody::Block(body)))
    }

    pub fn function_expr(
        &self,
        name: Name,
        parameters: Vec<Name>,
        body: Vec<Stmt>,
        strict: bool,
    ) -> Expr {
        let mut body = body;
        if strict {
            body.insert(0, Stmt::UseStrict);
        }
        self.expr(Expression::Function(Function {
            name,
            parameters,
            body,
        }))
    }

    pub fn function_decl(&self, name: Name, parameters: Vec<Name>, body: Vec<Stmt>) -> Stmt {
        Stmt::Function(Function {
            name,
            parameters,
            body,
        })
    }

    pub fn expr_stmt(&self, expr: Expr) -> Stmt {
        Stmt::Expr(expr)
    }

    pub fn let_stmt(&self, name: Name, value: Expr) -> Stmt {
        Stmt::Let(name, value)
    }

    pub fn const_stmt(&self, name: Name, value: Expr) -> Stmt {
        Stmt::Const(name, value)
    }

    pub fn if_stmt(&self, test: Expr, yes: Vec<Stmt>, no: Vec<Stmt>) -> Stmt {
        Stmt::If(test, yes, no)
    }

    pub fn for_of(&self, name: Name, iterable: Expr, body: Vec<Stmt>) -> Stmt {
        Stmt::ForOf(name, iterable, body)
    }

    pub fn for_loop(
        &self,
        name: Name,
        init: Expr,
        test: Expr,
        update: Expr,
        body: Vec<Stmt>,
    ) -> Stmt {
        Stmt::For(name, init, test, update, body)
    }

    pub fn try_catch(&self, body: Vec<Stmt>, error: Name, catch: Vec<Stmt>) -> Stmt {
        Stmt::TryCatch(body, error, catch)
    }

    pub fn switch_stmt(&self, value: Expr, cases: Vec<Case>) -> Stmt {
        Stmt::Switch(value, cases)
    }

    pub fn case(&self, test: Option<Expr>, body: Vec<Stmt>) -> Case {
        Case { test, body }
    }

    pub fn return_stmt(&self, value: Expr) -> Stmt {
        Stmt::Return(value)
    }

    pub fn print(self, body: Vec<Stmt>) -> String {
        let expressions = self.expressions.into_inner();
        printer::print(&expressions, &body, self.escaped, self.pretty)
    }
}
