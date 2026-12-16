import { type TypedDocumentNode } from "@graphql-typed-document-node/core";
import fastJson from "fast-json-stringify";
import { jitRuntime, type JitRuntime } from "./runtime.js";
import {
  appendSourceURL,
  createGeneratedSourceName,
  formatDebugSource,
  normalizeDebugOptions,
  type CompilerDebugOptions
} from "./debug.js";

import {
  type DocumentNode,
  type ExecutionResult,
  type FieldNode,
  type FragmentDefinitionNode,
  GraphQLError,
  type GraphQLFieldResolver,
  type GraphQLIsTypeOfFn,
  type GraphQLObjectType,
  GraphQLSchema,
  type GraphQLTypeResolver,
  Kind,
  locatedError,
  type OperationDefinitionNode,
  responsePathAsArray
} from "graphql";
import {
  addPath,
  collectFields,
  type FieldsAndNodes,
  resolveFieldDef
} from "./ast.js";
import {
  coerceSubscriptionVariables,
  getGraphQLErrorOptions,
  getOperationRootType
} from "./compat.js";
import { GraphQLError as GraphqlJitError } from "./error.js";
import type { CoercerProgram } from "./ir/coercer-plan.js";
import type { OperationPlan, OrCond } from "./ir/plan.js";
import type { Site } from "./ir/runtime-tables.js";
import { compileWasm, loadWasm } from "./ir/wasm-backend.js";
import { queryToJSONSchema } from "./json.js";
import { createNullTrimmer, type NullTrimmer } from "./non-null.js";
import {
  bindTables,
  inspect,
  isPromise,
  type PlanContext,
  planOperation,
  type ResolveInfoThunk
} from "./planner.js";
import {
  type ResolveInfoEnricherInput,
  withFieldExpansionScope
} from "./resolve-info.js";
import type { OrNode, PlannedCond } from "./skip-include.js";
import { type Maybe } from "./types.js";
import {
  type CoercedVariableValues,
  compileVariableParsing,
  failToParseVariables,
  type VariableCompilationDebugOutput
} from "./variables.js";

export { isPromise };

export interface CompilerOptions {
  customJSONSerializer: boolean;

  // Disable builtin scalars and enum serialization
  // which is responsible for coercion,
  // only safe for use if the output is completely correct.
  disableLeafSerialization: boolean;

  // Disable capturing the stack trace of errors.
  disablingCapturingStackErrors: boolean;

  // Map of serializers to override
  // the key should be the name passed to the Scalar or Enum type
  customSerializers: { [key: string]: (v: any) => any };

  resolverInfoEnricher?: (inp: ResolveInfoEnricherInput) => object;

  /** Expose generated executors to JavaScript debuggers with virtual names. */
  debug?: CompilerDebugOptions;
}

// @internal
export interface ExecutionContext {
  promiseCounter: number;
  data: any;
  errors: GraphQLError[];
  nullErrors: GraphQLError[];
  resolve?: (ctx: ExecutionContext) => void;
  rt: JitRuntime;
  inspect: typeof inspect;
  variables: { [key: string]: any };
  context: any;
  rootValue: any;
  GraphQLError: typeof GraphqlJitError;
  resolvers: { [key: string]: GraphQLFieldResolver<any, any, any> };
  trimmer: NullTrimmer;
  serializers: {
    [key: string]: (
      c: ExecutionContext,
      v: any,
      onError: (c: ExecutionContext, msg: string) => void
    ) => any;
  };
  typeResolvers: { [key: string]: GraphQLTypeResolver<any, any> };
  isTypeOfs: { [key: string]: GraphQLIsTypeOfFn<any, any> };
  resolveInfos: { [key: string]: any };
  literals: { [key: string]: any };
  /** Error sites of the compiled operation. */
  sites: Site[];
  /** disablingCapturingStackErrors */
  skipStack: boolean;
  conditions?: boolean[];
}

/**
 * Operation and options, planner caches, and the runtime tables bound
 * to the generated executor.
 */
