mod layout;
mod lower;
mod tables;
mod wire;

#[cfg(test)]
mod tests;

pub use wire::dump;

pub struct Compiled {
    pub source: String,
    pub tables: String,
}

/// Compile an operation plan. Live functions and opaque values stay with the caller.
pub fn compile_executor(bytes: &[u8], debug: bool) -> Result<Compiled, &'static str> {
    let plan = wire::decode(bytes)?;
    let builder = graphql_jit_js_ast::Ast::new(plan.escaped, debug);
    let mut result = lower::compile(&plan, builder)?;
    if debug {
        strip_return(&mut result.source, "missing executor entry")?;
    }
    Ok(result)
}

/// Compile variable coercion. The host supplies live dependencies by wire index.
pub fn compile_coercer(bytes: &[u8], debug: bool) -> Result<String, &'static str> {
    let plan = wire::decode_coercer(bytes)?;
    let builder = graphql_jit_js_ast::Ast::new(plan.escaped, debug);
    let mut source = lower::coerce::print(&plan, builder);
    if debug {
        strip_return(&mut source, "missing coercer entry")?;
    }
    Ok(source)
}

fn strip_return(source: &mut String, error: &'static str) -> Result<(), &'static str> {
    const PREFIX: &str = "return ";
    if !source.starts_with(PREFIX) {
        return Err(error);
    }
    source.drain(..PREFIX.len());
    Ok(())
}
