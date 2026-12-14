import { readFileSync } from "node:fs";
import type { OperationPlan } from "./plan.js";
import type { RuntimeTables } from "./runtime-tables.js";
import type { CoercerProgram } from "./coercer-plan.js";
import { packagedWasmPath } from "./wasm-location.js";
import { encodeCoercer, encodeOperation } from "./wasm-wire.js";

type WasmExports = {
  memory: { buffer: ArrayBuffer };
  input_ptr: (size: number) => number;
  compile_query: (debug: number) => number;
  compile_coercer: (debug: number) => number;
  source_ptr: () => number;
  source_len: () => number;
  tables_ptr: () => number;
  tables_len: () => number;
  error_ptr: () => number;
  error_len: () => number;
};

// Node provides these constructors, but the project does not include DOM types.
type WasmHost = typeof globalThis & {
  WebAssembly?: {
    Memory: new (descriptor: { initial: number }) => WasmExports["memory"];
    Module: new (bytes: Uint8Array) => object;
    Instance: new (
      module: object,
      imports: object
    ) => {
      exports: WasmExports;
    };
    RuntimeError: new (message: string) => Error;
  };
};

const utf8 = new TextDecoder("utf-8", { fatal: true });
let loaded: { path: string; exports: WasmExports } | undefined;

function load(path: string | URL): WasmExports {
  const key = String(path);
  if (loaded?.path === key) return loaded.exports;
  const binary = readFileSync(path);
  const { WebAssembly } = globalThis as WasmHost;
  if (WebAssembly === undefined)
    throw new Error("This runtime does not provide WebAssembly");
  const module = new WebAssembly.Module(binary);
  const { exports } = new WebAssembly.Instance(module, {});
  const functions = [
    "input_ptr",
    "compile_query",
    "compile_coercer",
    "source_ptr",
    "source_len",
    "tables_ptr",
    "tables_len",
    "error_ptr",
    "error_len"
  ] as const;
  if (
    !(exports.memory instanceof WebAssembly.Memory) ||
    functions.some((name) => typeof exports[name] !== "function")
  ) {
    throw new Error("The WASM module does not provide the compiler exports");
  }
  loaded = { path: key, exports };
  return exports;
}

export function loadWasm(): WasmExports {
  const path = process.env.GRAPHQL_JIT_WASM || packagedWasmPath();
  try {
    return load(path);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not load the WASM compiler at ${path}: ${reason}. Keep compiler.wasm next to the graphql-jit package files, or mark graphql-jit external when bundling.`,
      { cause: error }
    );
  }
}

/** Load the selected WASM file synchronously so compilation need not load it. */
export function preloadWasm(): void {
  loadWasm();
}

function writeInput(wasm: WasmExports, bytes: Uint8Array<ArrayBuffer>) {
  const input = wasm.input_ptr(bytes.length);
  new Uint8Array(wasm.memory.buffer, input, bytes.length).set(bytes);
}

function rethrowCompileError(wasm: WasmExports, error: unknown): never {
  const RuntimeError = (globalThis as WasmHost).WebAssembly?.RuntimeError;
  if (RuntimeError && error instanceof RuntimeError) {
    // A trap can leave the Rust buffers borrowed because WASM does not unwind.
    if (loaded?.exports === wasm) loaded = undefined;
    throw new Error(`WASM compiler trapped: ${error.message}`, {
      cause: error
    });
  }
  throw error;
}

function codegenError(wasm: WasmExports): Error {
  const message = utf8.decode(
    new Uint8Array(wasm.memory.buffer, wasm.error_ptr(), wasm.error_len())
  );
  return new Error(`WASM codegen: ${message}`);
}

export function compileWasmCoercer(
  plan: CoercerProgram,
  wasm: WasmExports,
  debug: boolean
): string {
  const bytes = encodeCoercer(plan);
  try {
    writeInput(wasm, bytes);
    const ok = wasm.compile_coercer(+debug);
    if (!ok) throw codegenError(wasm);
    return utf8.decode(
      new Uint8Array(wasm.memory.buffer, wasm.source_ptr(), wasm.source_len())
    );
  } catch (error) {
    rethrowCompileError(wasm, error);
  }
}

export function compileWasm(
  plan: OperationPlan,
  wasm: WasmExports,
  debug: boolean
): { source: string; tables: RuntimeTables } {
  const bytes = encodeOperation(plan);
  try {
    writeInput(wasm, bytes);
    const ok = wasm.compile_query(+debug);
    if (!ok) throw codegenError(wasm);
    // The compiler may grow memory; take output views after it returns.
    const memory = wasm.memory.buffer;
    const tableText = utf8.decode(
      new Uint8Array(memory, wasm.tables_ptr(), wasm.tables_len())
    );
    const source = utf8.decode(
      new Uint8Array(memory, wasm.source_ptr(), wasm.source_len())
    );
    return { source, tables: JSON.parse(tableText) as RuntimeTables };
  } catch (error) {
    rethrowCompileError(wasm, error);
  }
}