export interface CompilationContext {
  resolvers: { [key: string]: GraphQLFieldResolver<any, any, any> };
  serializers: {
    [key: string]: (
      c: ExecutionContext,
      v: any,
      onError: (c: ExecutionContext, msg: string) => void
    ) => any;
  };
  nodeIds: WeakMap<FieldNode, number>;
  nodeIdCount: { value: number };
  nestedAbstractCache: Map<string, boolean>;
  typeResolvers: { [key: string]: GraphQLTypeResolver<any, any> };
  isTypeOfs: { [key: string]: GraphQLIsTypeOfFn<any, any> };
  resolveInfos: { [key: string]: any };
  // Opaque scalar and enum argument values kept outside the generated source.
  literals: { [key: string]: any };
  /** Error sites referenced by the generated code. */
  sites: Site[];
  // Shared fragment conditions (OperationPlan.conditions), computed once
  // per execution into the execution context.
  conditions: OrCond[];
  conditionIndexByKey: Map<string, number>;
  resolvedOrNodes: WeakMap<OrNode, PlannedCond>;
  options: CompilerOptions;

  // GraphQL-JS v17 compatibility
  schema: GraphQLSchema;
  operation: OperationDefinitionNode;
  fragments: { [key: string]: FragmentDefinitionNode };
}

export interface CompiledQuery<
  TResult = { [key: string]: any },
  TVariables = { [key: string]: any }
> {
  operationName?: string;
  query: (
    root: any,
    context: any,
    variables: Maybe<TVariables>
  ) => Promise<ExecutionResult<TResult>> | ExecutionResult<TResult>;
  subscribe?: (
    root: any,
    context: any,
    variables: Maybe<TVariables>
  ) => Promise<
    AsyncIterableIterator<ExecutionResult<TResult>> | ExecutionResult<TResult>
  >;
  stringify: (v: any) => string;
}

/** Set only when `debug.enabled`. Names are unstable; for visualization tools. */
interface InternalCompiledQuery extends CompiledQuery {
  __DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_compilation?: string;
  /** The operation plan built in JS. */
  __DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_ir?: OperationPlan;
  /** The bytes of the plan sent to the WASM compiler. */
  __DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_irwire?: Uint8Array;
  __DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_variables_ir?: CoercerProgram;
  __DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_variables_irwire?: Uint8Array;
  __DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_variables_compilation?: string;
}

/**
 * It compiles a GraphQL query to an executable function
 * @param {GraphQLSchema} schema GraphQL schema
 * @param {DocumentNode} document Query being submitted
 * @param {string} operationName name of the operation
 * @param partialOptions compilation options to tune the compiler features
 * @returns {CompiledQuery} the cacheable result
 */
export function compileQuery<
  TResult = { [key: string]: any },
  TVariables = { [key: string]: any }
