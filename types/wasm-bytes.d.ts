/**
 * Resolved at runtime through the `imports` map in package.json: Node gets
 * a file reader, every other runtime gets the bytes inlined in the module.
 */
declare module "#wasm-bytes" {
  /** Identifies where the bytes come from; used as the cache key and in errors. */
  export function wasmKey(): string;
  /** The compiler.wasm bytes. May throw if the source cannot be read. */
  export function wasmBytes(): Uint8Array;
  /** Advice appended to load errors. Empty when there is nothing to fix. */
  export const wasmHint: string;
}
