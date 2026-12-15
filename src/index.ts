export {
  compileQuery,
  isCompiledQuery,
  type CompilerOptions,
  type CompiledQuery
} from "./execution.js";

export type { CompilerDebugOptions } from "./debug.js";
export { preloadWasm } from "./ir/wasm-backend.js";

export {
  type GraphQLJitResolveInfo,
  type FieldExpansion,
  type LeafField,
  type TypeExpansion,
  fieldExpansionEnricher,
  isLeafField,
  type ResolveInfoEnricherInput
} from "./resolve-info.js";