>(
  schema: GraphQLSchema,
  document: TypedDocumentNode<TResult, TVariables>,
  operationName?: string,
  partialOptions?: Partial<CompilerOptions>
): CompiledQuery<TResult, TVariables> | ExecutionResult<TResult> {
  if (!schema) {
    throw new Error(`Expected ${schema} to be a GraphQL schema.`);
  }
  if (!document) {
    throw new Error("Must provide document.");
  }

  if (
    partialOptions &&
    partialOptions.resolverInfoEnricher &&
    typeof partialOptions.resolverInfoEnricher !== "function"
  ) {
    throw new Error("resolverInfoEnricher must be a function");
  }
  // A module load failure is a configuration error, not a query error.
  const wasmBackend = loadWasm();
  try {
    const options = {
      disablingCapturingStackErrors: false,
      customJSONSerializer: false,
      disableLeafSerialization: false,
      customSerializers: {},
      ...partialOptions
    };

    // If a valid context cannot be created due to incorrect arguments,
    // a "Response" with only errors is returned.
    const context = createCompilationContext(
      schema,
      document,
      options,
      operationName
    );
    const debugOptions = normalizeDebugOptions(options.debug);

    let stringify: (v: any) => string;
    if (options.customJSONSerializer) {
      const jsonSchema = queryToJSONSchema(context);
      stringify = fastJson(jsonSchema);
    } else {
      stringify = JSON.stringify;
    }
    const variablesOutput: VariableCompilationDebugOutput = {};
    const getVariables = compileVariableParsing(
      schema,
      context.operation.variableDefinitions || [],
      debugOptions
        ? {
            compilerOptions: debugOptions,
            operation: context.operation,
            output: variablesOutput
          }
        : undefined,
      wasmBackend
    );

    const type = getOperationRootType(context.schema, context.operation);
    const fieldMap = collectFields(
      context,
      type,
      context.operation.selectionSet,
      Object.create(null),
      Object.create(null)
    );

    // Keep live hooks in the environment when compiling the plan.
    const { plan, env } =
      typeof options.resolverInfoEnricher === "function"
        ? withFieldExpansionScope(context.fragments, () =>
            planOperation(context, type, fieldMap)
          )
        : planOperation(context, type, fieldMap);
    // Layout, lowering and printing run in WASM, with JS binding live values.
    const wasm = compileWasm(plan, wasmBackend, debugOptions !== undefined);
    bindTables(context, env, wasm.tables);
    const programSource = wasm.source;
    const debugSource = debugOptions
      ? appendSourceURL(
          formatDebugSource(programSource, debugOptions.formatSourceCode),
          createGeneratedSourceName(
            context.operation.name?.value,
            debugOptions,
            "query"
          )
        )
      : undefined;
    // Debug formatters receive the entry as a declaration, as before.
    const source =
      debugSource === undefined ? programSource : "return " + debugSource;

    // eslint-disable-next-line no-new-func
    const factory = new Function(source);

    const execute = factory();
    const compiledQuery: InternalCompiledQuery = {
      query: createBoundQuery(
        context,
        document,
        execute,
        getVariables,
        context.operation.name != null
          ? context.operation.name.value
          : undefined
      ),
      stringify
    };

    if (context.operation.operation === "subscription") {
      // Source setup uses the same field-ID binding as event execution.
      const [rootField] = plan.fields;
      compiledQuery.subscribe = createSubscriptionExecutor(
        context,
        type,
        fieldMap,
        rootField && env.infos.get(rootField.id),
        bindQuery(context, execute)
      );
    }

    if (debugSource !== undefined) {
      // result of the compilation useful for debugging issues
      // and visualization tools like try-jit.
      compiledQuery.__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_compilation =
        debugSource;
      compiledQuery.__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_ir = plan;
      compiledQuery.__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_irwire = wasm.bytes;
      compiledQuery.__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_variables_ir =
        variablesOutput.ir;
      compiledQuery.__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_variables_irwire =
        variablesOutput.irwire;
      compiledQuery.__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_variables_compilation =
        variablesOutput.compilation;
    }
    return compiledQuery as CompiledQuery<TResult, TVariables>;
  } catch (err: any) {
    return {
      errors: normalizeErrors(err)
    };
  }
}

export function isCompiledQuery<
  C extends CompiledQuery,
  E extends ExecutionResult
>(query: C | E): query is C {
  return "query" in query && typeof query.query === "function";
}

// Exported only for an error test
export function createBoundQuery(
  compilationContext: CompilationContext,
  document: DocumentNode,
  func: (context: ExecutionContext) => Promise<any> | undefined,
  getVariableValues: (inputs: { [key: string]: any }) => CoercedVariableValues,
  operationName?: string
) {
  return bindQuery(compilationContext, func)(getVariableValues, operationName);
}

function bindQuery(
  compilationContext: CompilationContext,
  func: (context: ExecutionContext) => Promise<any> | undefined
) {
  const createContext = bindExecutionContext(compilationContext);
  return (
    getVariableValues: (
      inputs: ExecutionContext["variables"]
    ) => CoercedVariableValues,
    operationName?: string
  ) => {
    // A computed method name gives the bound query a debuggable name.
    const fnName = operationName || "query";
    const ret = {
      [fnName](
        rootValue: any,
        context: any,
        variables: Maybe<ExecutionContext["variables"]>
      ): Promise<ExecutionResult> | ExecutionResult {
        const parsedVariables = getVariableValues(variables ?? {});
        if (failToParseVariables(parsedVariables)) {
          return { errors: parsedVariables.errors };
        }
        const executionContext = createContext(
          rootValue,
          context,
          parsedVariables.coerced
        );
        // eslint-disable-next-line no-useless-call
        const result = func.call(null, executionContext);
        if (isPromise(result)) {
          return result.then(postProcessResult);
        }
        return postProcessResult(executionContext);
      }
    };
    return ret[fnName];
  };
}

