use serde::Serialize;

mod coercion;
mod decode;
mod drop;
mod dump;

pub use coercion::*;
pub use decode::{decode, decode_coercer};
pub use dump::dump;

pub type DecodeResult<T> = Result<T, &'static str>;

#[derive(Debug)]
pub struct Plan<'a> {
    pub operation: Operation,
    pub root: &'a str,
    pub nodes: Vec<Node<'a>>,
    pub conditions: Vec<Condition<'a>>,
    pub procedures: Vec<Procedure<'a>>,
    pub fields: Vec<Field<'a>>,
    pub escaped: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Operation {
    Query,
    Mutation,
    Subscription,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
pub struct Location {
    pub line: u32,
    pub column: u32,
}

#[derive(Debug)]
pub struct Node<'a> {
    pub name: &'a str,
    pub location: Option<Location>,
}

#[derive(Debug)]
pub struct Procedure<'a> {
    pub parent: &'a str,
    pub nodes: Vec<usize>,
    pub value: Value<'a>,
}

#[derive(Debug)]
pub struct Field<'a> {
    pub id: usize,
    pub key: &'a str,
    pub name: &'a str,
    pub nodes: Vec<usize>,
    pub condition: Condition<'a>,
    pub args: Option<Args<'a>>,
    pub value: Value<'a>,
}

#[derive(Debug)]
pub struct Value<'a> {
    pub non_null: bool,
    pub kind: ValueKind<'a>,
}

#[derive(Debug)]
pub enum ValueKind<'a> {
    Typename,
    Leaf {
        name: &'a str,
        raw: bool,
    },
    Object {
        name: &'a str,
        is_type_of: bool,
        fields: Vec<Field<'a>>,
    },
    List(Box<Value<'a>>),
    Abstract {
        name: &'a str,
        sync: bool,
        cases: Vec<Case<'a>>,
    },
}

#[derive(Debug)]
pub enum Case<'a> {
    Inline(Value<'a>),
    Call { name: &'a str, id: usize },
}

#[derive(Debug)]
pub enum Condition<'a> {
    Always,
    Directive {
        skip: BoolValue<'a>,
        include: BoolValue<'a>,
    },
    All(Vec<Self>),
    Any(Vec<Self>),
    Shared(usize),
}

#[derive(Debug)]
pub enum BoolValue<'a> {
    Absent,
    Literal(bool),
    Variable(&'a str),
}

#[derive(Debug)]
pub struct Args<'a> {
    pub literals: usize,
    pub values: Vec<(&'a str, Input<'a>)>,
    pub parsed: Vec<Parsed<'a>>,
    pub variables: Vec<Variable<'a>>,
}

#[derive(Debug)]
pub struct Parsed<'a> {
    pub index: usize,
    pub arg: &'a str,
    pub ty: &'a str,
    pub printed: &'a str,
    pub at: Vec<Location>,
}

#[derive(Debug)]
pub struct Variable<'a> {
    pub name: &'a str,
    pub path: Vec<&'a str>,
    pub non_null: Option<Required<'a>>,
}

#[derive(Debug)]
pub struct Required<'a> {
    pub null_message: &'a str,
    pub missing_message: Option<&'a str>,
    pub at: Vec<Location>,
}

#[derive(Debug)]
pub enum Input<'a> {
    Hole,
    Null,
    Undefined,
    Bool(bool),
    Number(f64),
    Date(f64),
    String(&'a str),
    List(Vec<Self>),
    Object {
        null_proto: bool,
        entries: Vec<(&'a str, Self)>,
    },
    Bound {
        index: usize,
        parsed: bool,
        call: bool,
    },
}
