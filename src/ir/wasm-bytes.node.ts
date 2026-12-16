import { readFileSync } from "node:fs";
import { packagedWasmPath } from "./wasm-location.js";

export function wasmKey(): string {
  return String(process.env.GRAPHQL_JIT_WASM || packagedWasmPath());
}

export function wasmBytes(): Uint8Array {
  return readFileSync(process.env.GRAPHQL_JIT_WASM || packagedWasmPath());
}

export const wasmHint =
  " Keep compiler.wasm next to the graphql-jit package files, or mark graphql-jit external when bundling.";
