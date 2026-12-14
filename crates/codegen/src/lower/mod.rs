use crate::{
    Compiled,
    layout::Position,
    tables::Tables,
    wire::{Args, DecodeResult, Field, Plan},
};
use graphql_jit_js_ast::{Ast, Expr, Name, Stmt};
use std::collections::{HashMap, HashSet};

mod abstract_types;
pub(super) mod coerce;
mod errors;
mod fields;
mod lists;
mod literals;
mod operations;
mod runtime;
mod traverse;

// Generated executor names used in the snapshots:
// c = execution context, v = input value, a = destination object or array.
// o = concrete object, ok = argument validity, args = resolver arguments.
// jN = resolver job flag, rN = resolver continuation, mN = mutation job.
// pN = shared abstract completion, tN = parsed argument literal.
// lN = list item handler, loopN = list loop, iN = list index at depth N.
const CONTEXT: Name = Name::fixed("c");
const VALUE: Name = Name::fixed("v");
const DEST: Name = Name::fixed("a");
const CONCRETE: Name = Name::fixed("o");
const OK: Name = Name::fixed("ok");
const ARGS: Name = Name::fixed("args");
const FIELD_INFO: Name = Name::fixed("fieldInfo");

struct Job<'a> {
    field: &'a Field<'a>,
    args: &'a Args<'a>,
    pos: Position<'a>,
    at: Access,
}

/// JavaScript expressions for reading the input and writing its completion.
#[derive(Clone, Copy)]
struct Access {
    source: Expr,
    dest: Expr,
}

struct Compiler<'a> {
    plan: &'a Plan<'a>,
    tables: Tables<'a>,
    bound_types: HashSet<(&'static str, &'a str)>,
    bound_infos: HashSet<usize>,
    serializers: HashMap<&'a str, Expr>,
    leaf_readers: HashMap<errors::LeafReader<'a>, Name>,
    hoisted: Vec<Stmt>,
    next_list: usize,
    used_procs: Vec<bool>,
    pending_procs: Vec<usize>,
    js: Ast<'a>,
    context: Expr,
    rt: Expr,
    null: Expr,
    undef: Expr,
    yes: Expr,
    no: Expr,
}

pub fn compile<'a>(plan: &'a Plan<'a>, js: Ast<'a>) -> DecodeResult<Compiled> {
    let context = js.name(CONTEXT);
    let mut compiler = Compiler {
        plan,
        tables: Tables::default(),
        bound_types: HashSet::new(),
        bound_infos: HashSet::new(),
        serializers: HashMap::new(),
        leaf_readers: HashMap::new(),
        hoisted: Vec::new(),
        next_list: 0,
        used_procs: vec![false; plan.procedures.len()],
        pending_procs: Vec::new(),
        rt: js.member(context, "rt"),
        context,
        null: js.null(),
        undef: js.undefined(),
        yes: js.boolean(true),
        no: js.boolean(false),
        js,
    };
    let entry = compiler.operation()?;
    while let Some(id) = compiler.pending_procs.pop() {
        compiler.procedure(id)?;
    }
    let mut program = vec![compiler.js.return_stmt(entry)];
    program.extend(compiler.hoisted);
    let source = compiler.js.print(program);
    let tables = compiler.tables.serialize(plan.escaped)?;
    Ok(Compiled { source, tables })
}
