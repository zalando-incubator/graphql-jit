//! WebAssembly bridge between the JS encoder and the code generator.
#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;

#[derive(Default)]
struct Buffers {
    input: Vec<u8>,
    source: String,
    tables: String,
    error: String,
}

thread_local! {
    static BUFFERS: RefCell<Buffers> = RefCell::new(Buffers::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn input_ptr(size: usize) -> *mut u8 {
    BUFFERS.with_borrow_mut(|buffers| {
        buffers.input.resize(size, 0);
        buffers.input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn compile_query(debug: bool) -> bool {
    compile(|input| {
        graphql_jit_codegen::compile_executor(input, debug)
            .map(|output| (output.source, output.tables))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn compile_coercer(debug: bool) -> bool {
    compile(|input| {
        graphql_jit_codegen::compile_coercer(input, debug).map(|source| (source, String::new()))
    })
}

fn compile(run: impl FnOnce(&[u8]) -> Result<(String, String), &'static str>) -> bool {
    BUFFERS.with_borrow_mut(|buffers| {
        let output = run(&buffers.input);
        let ok = output.is_ok();
        buffers.error.clear();
        match output {
            Ok((source, tables)) => {
                buffers.source = source;
                buffers.tables = tables;
            }
            Err(message) => {
                buffers.source.clear();
                buffers.tables.clear();
                buffers.error.push_str(message);
            }
        }
        ok
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn source_ptr() -> *const u8 {
    BUFFERS.with_borrow(|buffers| buffers.source.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn source_len() -> usize {
    BUFFERS.with_borrow(|buffers| buffers.source.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn tables_ptr() -> *const u8 {
    BUFFERS.with_borrow(|buffers| buffers.tables.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn tables_len() -> usize {
    BUFFERS.with_borrow(|buffers| buffers.tables.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn error_ptr() -> *const u8 {
    BUFFERS.with_borrow(|buffers| buffers.error.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn error_len() -> usize {
    BUFFERS.with_borrow(|buffers| buffers.error.len())
}