function bindExecutionContext(compilationContext: CompilationContext) {
  const {
    resolvers,
    typeResolvers,
    isTypeOfs,
    serializers,
    resolveInfos,
    literals,
    sites
  } = compilationContext;
  const skipStack = Boolean(
    compilationContext.options.disablingCapturingStackErrors
  );
  const trimmer = createNullTrimmer(compilationContext);
  return (
    rootValue: any,
    context: any,
    variables: ExecutionContext["variables"]
  ): ExecutionContext => ({
    rootValue,
    context,
    variables,
    inspect,
    GraphQLError: GraphqlJitError,
    resolvers,
    typeResolvers,
    isTypeOfs,
    serializers,
    resolveInfos,
    literals,
    sites,
    skipStack,
    trimmer,
    rt: jitRuntime,
    promiseCounter: 0,
    data: {},
    nullErrors: [],
    errors: []
  });
}

function postProcessResult({
  data,
  nullErrors,
  errors,
  trimmer
}: ExecutionContext) {
  if (nullErrors.length > 0) {
    const trimmed = trimmer(data, nullErrors);
    return {
      data: trimmed.data,
      errors: errors.concat(trimmed.errors)
    };
  } else if (errors.length > 0) {
    return {
      data,
      errors
    };
  }
  return { data };
}

/**
 * Constructs the compilation context and selects the operation.
 *
 * Throws a GraphQLError if a valid execution context cannot be created.
 */
export function buildCompilationContext(
  schema: GraphQLSchema,
  document: DocumentNode,
  options: CompilerOptions,
  operationName?: string
): CompilationContext {
  return createCompilationContext(schema, document, options, operationName);
}

function createCompilationContext(
  schema: GraphQLSchema,
  document: DocumentNode,
  options: CompilerOptions,
  operationName?: string
): PlanContext {
  let operation: OperationDefinitionNode | undefined = undefined;
  let hasMultipleAssumedOperations = false;
  const fragments: { [key: string]: FragmentDefinitionNode } =
    Object.create(null);
  for (const definition of document.definitions) {
    switch (definition.kind) {
      case Kind.OPERATION_DEFINITION:
        if (!operationName && operation) {
          hasMultipleAssumedOperations = true;
        } else if (
          !operationName ||
          (definition.name && definition.name.value === operationName)
        ) {
          operation = definition;
        }
        break;
      case Kind.FRAGMENT_DEFINITION:
        fragments[definition.name.value] = definition;
        break;
    }
  }

  if (!operation) {
    if (operationName) {
      throw new GraphQLError(`Unknown operation named "${operationName}".`);
    } else {
      throw new GraphQLError("Must provide an operation.");
    }
  } else if (hasMultipleAssumedOperations) {
    throw new GraphQLError(
      "Must provide operation name if query contains multiple operations."
    );
  }

  return {
    schema,
    fragments,
    operation,
    options,
    resolvers: {},
    serializers: {},
    typeResolvers: {},
    isTypeOfs: {},
    resolveInfos: {},
    literals: {},
    sites: [],
    conditions: [],
    conditionIndexByKey: new Map(),
    resolvedOrNodes: new WeakMap(),
    nodeIds: new WeakMap(),
    nodeIdCount: { value: 0 },
    nestedAbstractCache: new Map(),
    planning: {
      nextFieldId: 0,
      nodes: [],
      nodeIds: new Map(),
      procedures: [],
      procedureKeys: new Map(),
      env: {
        resolvers: new Map(),
        infos: new Map(),
        literals: new Map(),
        serializers: new Map(),
        typeResolvers: new Map(),
        isTypeOfs: new Map()
      }
    },
    inProcedure: false
  };
}

function normalizeErrors(err: Error[] | Error): GraphQLError[] {
  if (Array.isArray(err)) {
    return err.map((e) => normalizeError(e));
  }
  return [normalizeError(err)];
}

function normalizeError(err: Error): GraphQLError {
  return err instanceof GraphQLError
    ? err
    : new (GraphqlJitError as any)(
        err.message,
        (err as any).locations,
        (err as any).path,
        err
      );
}

