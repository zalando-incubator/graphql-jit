//! Build and print the JavaScript syntax used by generated programs.
mod ast;
mod builder;
mod escape;
mod printer;
pub mod text;

pub use ast::{Ast, Binary, Case, Expr, Name, Property, Stmt};
pub use text::ESCAPE_MARKER;

#[cfg(test)]
mod tests;
