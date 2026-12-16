// One copy of the bytes serves both dist/cjs/ir and dist/esm/ir.
import { base64 } from "../../wasm-bytes.data.cjs";

export function wasmKey(): string {
  return "inline";
}

export function wasmBytes(): Uint8Array {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

export const wasmHint = "";
