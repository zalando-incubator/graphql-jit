export function packagedWasmPath() {
  return new globalThis.URL("../../compiler.wasm", import.meta.url);
}