export function isAsyncIterable<T = unknown>(
  val: unknown
): val is AsyncIterableIterator<T> {
  return typeof Object(val)[Symbol.asyncIterator] === "function";
}

function createSubscriptionExecutor(
  context: CompilationContext,
  type: GraphQLObjectType,
  fieldMap: FieldsAndNodes,
  getResolveInfo: ResolveInfoThunk | undefined,
  bindEventQuery: ReturnType<typeof bindQuery>
) {
  const [responseKey, fieldNodes] = Object.entries(fieldMap)[0];
  const fieldNode = fieldNodes[0];
  const fieldName = fieldNode.name.value;

  const field = resolveFieldDef(context, type, fieldNodes);

  if (!field) {
    throw new GraphQLError(
      `The subscription field "${fieldName}" is not defined.`,
      getGraphQLErrorOptions(fieldNodes)
    );
  }

  const responsePath = addPath(undefined, responseKey);
  const subscriber = field.subscribe;
  const fnName = context.operation.name?.value || "subscribe";

  const ret = {
    async [fnName](
      rootValue: any,
      contextValue: any,
      variables: Maybe<{ [key: string]: any }>
    ): Promise<AsyncIterableIterator<ExecutionResult> | ExecutionResult> {
      const parsedVariables = coerceSubscriptionVariables(
        context.schema,
        context.operation,
        variables ?? {}
      );
      if (parsedVariables.errors) {
        return { errors: parsedVariables.errors };
      }
      const { coerced, getArguments } = parsedVariables;
      // Only fields without a subscriber, like __typename, have no planned info.
      if (!getResolveInfo && subscriber) {
        throw new Error(
          `Missing subscription resolve info for "${fieldName}".`
        );
      }
      const resolveInfo = getResolveInfo?.(rootValue, coerced, responsePath);
      let eventStream: unknown;
      try {
        const args = getArguments(field, fieldNode);
        eventStream = await subscriber?.(
          rootValue,
          args,
          contextValue,
          resolveInfo
        );
        if (eventStream instanceof Error) throw eventStream;
      } catch (error) {
        return {
          errors: [
            locatedError(
              error,
              fieldNodes,
              responsePathAsArray(resolveInfo.path)
            )
          ]
        };
      }
      if (!isAsyncIterable(eventStream)) {
        throw new Error(
          "Subscription field must return Async Iterable. " +
            `Received: ${inspect(eventStream)}.`
        );
      }

      // Each payload is a new execution over the same coerced variable values.
      const eventVariables = { coerced };
      const executeEvent = bindEventQuery(() => eventVariables);
      return mapAsyncIterator(eventStream, (payload) =>
        executeEvent(payload, contextValue, coerced)
      );
    }
  };

  return ret[fnName];
}

/**
 * Given an AsyncIterable and a callback function, return an AsyncIterator
 * which produces values mapped via calling the callback function.
 */
function mapAsyncIterator<T, U, R = undefined>(
  iterable: AsyncGenerator<T, R, undefined> | AsyncIterable<T>,
  callback: (value: T) => U | Promise<U>
): AsyncGenerator<U, R, undefined> {
  const iterator = iterable[Symbol.asyncIterator]();

  async function closeOnError() {
    try {
      await iterator.return?.();
    } catch {
      // Preserve the original error.
    }
  }

  async function mapResult(
    result: IteratorResult<T, R>
  ): Promise<IteratorResult<U, R>> {
    if (result.done) {
      return result;
    }

    try {
      return { value: await callback(result.value), done: false };
    } catch (error) {
      await closeOnError();
      throw error;
    }
  }

  return {
    async next() {
      return mapResult(await iterator.next());
    },
    async return(): Promise<IteratorResult<U, R>> {
      return typeof iterator.return === "function"
        ? mapResult(await iterator.return())
        : { value: undefined as unknown as R, done: true };
    },
    async throw(error?: Error) {
      if (typeof iterator.throw === "function") {
        return mapResult(await iterator.throw(error));
      }
      await closeOnError();
      throw error;
    },
    [Symbol.asyncIterator]() {
      return this;
    }
  };
}
