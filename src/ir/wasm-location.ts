import { resolve } from "node:path";

/** The CJS layout; the ESM build supplies the import.meta.url variant. */
export function packagedWasmPath(): string | URL {
  return resolve(__dirname, "../../compiler.wasm");
}
