use std::env;
use std::io::{self, Read};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if env::args_os().nth(1).is_some() {
        return Err("usage: dump < plan.bin".into());
    }

    let mut bytes = Vec::new();
    io::stdin().lock().read_to_end(&mut bytes)?;
    let plan = graphql_jit_codegen::dump(&bytes).map_err(io::Error::other)?;
    println!("{plan}");
    Ok(())
}
