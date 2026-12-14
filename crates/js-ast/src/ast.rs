use std::{borrow::Cow, cell::RefCell};

#[derive(Clone, Copy)]
pub struct Name(pub(super) &'static str, pub(super) Option<usize>);

impl Name {
    pub const fn fixed(name: &'static str) -> Self {
        Self(name, None)
    }

    pub const fn numbered(prefix: &'static str, index: usize) -> Self {
        Self(prefix, Some(index))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Binary {
    Add,
    Equal,
    StrictEqual,
    StrictNotEqual,
    InstanceOf,
    Less,
    Greater,
    GreaterEqual,
    And,
    Or,
}

#[derive(Clone, Copy)]
pub struct Expr(pub(super) u32);

pub(super) enum Expression<'a> {
    Name(Name),
    String(Cow<'a, str>),
    Integer(usize),
    Number(f64),
    Boolean(bool),
    Null,
    Undefined,
    Member(Expr, &'static str),
    Index(Expr, Expr),
    Call(Expr, Vec<Expr>),
    Construct(Name, Vec<Expr>),
    Array(Vec<Option<Expr>>),
    Object(Vec<Property<'a>>),
    Conditional(Expr, Expr, Expr),
    Binary(Binary, Expr, Expr),
    Not(Expr),
    Typeof(Expr),
    PostIncrement(Expr),
    Assign(Expr, Expr),
    Sequence(Expr, Expr),
    Arrow(Vec<Name>, ArrowBody),
    Function(Function),
}

pub(super) enum ArrowBody {
    Expression(Expr),
    Block(Vec<Stmt>),
}

pub enum Property<'a> {
    Named(&'static str, Expr),
    Shorthand(&'static str),
    String(&'a str, Expr),
    Computed(Expr, Expr),
}

pub struct Function {
    pub(super) name: Name,
    pub(super) parameters: Vec<Name>,
    pub(super) body: Vec<Stmt>,
}

pub struct Case {
    pub(super) test: Option<Expr>,
    pub(super) body: Vec<Stmt>,
}

pub enum Stmt {
    UseStrict,
    Expr(Expr),
    Let(Name, Expr),
    Const(Name, Expr),
    If(Expr, Vec<Stmt>, Vec<Stmt>),
    ForOf(Name, Expr, Vec<Stmt>),
    For(Name, Expr, Expr, Expr, Vec<Stmt>),
    TryCatch(Vec<Stmt>, Name, Vec<Stmt>),
    Switch(Expr, Vec<Case>),
    Return(Expr),
    Function(Function),
}

#[derive(Default)]
pub struct Ast<'a> {
    pub(super) expressions: RefCell<Vec<Expression<'a>>>,
    pub(super) escaped: bool,
    pub(super) pretty: bool,
}

impl<'a> Ast<'a> {
    pub fn new(escaped: bool, pretty: bool) -> Self {
        Self {
            escaped,
            pretty,
            ..Self::default()
        }
    }
    // Expression handles allow repeated reads of the same source position
    // without cloning its tree. The printer expands each occurrence.
    pub(super) fn expr(&self, expr: Expression<'a>) -> Expr {
        let mut expressions = self.expressions.borrow_mut();
        let id = Expr(expressions.len().try_into().expect("too many expressions"));
        expressions.push(expr);
        id
    }
}
