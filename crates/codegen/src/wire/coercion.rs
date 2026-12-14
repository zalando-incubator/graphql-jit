use super::{Input, Location};

#[derive(Debug)]
pub struct Coercer<'a> {
    pub variables: Vec<VariableDefinition<'a>>,
    pub objects: Vec<InputObject<'a>>,
    pub escaped: bool,
}

#[derive(Debug)]
pub struct VariableDefinition<'a> {
    pub name: &'a str,
    pub own_key_only: bool,
    pub at: Vec<Location>,
    pub input: CoercionInput<'a>,
}

#[derive(Debug)]
pub struct InputObject<'a> {
    pub name: &'a str,
    pub one_of: bool,
    pub fields: Vec<(&'a str, CoercionInput<'a>)>,
}

#[derive(Debug)]
pub struct CoercionInput<'a> {
    pub default: Option<DefaultValue<'a>>,
    // Outermost list through innermost, then the leaf site.
    pub layers: Vec<InputLayer<'a>>,
    pub leaf: InputLeaf<'a>,
}

#[derive(Debug)]
pub struct InputLayer<'a> {
    pub non_null: bool,
    pub ty: &'a str,
}

#[derive(Debug)]
pub enum DefaultValue<'a> {
    Const(Input<'a>),
    Recoerce { dep: usize, message: &'a str },
}

#[derive(Debug, Clone, Copy)]
pub enum Scalar {
    Id,
    String,
    Boolean,
    Int,
    Float,
}

#[derive(Debug, Clone, Copy)]
pub enum InputLeaf<'a> {
    Builtin(Scalar),
    Custom { name: &'a str, dep: usize },
    Enum { name: &'a str, dep: usize },
    Object(usize),
}
