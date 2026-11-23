import { type TypedDocumentNode } from "@graphql-typed-document-node/core";
import fastJson from "fast-json-stringify";
import { genFn } from "./generate";
import { jitRuntime, type JitRuntime } from "./runtime";

const GLOBAL_RUNTIME_NAME = "__context.rt";
import {
  type ASTNode,
  type DocumentNode,
  type ExecutionResult,
  type FragmentDefinitionNode,
  type GraphQLAbstractType,
  GraphQLEnumType,
  GraphQLError,
  type GraphQLFieldResolver,
  type GraphQLIsTypeOfFn,
  type GraphQLLeafType,
  GraphQLList,
  GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLResolveInfo,
  type GraphQLScalarSerializer,
  GraphQLScalarType,
  GraphQLSchema,
  type GraphQLType,
  getNamedType,
  isAbstractType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  isSpecifiedScalarType,
  Kind,
  type SelectionSetNode,
  locatedError,
  TypeNameMetaFieldDef,
  type FieldNode,
  type OperationDefinitionNode,
  type GraphQLTypeResolver
} from "graphql";
import { type ExecutionContext as GraphQLContext } from "./compat.js";
import { pathToArray } from "graphql/jsutils/Path.js";
import {
  addPath,
  type Arguments,
  collectFields,
  collectSubfields,
  computeLocations,
  type FieldsAndNodes,
  flattenPath,
  getArgumentDefs,
  type JitFieldNode,
  joinSkipIncludePath,
  type ObjectPath,
  resolveFieldDef,
  serializeObjectPathForSkipInclude,
  getFieldNodeId
} from "./ast.js";
import { GraphQLError as GraphqlJitError } from "./error.js";
import createInspect from "./inspect.js";
import { queryToJSONSchema } from "./json.js";
import { createNullTrimmer, type NullTrimmer } from "./non-null.js";
import {
  createResolveInfoThunk,
  type ResolveInfoEnricherInput
} from "./resolve-info.js";
import { type Maybe } from "./types.js";
import {
  type CoercedVariableValues,
  compileVariableParsing,
  failToParseVariables
} from "./variables.js";
import { getGraphQLErrorOptions, getOperationRootType } from "./compat.js";
import { assertValidName } from "./validation.js";

const inspect = createInspect();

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

  /**
   * This option is a temporary workaround to rollout and test the new skip/include behavior.
   * It will be removed in the next version along with the old behavior.
   *
   * Set this to true if you face issues with skip/include in fragment spreads.
   *
   * default: false
   *
   * @see https://github.com/zalando-incubator/graphql-jit/pull/197
   *
   */
  useExperimentalPathBasedSkipInclude: boolean;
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
}

interface DeferredField {
  name: string;
  responsePath: ObjectPath;
  originPaths: string[];
  originPathsFormatted: string;
  destinationPaths: string[];
  parentType: GraphQLObjectType;
  fieldName: string;
  jsFieldName: string;
  fieldType: GraphQLOutputType;
  fieldNodes: FieldNode[];
  args: Arguments;
}

/**
 * The context used during compilation.
 *
 * It stores deferred nodes to be processed later as well as the function arguments to be bounded at top level
 */
export interface CompilationContext extends GraphQLContext {
  resolvers: { [key: string]: GraphQLFieldResolver<any, any, any> };
  serializers: {
    [key: string]: (
      c: ExecutionContext,
      v: any,
      onError: (c: ExecutionContext, msg: string) => void
    ) => any;
  };
  hoistedFunctions: string[];
  hoistedFunctionNames: Map<string, number>;
  leafErrHandlerCache: Map<string, string>;
  abstractHandlers: Map<string, { fnName: string; needsPath: boolean }>;
  nodeIds: WeakMap<FieldNode, number>;
  nodeIdCount: { value: number };
  nestedAbstractCache: Map<string, boolean>;
  runtimePathVar?: string;
  usesRuntimePath?: { value: boolean };
  resolveInfoPrefix?: string;
  skipIncludePrefix?: string;
  // When set, emits this variable name instead of the hardcoded type name for __typename.
  // Used by compileAbstractType to share trivial case bodies via the finalType variable.
  trivialTypeNameVar?: string;
  typeResolvers: { [key: string]: GraphQLTypeResolver<any, any> };
  isTypeOfs: { [key: string]: GraphQLIsTypeOfFn<any, any> };
  resolveInfos: { [key: string]: any };
  // Coerced literal argument values that cannot be serialized into the
  // generated source (e.g. class instances returned by custom scalars).
  literals: { [key: string]: any };
  deferred: DeferredField[];
  options: CompilerOptions;
  depth: number;

  // GraphQL-JS v17 compatibility
  schema: GraphQLSchema;
  operation: OperationDefinitionNode;
  fragments: { [key: string]: FragmentDefinitionNode };
}

// prefix for the variable used ot cache validation results
const SAFETY_CHECK_PREFIX = "__validNode";
const GLOBAL_DATA_NAME = "__context.data";
const GLOBAL_ERRORS_NAME = "__context.errors";
const GLOBAL_NULL_ERRORS_NAME = "__context.nullErrors";
const GLOBAL_ROOT_NAME = "__context.rootValue";
export const GLOBAL_VARIABLES_NAME = "__context.variables";
const GLOBAL_CONTEXT_NAME = "__context.context";
const GLOBAL_EXECUTION_CONTEXT = "__context";
const GLOBAL_PROMISE_COUNTER = "__context.promiseCounter";
const GLOBAL_INSPECT_NAME = "__context.inspect";
const GLOBAL_SAFE_MAP_NAME = `${GLOBAL_RUNTIME_NAME}.safeMap`;
const GRAPHQL_ERROR = "__context.GraphQLError";
const GLOBAL_RESOLVE = "__context.resolve";
const GLOBAL_PARENT_NAME = "__parent";
const LOCAL_JS_FIELD_NAME_PREFIX = "__field";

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

interface InternalCompiledQuery extends CompiledQuery {
  __DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_compilation?: string;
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
  try {
    const options = {
      disablingCapturingStackErrors: false,
      customJSONSerializer: false,
      disableLeafSerialization: false,
      customSerializers: {},
      useExperimentalPathBasedSkipInclude: false,
      ...partialOptions
    };

    // If a valid context cannot be created due to incorrect arguments,
    // a "Response" with only errors is returned.
    const context = buildCompilationContext(
      schema,
      document,
      options,
      operationName
    );

    let stringify: (v: any) => string;
    if (options.customJSONSerializer) {
      const jsonSchema = queryToJSONSchema(context);
      stringify = fastJson(jsonSchema);
    } else {
      stringify = JSON.stringify;
    }
    const getVariables = compileVariableParsing(
      schema,
      context.operation.variableDefinitions || []
    );

    const type = getOperationRootType(context.schema, context.operation);
    const fieldMap = collectFields(
      context,
      type,
      context.operation.selectionSet,
      Object.create(null),
      Object.create(null)
    );

    const functionBody = compileOperation(context, type, fieldMap);

    const compiledQuery: InternalCompiledQuery = {
      query: createBoundQuery(
        context,
        document,
        // eslint-disable-next-line no-new-func
        new Function("return " + functionBody)(),
        getVariables,
        context.operation.name != null
          ? context.operation.name.value
          : undefined
      ),
      stringify
    };

    if (context.operation.operation === "subscription") {
      compiledQuery.subscribe = createBoundSubscribe(
        context,
        document,
        compileSubscriptionOperation(
          context,
          type,
          fieldMap,
          compiledQuery.query
        ),
        getVariables,
        context.operation.name != null
          ? context.operation.name.value
          : undefined
      );
    }

    if ((options as any).debug) {
      // result of the compilation useful for debugging issues
      // and visualization tools like try-jit.
      compiledQuery.__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_compilation =
        functionBody;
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
  const {
    resolvers,
    typeResolvers,
    isTypeOfs,
    serializers,
    resolveInfos,
    literals
  } = compilationContext;
  const trimmer = createNullTrimmer(compilationContext);
  const fnName = operationName || "query";

  /**
   * In-order to assign a debuggable name to the bound query function,
   * we create an intermediate object with a method named as the
   * intended function name. This is because Function.prototype.name
   * is not writeable.
   *
   * http://www.ecma-international.org/ecma-262/6.0/#sec-method-definitions-runtime-semantics-propertydefinitionevaluation
   *
   * section: 14.3.9.3 - calls SetFunctionName
   */
  const ret = {
    [fnName](
      rootValue: any,
      context: any,
      variables: Maybe<{ [key: string]: any }>
    ): Promise<ExecutionResult> | ExecutionResult {
      // this can be shared across in a batch request
      const parsedVariables = getVariableValues(variables || {});

      // Return early errors if variable coercing failed.
      if (failToParseVariables(parsedVariables)) {
        return { errors: parsedVariables.errors };
      }
      const executionContext: ExecutionContext = {
        rootValue,
        context,
        variables: parsedVariables.coerced,
        inspect,
        GraphQLError: GraphqlJitError,
        resolvers,
        typeResolvers,
        isTypeOfs,
        serializers,
        resolveInfos,
        literals,
        trimmer,
        rt: jitRuntime,
        promiseCounter: 0,
        data: {},
        nullErrors: [],
        errors: []
      };
      // eslint-disable-next-line no-useless-call
      const result = func.call(null, executionContext);
      if (isPromise(result)) {
        return result.then(postProcessResult);
      }
      return postProcessResult(executionContext);
    }
  };

  return ret[fnName];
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
 * Create the main function body.
 *
 * Implements the "Evaluating operations" section of the spec.
 *
 * It defers all top level field for consistency and protection for null root values,
 * all the fields are deferred regardless of presence of resolver or not.
 *
 * @param {CompilationContext} context compilation context with the execution context
 * @returns {string} a function body to be instantiated together with the header, footer
 */
function compileOperation(
  context: CompilationContext,
  type: GraphQLObjectType,
  fieldMap: FieldsAndNodes
) {
  const serialExecution = context.operation.operation === "mutation";
  const topLevel = compileObjectType(
    context,
    type,
    [],
    [GLOBAL_ROOT_NAME],
    [GLOBAL_DATA_NAME],
    undefined,
    GLOBAL_ERRORS_NAME,
    fieldMap,
    true
  );
  let body = `function query (${GLOBAL_EXECUTION_CONTEXT}) {
  "use strict";
`;
  if (serialExecution) {
    body += `${GLOBAL_EXECUTION_CONTEXT}.queue = [];`;
  }
  body += generateUniqueDeclarations(context, true);
  body += `${GLOBAL_DATA_NAME} = ${topLevel}\n`;
  if (serialExecution) {
    body += compileDeferredFieldsSerially(context);
    body += `
    ${GLOBAL_EXECUTION_CONTEXT}.finalResolve = () => {};
    ${GLOBAL_RESOLVE} = (context) => {
      if (context.jobCounter >= context.queue.length) {
        // All mutations have finished
        context.finalResolve(context);
        return;
      }
      context.queue[context.jobCounter++](context);
    };
    // There might not be a job to run due to invalid queries
    if (${GLOBAL_EXECUTION_CONTEXT}.queue.length > 0) {
      ${GLOBAL_EXECUTION_CONTEXT}.jobCounter = 1; // since the first one will be run manually
      ${GLOBAL_EXECUTION_CONTEXT}.queue[0](${GLOBAL_EXECUTION_CONTEXT});
    }
    if (${GLOBAL_PROMISE_COUNTER} > 0) {
      return new Promise(resolve => ${GLOBAL_EXECUTION_CONTEXT}.finalResolve = resolve);
    }
  `;
  } else {
    body += compileDeferredFields(context);
    body += `
    return ${GLOBAL_RUNTIME_NAME}.finalizeResult(${GLOBAL_EXECUTION_CONTEXT});`;
  }
  body += `
  // sync execution, the results are ready
  return undefined;
  }`;
  body += context.hoistedFunctions.join("\n");
  return body;
}

/**
 * Processes the deferred node list in the compilation context.
 *
 * Each deferred node get a copy of the compilation context with
 * a new empty list for deferred nodes to properly scope the nodes.
 * @param {CompilationContext} context compilation context
 * @returns {string} compiled transformations all of deferred nodes
 */
function compileDeferredFields(context: CompilationContext): string {
  let body = "";
  context.deferred.forEach((deferredField, index) => {
    body += `
      if (${SAFETY_CHECK_PREFIX}${index}) {
        ${compileDeferredField(context, deferredField)}
      }`;
  });
  return body;
}

function compileDeferredField(
  context: CompilationContext,
  deferredField: DeferredField,
  appendix?: string
): string {
  const {
    name,
    originPathsFormatted,
    destinationPaths,
    fieldNodes,
    fieldType,
    fieldName,
    jsFieldName,
    responsePath,
    parentType,
    args
  } = deferredField;

  const subContext = createSubCompilationContext(context);
  const nodeBody = compileType(
    subContext,
    parentType,
    fieldType,
    fieldNodes,
    [jsFieldName],
    [`${GLOBAL_PARENT_NAME}.${name}`],
    responsePath
  );
  const parentIndexes = getParentArgIndexes(context);
  const resolverName = getResolverName(parentType.name, fieldName);
  const resolverHandler = getHoistedFunctionName(
    context,
    `${name}${resolverName}Handler`
  );
  const topLevelArgs = getArgumentsName(resolverName);
  const validArgs = getValidArgumentsVarName(resolverName);
  const executionError = createErrorObject(
    context,
    fieldNodes,
    responsePath,
    "err.message != null ? err.message : err",
    "err"
  );
  const executionInfo = getExecutionInfo(
    subContext,
    parentType,
    fieldType,
    fieldName,
    fieldNodes,
    responsePath
  );
  const emptyError = createErrorObject(context, fieldNodes, responsePath, '""');
  const resolverParentPath = originPathsFormatted;
  const resolverCall = `${GLOBAL_EXECUTION_CONTEXT}.resolvers.${resolverName}(
          ${resolverParentPath},${topLevelArgs},${GLOBAL_CONTEXT_NAME}, ${executionInfo})`;
  const resultParentPath = destinationPaths.join(".");
  const compiledArgs = compileArguments(
    subContext,
    args,
    topLevelArgs,
    validArgs,
    fieldType,
    responsePath
  );
  const body = `
    ${compiledArgs}
    if (${validArgs} === true) {
      ${GLOBAL_RUNTIME_NAME}.callResolver(${GLOBAL_EXECUTION_CONTEXT},
        () => ${resolverCall},
        result => {
          ${resolverHandler}(${GLOBAL_EXECUTION_CONTEXT}, ${resultParentPath}, result, ${parentIndexes});
        },
        err => {
          if (err) {
            ${getErrorDestination(fieldType)}.push(${executionError});
          } else {
            ${getErrorDestination(fieldType)}.push(${emptyError});
          }
        }
      );
    }`;
  context.hoistedFunctions.push(`
    function ${resolverHandler}(${GLOBAL_EXECUTION_CONTEXT}, ${GLOBAL_PARENT_NAME}, ${jsFieldName}, ${parentIndexes}) {
      ${generateUniqueDeclarations(subContext)}
      ${GLOBAL_PARENT_NAME}.${name} = ${nodeBody};
      ${compileDeferredFields(subContext)}
      ${appendix || ""}
    }
  `);
  return body;
}

function compileDeferredFieldsSerially(context: CompilationContext): string {
  let body = "";
  context.deferred.forEach((deferredField, index) => {
    const { name, fieldName, parentType } = deferredField;
    const resolverName = getResolverName(parentType.name, fieldName);
    const mutationHandler = getHoistedFunctionName(
      context,
      `${name}${resolverName}Mutation`
    );
    body += `
      if (${SAFETY_CHECK_PREFIX}${index}) {
        ${GLOBAL_EXECUTION_CONTEXT}.queue.push(${mutationHandler});
      }
    `;
    const appendix = `
    if (${GLOBAL_PROMISE_COUNTER} === 0) {
      ${GLOBAL_RESOLVE}(${GLOBAL_EXECUTION_CONTEXT});
    }
    `;
    context.hoistedFunctions.push(`
      function ${mutationHandler}(${GLOBAL_EXECUTION_CONTEXT}) {
        ${compileDeferredField(context, deferredField, appendix)}
      }
      `);
  });
  return body;
}

/**
 * Processes a generic node.
 *
 * The type is analysed and later reprocessed in dedicated functions.
 * @param {CompilationContext} context compilation context to hold deferred nodes
 * @param parentType
 * @param {GraphQLType} type type of current parent node
 * @param {FieldNode[]} fieldNodes array of the field nodes
 * @param originPaths originPaths path in the parent object from where to fetch results
 * @param destinationPaths path in the where to write the result
 * @param previousPath response path until this node
 * @returns {string} body of the resolvable fieldNodes
 */
function compileType(
  context: CompilationContext,
  parentType: GraphQLObjectType,
  type: GraphQLType,
  fieldNodes: FieldNode[],
  originPaths: string[],
  destinationPaths: string[],
  previousPath: ObjectPath
): string {
  const sourcePath = joinOriginPaths(originPaths);
  const isNonNull = isNonNullType(type);
  const innerType = isNonNull ? (type as any).ofType : type;

  // Optimization: replace the null→instanceof cascade with a single monomorphic
  // runtime call for leaf types. Avoids N separate GraphQLError call sites per
  // query and lets V8 optimize a single IC instead of one per field.
  if (
    isLeafType(innerType) &&
    !(
      context.options.disableLeafSerialization &&
      (innerType instanceof GraphQLEnumType || isSpecifiedScalarType(innerType))
    )
  ) {
    const dest = isNonNull ? GLOBAL_NULL_ERRORS_NAME : GLOBAL_ERRORS_NAME;
    const serializerName = getSerializerName(innerType.name);
    context.serializers[serializerName] = getSerializer(
      innerType,
      context.options.customSerializers[innerType.name]
    );
    const parentIndexes = getParentArgIndexes(context);
    const handlerBody = `${dest}.push(${createErrorObject(
      context,
      fieldNodes,
      previousPath,
      "message"
    )});`;
    const cachedHandler = context.leafErrHandlerCache.get(handlerBody);
    let errHandler: string;
    if (cachedHandler) {
      errHandler = cachedHandler;
    } else {
      errHandler = getHoistedFunctionName(
        context,
        `${innerType.name}${originPaths.join("")}SerializerErrorHandler`
      );
      context.hoistedFunctions.push(`
        function ${errHandler}(${GLOBAL_EXECUTION_CONTEXT}, message, ${parentIndexes}) {
        ${handlerBody}}
      `);
      context.leafErrHandlerCache.set(handlerBody, errHandler);
    }
    const locs = JSON.stringify(computeLocations(fieldNodes));
    const path = serializeResponsePathAsArray(context, previousPath, true);
    const basePath = context.runtimePathVar ?? "undefined";
    const capStack = context.options.disablingCapturingStackErrors
      ? "true"
      : "false";
    const serializerRef = `${GLOBAL_EXECUTION_CONTEXT}.serializers.${serializerName}`;
    const extraIndexes = parentIndexes ? `, ${parentIndexes}` : "";
    if (isNonNull) {
      const nullMsg = JSON.stringify(
        `Cannot return null for non-nullable field ${
          parentType.name
        }.${getFieldNodesName(fieldNodes)}.`
      );
      return `${GLOBAL_RUNTIME_NAME}.checkNonNullLeaf(${GLOBAL_EXECUTION_CONTEXT}, ${sourcePath}, ${dest}, ${nullMsg}, ${locs}, ${basePath}, ${path}, ${capStack}, ${serializerRef}, ${errHandler}${extraIndexes})`;
    } else {
      return `${GLOBAL_RUNTIME_NAME}.checkNullableLeaf(${GLOBAL_EXECUTION_CONTEXT}, ${sourcePath}, ${dest}, ${locs}, ${basePath}, ${path}, ${capStack}, ${serializerRef}, ${errHandler}${extraIndexes})`;
    }
  }

  let body = `${sourcePath} == null ? `;
  let errorDestination;
  if (isNonNullType(type)) {
    type = (type as any).ofType;
    const nullErrorStr = JSON.stringify(
      `Cannot return null for non-nullable field ${
        parentType.name
      }.${getFieldNodesName(fieldNodes)}.`
    );
    body += `(${GLOBAL_NULL_ERRORS_NAME}.push(${createErrorObject(
      context,
      fieldNodes,
      previousPath,
      nullErrorStr
    )}), null) :`;
    errorDestination = GLOBAL_NULL_ERRORS_NAME;
  } else {
    body += "null : ";
    errorDestination = GLOBAL_ERRORS_NAME;
  }
  body += "(";
  // value can be an error obj
  const errorPath = `${sourcePath}.message != null ? ${sourcePath}.message : ${sourcePath}`;
  body += `${sourcePath} instanceof Error ? (${errorDestination}.push(${createErrorObject(
    context,
    fieldNodes,
    previousPath,
    errorPath,
    sourcePath
  )}), null) : `;

  if (isLeafType(type)) {
    body += compileLeafType(
      context,
      type,
      originPaths,
      fieldNodes,
      previousPath,
      errorDestination
    );
  } else if (isObjectType(type)) {
    const fieldMap = collectSubfields(context, type, fieldNodes, previousPath);
    body += compileObjectType(
      context,
      type,
      fieldNodes,
      originPaths,
      destinationPaths,
      previousPath,
      errorDestination,
      fieldMap,
      false
    );
  } else if (isAbstractType(type)) {
    body += compileAbstractType(
      context,
      parentType,
      type,
      fieldNodes,
      originPaths,
      previousPath,
      errorDestination
    );
  } else if (isListType(type)) {
    body += compileListType(
      context,
      parentType,
      type,
      fieldNodes,
      originPaths,
      previousPath,
      errorDestination
    );
  } else {
    /* istanbul ignore next */
    throw new Error(`unsupported type: ${type.toString()}`);
  }
  body += ")";
  return body;
}

function compileLeafType(
  context: CompilationContext,
  type: GraphQLLeafType,
  originPaths: string[],
  fieldNodes: FieldNode[],
  previousPath: ObjectPath,
  errorDestination: string
) {
  let body = "";
  if (
    context.options.disableLeafSerialization &&
    (type instanceof GraphQLEnumType || isSpecifiedScalarType(type))
  ) {
    body += `${joinOriginPaths(originPaths)}`;
  } else {
    const serializerName = getSerializerName(type.name);
    context.serializers[serializerName] = getSerializer(
      type,
      context.options.customSerializers[type.name]
    );
    const parentIndexes = getParentArgIndexes(context);
    const serializerErrorHandler = getHoistedFunctionName(
      context,
      `${type.name}${originPaths.join("")}SerializerErrorHandler`
    );
    context.hoistedFunctions.push(`
    function ${serializerErrorHandler}(${GLOBAL_EXECUTION_CONTEXT}, message, ${parentIndexes}) {
    ${errorDestination}.push(${createErrorObject(
      context,
      fieldNodes,
      previousPath,
      "message"
    )});}
    `);
    body += `${GLOBAL_EXECUTION_CONTEXT}.serializers.${serializerName}(${GLOBAL_EXECUTION_CONTEXT}, ${joinOriginPaths(
      originPaths
    )}, ${serializerErrorHandler}, ${parentIndexes})`;
  }
  return body;
}

/**
 * Compile a node of object type.
 * @param {CompilationContext} context
 * @param {GraphQLObjectType} type type of the node
 * @param fieldNodes fieldNodes array with the nodes references
 * @param originPaths originPaths path in the parent object from where to fetch results
 * @param destinationPaths path in the where to write the result
 * @param responsePath response path until this node
 * @param errorDestination Path for error array
 * @param fieldMap map of fields to fieldNodes array with the nodes references
 * @param alwaysDefer used to force the field to be resolved with a resolver ala graphql-js
 * @returns {string}
 */
function compileObjectType(
  context: CompilationContext,
  type: GraphQLObjectType,
  fieldNodes: JitFieldNode[],
  originPaths: string[],
  destinationPaths: string[],
  responsePath: ObjectPath | undefined,
  errorDestination: string,
  fieldMap: FieldsAndNodes,
  alwaysDefer: boolean
): string {
  // trivialTypeNameVar applies only to __typename of this (current) type.
  // Clear it on context so nested field compilations and deferred resolver
  // handler sub-contexts don't reference finalType outside its switch scope.
  const trivialTypeNameVar = context.trivialTypeNameVar;
  context.trivialTypeNameVar = undefined;

  const body = genFn();

  // Begin object compilation paren
  body("(");
  if (typeof type.isTypeOf === "function" && !alwaysDefer) {
    context.isTypeOfs[type.name + "IsTypeOf"] = type.isTypeOf;
    body(
      `!${GLOBAL_EXECUTION_CONTEXT}.isTypeOfs["${
        type.name
      }IsTypeOf"](${joinOriginPaths(
        originPaths
      )}) ? (${errorDestination}.push(${createErrorObject(
        context,
        fieldNodes,
        responsePath as any,
        `\`Expected value of type "${
          type.name
        }" but got: $\{${GLOBAL_INSPECT_NAME}(${joinOriginPaths(
          originPaths
        )})}.\``
      )}), null) :`
    );
  }

  // object start
  body("{");

  for (const name of Object.keys(fieldMap)) {
    const fieldNodes = fieldMap[name];
    const field = resolveFieldDef(context, type, fieldNodes);
    if (!field) {
      // Field is invalid, should have been caught in validation
      // but the error is swallowed for compatibility reasons.
      continue;
    }

    // Key of the object
    // `name` is the field name or an alias supplied by the user
    body(`"${name}": `);

    /**
     * Value of the object
     *
     * The combined condition for whether a field should be included
     * in the object.
     *
     * Here, the logical operation is `||` because every fieldNode
     * is at the same level in the tree, if at least "one of" the nodes
     * is included, then the field is included.
     *
     * For example,
     *
     * ```graphql
     * {
     *   foo @skip(if: $c1)
     *   ... { foo @skip(if: $c2) }
     * }
     * ```
     *
     * The logic for `foo` becomes -
     *
     * `compilationFor($c1) || compilationFor($c2)`
     */
    const serializedResponsePath = joinSkipIncludePath(
      context.skipIncludePrefix ?? "",
      joinSkipIncludePath(serializeObjectPathForSkipInclude(responsePath), name)
    );

    const fieldConditionsList = (
      context.options.useExperimentalPathBasedSkipInclude
        ? fieldNodes.map(
            (it) => it.__internalShouldIncludePath?.[serializedResponsePath]
          )
        : fieldNodes.map((it) => it.__internalShouldInclude)
    ).filter(isNotNull);

    let fieldCondition = fieldConditionsList
      .map((it) => {
        if (it.length > 0) {
          return `(${it.join(" && ")})`;
        }
        // default: if there are no conditions, it means that the field
        // is always included in the path
        return "true";
      })
      .filter(isNotNull)
      .join(" || ");

    // if it's an empty string, it means that the field is always included
    if (!fieldCondition) {
      // if there are no conditions, it means that the field
      // is always included in the path
      fieldCondition = "true";
    }

    const alwaysIncluded = fieldCondition
      .split(" || ")
      .every((p) => p === "true");

    if (!alwaysIncluded) {
      body(`(${fieldCondition})`);
    }

    // Inline __typename
    // No need to call a resolver for typename
    if (field === TypeNameMetaFieldDef) {
      const typenameValue = trivialTypeNameVar ?? `"${type.name}"`;
      body(
        alwaysIncluded ? `${typenameValue},` : `? ${typenameValue} : undefined,`
      );
      continue;
    }

    let resolver = field.resolve;
    if (!resolver && alwaysDefer) {
      const fieldName = field.name;
      resolver = (parent) => parent && parent[fieldName];
    }
    if (resolver) {
      context.deferred.push({
        name,
        responsePath: addPath(responsePath, name),
        originPaths,
        originPathsFormatted: joinOriginPaths(originPaths),
        destinationPaths,
        parentType: type,
        fieldName: field.name,
        jsFieldName: getJsFieldName(field.name),
        fieldType: field.type,
        fieldNodes,
        args: getArgumentDefs(field, fieldNodes[0])
      });
      context.resolvers[getResolverName(type.name, field.name)] = resolver;
      const idx = context.deferred.length - 1;
      if (alwaysIncluded) {
        body(`(${SAFETY_CHECK_PREFIX}${idx} = true, null)`);
      } else {
        body(
          `? (${SAFETY_CHECK_PREFIX}${idx} = true, null) : (${SAFETY_CHECK_PREFIX}${idx} = false, undefined)`
        );
      }
    } else {
      const compiledFieldType = compileType(
        context,
        type,
        field.type,
        fieldNodes,
        originPaths.concat(field.name),
        destinationPaths.concat(name),
        addPath(responsePath, name)
      );
      if (alwaysIncluded) {
        body(compiledFieldType);
      } else {
        body(`? ${compiledFieldType} : undefined`);
      }
    }
    // End object property
    body(",");
  }

  // End object
  body("}");
  // End object compilation paren
  body(")");

  return body.toString();
}

function selectionSetHasAbstractType(
  context: CompilationContext,
  objectType: GraphQLObjectType,
  selectionSet: SelectionSetNode | undefined,
  visitedFragments: Set<string>
): boolean {
  if (!selectionSet) {
    return false;
  }
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      const fieldDef = resolveFieldDef(context, objectType, [selection]);
      if (!fieldDef) {
        continue;
      }
      const namedType = getNamedType(fieldDef.type);
      if (isAbstractType(namedType)) {
        return true;
      }
      if (
        isObjectType(namedType) &&
        selectionSetHasAbstractType(
          context,
          namedType,
          selection.selectionSet,
          new Set()
        )
      ) {
        return true;
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      if (
        selectionSetHasAbstractType(
          context,
          objectType,
          selection.selectionSet,
          visitedFragments
        )
      ) {
        return true;
      }
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const fragName = selection.name.value;
      if (visitedFragments.has(fragName)) {
        continue;
      }
      visitedFragments.add(fragName);
      const frag = context.fragments[fragName];
      if (
        frag &&
        selectionSetHasAbstractType(
          context,
          objectType,
          frag.selectionSet,
          visitedFragments
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasNestedAbstractType(
  context: CompilationContext,
  type: GraphQLObjectType | GraphQLAbstractType,
  fieldNodes: FieldNode[]
): boolean {
  const key = `${type.name}|${fieldNodes
    .map((n) => getFieldNodeId(context, n))
    .join(",")}`;
  const cached = context.nestedAbstractCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  context.nestedAbstractCache.set(key, false);
  const objectTypes = isAbstractType(type)
    ? context.schema.getPossibleTypes(type)
    : [type];
  for (const objectType of objectTypes) {
    for (const fieldNode of fieldNodes) {
      if (
        selectionSetHasAbstractType(
          context,
          objectType,
          fieldNode.selectionSet,
          new Set()
        )
      ) {
        context.nestedAbstractCache.set(key, true);
        return true;
      }
    }
  }
  return false;
}

function getFieldNodesSkipIncludeKey(
  context: CompilationContext,
  fieldNodes: JitFieldNode[],
  skipIncludePrefix: string
): string {
  if (context.options.useExperimentalPathBasedSkipInclude) {
    return (
      skipIncludePrefix +
      "|" +
      fieldNodes
        .map(
          (n) =>
            `${getFieldNodeId(context, n)}:${(
              n.__internalShouldIncludePath?.[skipIncludePrefix] ?? []
            ).join("&&")}`
        )
        .join(",")
    );
  }
  return fieldNodes
    .map(
      (n) =>
        `${getFieldNodeId(context, n)}:${(n.__internalShouldInclude ?? []).join(
          "&&"
        )}`
    )
    .join(",");
}

function hoistAbstractConcreteHandler(
  context: CompilationContext,
  parentType: GraphQLObjectType,
  objectType: GraphQLObjectType,
  fieldNodes: FieldNode[],
  fieldNodesKey: string,
  errorDestination: string,
  skipIncludePrefix: string
): { fnName: string; needsPath: boolean } {
  const key = `${objectType.name}|${errorDestination}|${fieldNodesKey}`;
  const cached = context.abstractHandlers.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const fnName = getHoistedFunctionName(context, `__resolve${objectType.name}`);
  const usesRuntimePath = { value: false };
  const handlerContext: CompilationContext = {
    ...context,
    deferred: [],
    depth: -1,
    trivialTypeNameVar: undefined,
    runtimePathVar: "__path",
    usesRuntimePath,
    resolveInfoPrefix: `$${fnName}`,
    skipIncludePrefix
  };
  const object = compileType(
    handlerContext,
    parentType,
    objectType,
    fieldNodes,
    ["__val"],
    ["__concrete"],
    addPath(undefined, objectType.name, "meta")
  );
  const needsPath = usesRuntimePath.value;
  const params = needsPath
    ? `${GLOBAL_EXECUTION_CONTEXT}, __val, __path`
    : `${GLOBAL_EXECUTION_CONTEXT}, __val`;
  if (handlerContext.deferred.length === 0) {
    context.hoistedFunctions.push(`
      function ${fnName}(${params}) {
        return ${object};
      }
    `);
  } else {
    context.hoistedFunctions.push(`
      function ${fnName}(${params}) {
        ${generateUniqueDeclarations(handlerContext)}
        const __concrete = ${object};
        ${compileDeferredFields(handlerContext)}
        return __concrete;
      }
    `);
  }
  const entry = { fnName, needsPath };
  context.abstractHandlers.set(key, entry);
  return entry;
}

function compileAbstractType(
  context: CompilationContext,
  parentType: GraphQLObjectType,
  type: GraphQLAbstractType,
  fieldNodes: FieldNode[],
  originPaths: string[],
  previousPath: ObjectPath,
  errorDestination: string
): string {
  let resolveType: GraphQLTypeResolver<any, any>;
  if (type.resolveType) {
    resolveType = type.resolveType;
  } else {
    resolveType = (value: any, context: any, info: GraphQLResolveInfo) =>
      defaultResolveTypeFn(value, context, info, type);
  }
  const typeResolverName = getTypeResolverName(type.name);
  context.typeResolvers[typeResolverName] = resolveType;

  const finalTypeName = "finalType";
  let collectedTypes: string;

  if (
    context.runtimePathVar != null ||
    hasNestedAbstractType(context, type, fieldNodes)
  ) {
    const skipIncludePrefix = joinSkipIncludePath(
      context.skipIncludePrefix ?? "",
      serializeObjectPathForSkipInclude(previousPath)
    );
    const fieldNodesKey = getFieldNodesSkipIncludeKey(
      context,
      fieldNodes as JitFieldNode[],
      skipIncludePrefix
    );
    const sourceExpr = joinOriginPaths(originPaths);
    const cases: string[] = [];
    for (const objectType of context.schema.getPossibleTypes(type)) {
      const handler = hoistAbstractConcreteHandler(
        context,
        parentType,
        objectType,
        fieldNodes,
        fieldNodesKey,
        errorDestination,
        skipIncludePrefix
      );
      const pathArg = handler.needsPath
        ? `, ${serializeResponsePath(context, previousPath)}`
        : "";
      cases.push(
        `case "${objectType.name}": return ${handler.fnName}(${GLOBAL_EXECUTION_CONTEXT}, ${sourceExpr}${pathArg});`
      );
    }
    collectedTypes = cases.join("\n");
  } else {
    // Trivial types (no deferred resolvers) whose case bodies differ only in
    // the __typename literal are grouped into a single shared case that uses
    // the already computed finalType variable instead of a hardcoded string.
    const trivialGroups = new Map<string, string[]>();
    const nonTrivialCases: string[] = [];

    for (const objectType of context.schema.getPossibleTypes(type)) {
      const subContext = createSubCompilationContext(context);
      subContext.trivialTypeNameVar = finalTypeName;
      const object = compileType(
        subContext,
        parentType,
        objectType,
        fieldNodes,
        originPaths,
        ["__concrete"],
        addPath(previousPath, objectType.name, "meta")
      );
      if (subContext.deferred.length === 0) {
        // object was compiled with trivialTypeNameVar
        // group identical bodies to share a single case
        const group = trivialGroups.get(object) ?? [];
        group.push(objectType.name);
        trivialGroups.set(object, group);
      } else {
        nonTrivialCases.push(`case "${objectType.name}": {
          ${generateUniqueDeclarations(subContext)}
          const __concrete = ${object};
          ${compileDeferredFields(subContext)}
          return __concrete;
      }`);
      }
    }

    const trivialCases = Array.from(trivialGroups.entries()).map(
      ([sharedObj, typeNames]) => {
        const caseLabels = typeNames.map((n) => `case "${n}"`).join(": ");
        return `${caseLabels}: {
          const __concrete = ${sharedObj};
          return __concrete;
      }`;
      }
    );

    collectedTypes = [...nonTrivialCases, ...trivialCases].join("\n");
  }
  const nullTypeError = `"Runtime Object type is not a possible type for \\"${type.name}\\"."`;

  const notPossibleTypeError =
    // eslint-disable-next-line no-template-curly-in-string
    '`Runtime Object type "${nodeType}" is not a possible type for "' +
    type.name +
    '".`';
  const noTypeError = `${finalTypeName} ? ${notPossibleTypeError} : ${JSON.stringify(
    `Abstract type ${
      type.name
    } must resolve to an Object type at runtime for field ${
      parentType.name
    }.${getFieldNodesName(fieldNodes)}. Either the ${
      type.name
    } type should provide a "resolveType" function or each possible types should provide an "isTypeOf" function.`
  )}`;

  return `((nodeType, err) =>
  {
    if (err != null) {
      ${errorDestination}.push(${createErrorObject(
        context,
        fieldNodes,
        previousPath,
        "err.message != null ? err.message : err",
        "err"
      )});
      return null;
    }
    if (nodeType == null) {
      ${errorDestination}.push(${createErrorObject(
        context,
        fieldNodes,
        previousPath,
        nullTypeError
      )})
      return null;
    }
    const ${finalTypeName} = typeof nodeType === "string" ? nodeType : nodeType.name;
    switch(${finalTypeName}) {
      ${collectedTypes}
      default:
      ${errorDestination}.push(${createErrorObject(
        context,
        fieldNodes,
        previousPath,
        noTypeError
      )})
      return null;
    }
  })(
    ${GLOBAL_EXECUTION_CONTEXT}.typeResolvers.${typeResolverName}(${joinOriginPaths(
      originPaths
    )},
    ${GLOBAL_CONTEXT_NAME},
    ${getExecutionInfo(
      context,
      parentType,
      type,
      type.name,
      fieldNodes,
      previousPath
    )}))`;
}

/**
 * Compile a list transformation.
 *
 * @param {CompilationContext} context
 * @param {GraphQLObjectType} parentType type of the parent of object which contained this type
 * @param {GraphQLList<GraphQLType>} type list type being compiled
 * @param {FieldNode[]} fieldNodes
 * @param originalObjectPaths
 * @param {ObjectPath} responsePath
 * @param errorDestination
 * @returns {string} compiled list transformation
 */
function compileListType(
  context: CompilationContext,
  parentType: GraphQLObjectType,
  type: GraphQLList<GraphQLType>,
  fieldNodes: FieldNode[],
  originalObjectPaths: string[],
  responsePath: ObjectPath,
  errorDestination: string
) {
  const name = originalObjectPaths.join(".");
  const listContext = createSubCompilationContext(context);
  // context depth will be mutated, so we cache the current value.
  const newDepth = ++listContext.depth;
  const fieldType = type.ofType;
  const dataBody = compileType(
    listContext,
    parentType,
    fieldType,
    fieldNodes,
    ["__currentItem"],
    [`${GLOBAL_PARENT_NAME}[idx${newDepth}]`],
    addPath(responsePath, "idx" + newDepth, "variable")
  );

  const errorMessage = JSON.stringify(
    `Expected Iterable, but did not find one for field ${
      parentType.name
    }.${getFieldNodesName(fieldNodes)}.`
  );
  const errorCase = `(${errorDestination}.push(${createErrorObject(
    context,
    fieldNodes,
    responsePath,
    errorMessage
  )}), null)`;
  const executionError = createErrorObject(
    context,
    fieldNodes,
    addPath(responsePath, "idx" + newDepth, "variable"),
    "err.message != null ? err.message : err",
    "err"
  );
  const emptyError = createErrorObject(context, fieldNodes, responsePath, '""');
  const uniqueDeclarations = generateUniqueDeclarations(listContext);
  const deferredFields = compileDeferredFields(listContext);
  const itemHandler = getHoistedFunctionName(
    context,
    `${parentType.name}${originalObjectPaths.join("")}MapItemHandler`
  );
  const childIndexes = getParentArgIndexes(listContext);
  listContext.hoistedFunctions.push(`
  function ${itemHandler}(${GLOBAL_EXECUTION_CONTEXT}, ${GLOBAL_PARENT_NAME}, __currentItem, ${childIndexes}) {
    ${uniqueDeclarations}
    ${GLOBAL_PARENT_NAME}[idx${newDepth}] = ${dataBody};
    ${deferredFields}
  }
  `);
  const safeMapHandler = getHoistedFunctionName(
    context,
    `${parentType.name}${originalObjectPaths.join("")}MapHandler`
  );
  const parentIndexes = getParentArgIndexes(context);
  listContext.hoistedFunctions.push(`
  function ${safeMapHandler}(${GLOBAL_EXECUTION_CONTEXT}, __currentItem, idx${newDepth}, resultArray, ${parentIndexes}) {
    ${GLOBAL_RUNTIME_NAME}.handleListItemResult(${GLOBAL_EXECUTION_CONTEXT}, __currentItem,
      result => {
        ${itemHandler}(${GLOBAL_EXECUTION_CONTEXT}, resultArray, result, ${childIndexes});
      },
      err => {
        resultArray.push(null);
        if (err) {
          ${getErrorDestination(fieldType)}.push(${executionError});
        } else {
          ${getErrorDestination(fieldType)}.push(${emptyError});
        }
      }
    );
  }
  `);
  return `(typeof ${name} === "string" || typeof ${name}[Symbol.iterator] !== "function") ?  ${errorCase} :
  ${GLOBAL_SAFE_MAP_NAME}(${GLOBAL_EXECUTION_CONTEXT}, ${name}, ${safeMapHandler}, ${parentIndexes})`;
}

/**
 * Whether the value cannot be written into source as a literal: a bigint,
 * symbol, function, or any object other than a plain object, array or Date.
 */
function isUnserializable(value: any): boolean {
  switch (typeof value) {
    case "bigint":
    case "symbol":
    case "function":
      return true;
    case "object": {
      if (value === null) {
        return false;
      }
      const proto = Object.getPrototypeOf(value);
      if (Array.isArray(value)) {
        return proto !== Array.prototype;
      }
      if (value instanceof Date) {
        return proto !== Date.prototype;
      }
      return proto !== null && proto !== Object.prototype;
    }
    default:
      return false;
  }
}

/**
 * Serializes an argument value to a JS expression. Unserializable values are
 * stored via `hoist` and referenced from `context.literals`.
 */
function objectStringify(val: any, hoist: (value: any) => string): string {
  if (isUnserializable(val)) {
    return `${GLOBAL_EXECUTION_CONTEXT}.literals.${hoist(val)}`;
  }
  if (typeof val === "number") {
    // JSON.stringify would turn NaN/Infinity into null
    return Number.isFinite(val) ? JSON.stringify(val) : String(val);
  }
  if (val === undefined) {
    return "undefined";
  }
  if (val === null || typeof val !== "object") {
    return JSON.stringify(val);
  }
  if (val instanceof Date) {
    return `new Date(${val.getTime()})`;
  }
  if (Array.isArray(val)) {
    const items = [];
    for (let i = 0; i < val.length; ++i) {
      items.push(i in val ? objectStringify(val[i], hoist) : "null");
    }
    return `[${items.join(",")}]`;
  }
  const props = [];
  for (const key of Object.keys(val)) {
    if (val[key] === undefined) {
      continue;
    }
    // a computed key stops "__proto__" from setting the prototype
    const name = JSON.stringify(key);
    props.push(
      `${key === "__proto__" ? `[${name}]` : name}:${objectStringify(
        val[key],
        hoist
      )}`
    );
  }
  return `{${props.join(",")}}`;
}

/**
 * Calculates a GraphQLResolveInfo object for the resolver calls.
 *
 * if the resolver does not use, it returns null.
 * @param {CompilationContext} context compilation context to submit the resolveInfoResolver
 * @param parentType
 * @param fieldType
 * @param fieldName
 * @param fieldNodes
 * @param responsePath
 * @returns {string} a call to the resolve info creator or "{}" if unused
 */
function getExecutionInfo(
  context: CompilationContext,
  parentType: GraphQLObjectType,
  fieldType: GraphQLOutputType,
  fieldName: string,
  fieldNodes: FieldNode[],
  responsePath: ObjectPath
) {
  const resolveInfoName = createResolveInfoName(context, responsePath);
  const { schema, fragments, operation } = context;

  context.resolveInfos[resolveInfoName] = createResolveInfoThunk(
    {
      schema,
      fragments,
      operation,
      parentType,
      fieldName,
      fieldType,
      fieldNodes
    },
    context.options.resolverInfoEnricher
  );
  return `${GLOBAL_EXECUTION_CONTEXT}.resolveInfos.${resolveInfoName}(${GLOBAL_ROOT_NAME}, ${GLOBAL_VARIABLES_NAME}, ${serializeResponsePath(
    context,
    responsePath
  )})`;
}

function getArgumentsName(prefixName: string) {
  return `${prefixName}Args`;
}

function getValidArgumentsVarName(prefixName: string) {
  return `${prefixName}ValidArgs`;
}

function objectPath(topLevel: string, path?: ObjectPath) {
  if (!path) {
    return topLevel;
  }
  let objectPath = topLevel;
  const flattened = flattenPath(path);
  for (const section of flattened) {
    if (section.type === "literal") {
      objectPath += `["${section.key}"]`;
    } else {
      /* istanbul ignore next */
      throw new Error("should only have received literal paths");
    }
  }
  return objectPath;
}

/**
 * Returns a static object with the all the arguments needed for the resolver
 * @param context
 * @param {Arguments} args
 * @param topLevelArg name of the toplevel
 * @param validArgs
 * @param returnType
 * @param path
 * @returns {string}
 */
function compileArguments(
  context: CompilationContext,
  args: Arguments,
  topLevelArg: string,
  validArgs: string,
  returnType: GraphQLOutputType,
  path: ObjectPath
): string {
  // default to assuming arguments are valid
  let body = `
  let ${validArgs} = true;
  const ${topLevelArg} = ${objectStringify(args.values, (value) => {
    const key = `literal${Object.keys(context.literals).length}`;
    context.literals[key] = value;
    return key;
  })};
  `;
  const errorDestination = getErrorDestination(returnType);
  for (const variable of args.missing) {
    const varName = variable.valueNode.name.value;
    assertValidName(varName, "variable name");
    body += `if (Object.prototype.hasOwnProperty.call(${GLOBAL_VARIABLES_NAME}, "${varName}")) {`;
    if (variable.argument && isNonNullType(variable.argument.definition.type)) {
      const message = `'Argument "${
        variable.argument.definition.name
      }" of non-null type "${variable.argument.definition.type.toString()}" must not be null.'`;
      body += `if (${GLOBAL_VARIABLES_NAME}['${
        variable.valueNode.name.value
      }'] == null) {
      ${errorDestination}.push(${createErrorObject(
        context,
        [variable.argument.node.value],
        path,
        message
      )});
      ${validArgs} = false;
      }`;
    }
    body += `
    ${objectPath(topLevelArg, variable.path)} = ${GLOBAL_VARIABLES_NAME}['${
      variable.valueNode.name.value
    }'];
    }`;
    // If there is no default value and no variable input
    // throw a field error
    if (
      variable.argument &&
      isNonNullType(variable.argument.definition.type) &&
      variable.argument.definition.defaultValue === undefined
    ) {
      const message = `'Argument "${
        variable.argument.definition.name
      }" of required type "${variable.argument.definition.type.toString()}" was provided the variable "$${varName}" which was not provided a runtime value.'`;
      body += ` else {
      ${errorDestination}.push(${createErrorObject(
        context,
        [variable.argument.node.value],
        path,
        message
      )});
      ${validArgs} = false;
        }`;
    }
  }
  return body;
}

/**
 *  Safety checks for resolver execution is done via side effects every time a resolver function
 *  is encountered.
 *
 *  This function generates the declarations, so the side effect is valid code.
 *
 * @param {CompilationContext} context compilation context
 * @param {boolean} defaultValue usually false, meant to be true at the top level
 * @returns {string} a list of declarations eg: var __validNode0 = false;\nvar __validNode1 = false;
 */
function generateUniqueDeclarations(
  context: CompilationContext,
  defaultValue = false
) {
  return context.deferred
    .map(
      (_, idx) => `
        let ${SAFETY_CHECK_PREFIX}${idx} = ${defaultValue};
      `
    )
    .join("\n");
}

function createSubCompilationContext(
  context: CompilationContext
): CompilationContext {
  return { ...context, deferred: [] };
}

export function isPromise(value: any): value is Promise<any> {
  return (
    value != null &&
    typeof value === "object" &&
    typeof value.then === "function"
  );
}

export function isPromiseInliner(value: string): string {
  return `${GLOBAL_RUNTIME_NAME}.isPromise(${value})`;
}

/**
 * Serializes the response path for an error response.
 *
 * @param {ObjectPath | undefined} path response path of a field
 * @returns {string} filtered serialization of the response path
 */
function serializeResponsePathAsArray(
  context: CompilationContext,
  path: ObjectPath,
  // only the part inside a shared handler, see jitRuntime.errorPath
  relative = false
) {
  const flattened = flattenPath(path);
  let src = "[";
  let hasSegments = false;
  for (let i = flattened.length - 1; i >= 0; i--) {
    // meta is only used for the function name
    if (flattened[i].type === "meta") {
      continue;
    }
    hasSegments = true;
    src +=
      flattened[i].type === "literal"
        ? `"${flattened[i].key}",`
        : `${flattened[i].key},`;
  }
  src += "]";
  if (context.runtimePathVar) {
    if (context.usesRuntimePath) {
      context.usesRuntimePath.value = true;
    }
    if (relative) {
      return src;
    }
    return hasSegments
      ? `${GLOBAL_RUNTIME_NAME}.pathToArray(${context.runtimePathVar}, ${src})`
      : `${GLOBAL_RUNTIME_NAME}.pathToArray(${context.runtimePathVar})`;
  }
  return src;
}

function getErrorDestination(type: GraphQLType): string {
  return isNonNullType(type) ? GLOBAL_NULL_ERRORS_NAME : GLOBAL_ERRORS_NAME;
}

// "$" is not part of the GraphQL name grammar, so the joined names of
// different paths cannot be equal.
function createResolveInfoName(context: CompilationContext, path: ObjectPath) {
  const base =
    flattenPath(path)
      .map((p) => p.key)
      .join("$") + "$Info";
  return context.resolveInfoPrefix
    ? `${context.resolveInfoPrefix}$${base}`
    : base;
}

/**
 * Serializes the response path for the resolve info function
 * @param {CompilationContext} context
 * @param {ObjectPath | undefined} path response path of a field
 * @returns {string} filtered serialization of the response path
 */
function serializeResponsePath(
  context: CompilationContext,
  path: ObjectPath | undefined
): string {
  if (!path) {
    if (context.runtimePathVar) {
      if (context.usesRuntimePath) {
        context.usesRuntimePath.value = true;
      }
      return context.runtimePathVar;
    }
    return "undefined";
  }
  if (path.type === "meta") {
    // meta is ignored while serializing for the resolve info functions
    return serializeResponsePath(context, path.prev);
  }
  const literalValue = `"${path.key}"`;
  return `{
    key:  ${path.type === "literal" ? literalValue : path.key},
    prev: ${serializeResponsePath(context, path.prev)}
  }`;
}

/**
 * Returned a bound serialization function of a scalar or enum
 * @param {GraphQLScalarType | GraphQLEnumType} scalar
 * @param customSerializer custom serializer
 * @returns {(v: any) => any} bound serializationFunction
 */
function getSerializer(
  scalar: GraphQLScalarType | GraphQLEnumType,
  customSerializer?: GraphQLScalarSerializer<any>
) {
  const { name } = scalar;
  const serialize = customSerializer || ((val: any) => scalar.serialize(val));
  return function leafSerializer(
    context: ExecutionContext,
    v: any,
    onError: (c: ExecutionContext, msg: string, ...idx: number[]) => void,
    ...idx: number[]
  ) {
    try {
      const value = serialize(v);
      if (isInvalid(value)) {
        onError(
          context,
          `Expected a value of type "${name}" but received: ${v}`,
          ...idx
        );
        return null;
      }
      return value;
    } catch (e: any) {
      onError(
        context,
        (e && e.message) ||
          `Expected a value of type "${name}" but received an Error`,
        ...idx
      );
      return null;
    }
  };
}

/**
 * Default abstract type resolver.
 *
 * It only handle sync type resolving.
 * @param value
 * @param contextValue
 * @param {GraphQLResolveInfo} info
 * @param {GraphQLAbstractType} abstractType
 * @returns {string}
 */
function defaultResolveTypeFn(
  value: any,
  contextValue: any,
  info: GraphQLResolveInfo,
  abstractType: GraphQLAbstractType
): string {
  // First, look for `__typename`.
  if (
    value != null &&
    typeof value === "object" &&
    typeof value.__typename === "string"
  ) {
    return value.__typename;
  }

  // Otherwise, test each possible type.
  const possibleTypes = info.schema.getPossibleTypes(abstractType);
  for (const type of possibleTypes) {
    if (type.isTypeOf) {
      const isTypeOfResult = type.isTypeOf(value, contextValue, info);

      if (isPromise(isTypeOfResult)) {
        throw new Error(
          `Promises are not supported for resolving type of ${value}`
        );
      } else if (isTypeOfResult) {
        return type.name;
      }
    }
  }

  throw new Error(
    `Could not resolve the object type in possible types of ${abstractType.name} for the value: ` +
      inspect(value)
  );
}

/**
 * Constructs a ExecutionContext object from the arguments passed to
 * execute, which we will pass throughout the other execution methods.
 *
 * Throws a GraphQLError if a valid execution context cannot be created.
 */
export function buildCompilationContext(
  schema: GraphQLSchema,
  document: DocumentNode,
  options: CompilerOptions,
  operationName?: string
): CompilationContext {
  const errors: GraphQLError[] = [];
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
    rootValue: null,
    contextValue: null,
    operation,
    options,
    resolvers: {},
    serializers: {},
    typeResolvers: {},
    isTypeOfs: {},
    resolveInfos: {},
    literals: {},
    hoistedFunctions: [],
    hoistedFunctionNames: new Map(),
    leafErrHandlerCache: new Map(),
    abstractHandlers: new Map(),
    nodeIds: new WeakMap(),
    nodeIdCount: { value: 0 },
    nestedAbstractCache: new Map(),
    deferred: [],
    depth: -1,
    variableValues: {},
    errors
  } as unknown as CompilationContext;
}

function getFieldNodesName(nodes: FieldNode[]) {
  return nodes.length > 1
    ? "(" + nodes.map(({ name }) => name.value).join(",") + ")"
    : nodes[0].name.value;
}

function getHoistedFunctionName(context: CompilationContext, name: string) {
  const count = context.hoistedFunctionNames.get(name);
  if (count === undefined) {
    context.hoistedFunctionNames.set(name, 0);
    return name;
  }
  context.hoistedFunctionNames.set(name, count + 1);
  // "$" is not part of the GraphQL name grammar, so a numbered name cannot
  // be equal to the name built from another type or field name.
  return `${name}$${count + 1}`;
}

function createErrorObject(
  context: CompilationContext,
  nodes: ASTNode[],
  path: ObjectPath,
  message: string,
  originalError?: string
): string {
  return `new ${GRAPHQL_ERROR}(${message},
    ${JSON.stringify(computeLocations(nodes))},
      ${serializeResponsePathAsArray(context, path)},
      ${originalError || "undefined"},
      ${context.options.disablingCapturingStackErrors ? "true" : "false"})`;
}

function getResolverName(parentName: string, name: string) {
  return parentName + "$" + name + "$Resolver";
}

function getTypeResolverName(name: string) {
  return name + "TypeResolver";
}

function getSerializerName(name: string) {
  return name + "Serializer";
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

/**
 * Returns true if a value is undefined, or NaN.
 */
function isInvalid(value: any): boolean {
  // eslint-disable-next-line no-self-compare
  return value === undefined || value !== value;
}

function getParentArgIndexes(context: CompilationContext) {
  let args = context.runtimePathVar ? context.runtimePathVar : "";
  for (let i = 0; i <= context.depth; ++i) {
    if (args.length > 0) {
      args += ", ";
    }
    args += `idx${i}`;
  }
  return args;
}

function getJsFieldName(fieldName: string) {
  return `${LOCAL_JS_FIELD_NAME_PREFIX}${fieldName}`;
}

export function isAsyncIterable<T = unknown>(
  val: unknown
): val is AsyncIterableIterator<T> {
  return typeof Object(val)[Symbol.asyncIterator] === "function";
}

function compileSubscriptionOperation(
  context: CompilationContext,
  type: GraphQLObjectType,
  fieldMap: FieldsAndNodes,
  queryFn: CompiledQuery["query"]
) {
  const fieldNodes = Object.values(fieldMap)[0];
  const fieldNode = fieldNodes[0];
  const fieldName = fieldNode.name.value;

  const field = resolveFieldDef(context, type, fieldNodes);

  if (!field) {
    throw new GraphQLError(
      `The subscription field "${fieldName}" is not defined.`,
      getGraphQLErrorOptions(fieldNodes)
    );
  }

  const responsePath = addPath(undefined, fieldName);
  const resolveInfoName = createResolveInfoName(context, responsePath);

  const subscriber = field.subscribe;

  async function executeSubscription(executionContext: ExecutionContext) {
    const resolveInfo = executionContext.resolveInfos[resolveInfoName](
      executionContext.rootValue,
      executionContext.variables,
      responsePath
    );

    try {
      const eventStream = await subscriber?.(
        executionContext.rootValue,
        executionContext.variables,
        executionContext.context,
        resolveInfo
      );
      if (eventStream instanceof Error) {
        throw eventStream;
      }
      return eventStream;
    } catch (error) {
      throw locatedError(
        error,
        resolveInfo.fieldNodes,
        pathToArray(resolveInfo.path)
      );
    }
  }

  async function createSourceEventStream(executionContext: ExecutionContext) {
    try {
      const eventStream = await executeSubscription(executionContext);

      // Assert field returned an event stream, otherwise yield an error.
      if (!isAsyncIterable(eventStream)) {
        throw new Error(
          "Subscription field must return Async Iterable. " +
            `Received: ${inspect(eventStream)}.`
        );
      }

      return eventStream;
    } catch (error) {
      // If it is a GraphQLError, report it as an ExecutionResult, containing only errors and no data.
      // Otherwise treat the error as a system-class error and re-throw it.
      if (error instanceof GraphQLError) {
        return { errors: [error] };
      }
      throw error;
    }
  }

  return async function subscribe(executionContext: ExecutionContext) {
    const resultOrStream = await createSourceEventStream(executionContext);

    if (!isAsyncIterable(resultOrStream)) {
      return resultOrStream;
    }

    // For each payload yielded from a subscription, map it over the normal
    // GraphQL `execute` function, with `payload` as the rootValue.
    // This implements the "MapSourceToResponseEvent" algorithm described in
    // the GraphQL specification. The `execute` function provides the
    // "ExecuteSubscriptionEvent" algorithm, as it is nearly identical to the
    // "ExecuteQuery" algorithm, for which `execute` is also used.
    // We use our `query` function in place of `execute`
    const mapSourceToResponse = (payload: any) =>
      queryFn(payload, executionContext.context, executionContext.variables);

    return mapAsyncIterator(resultOrStream, mapSourceToResponse);
  };
}

function createBoundSubscribe(
  compilationContext: CompilationContext,
  document: DocumentNode,
  func: (
    context: ExecutionContext
  ) => Promise<AsyncIterableIterator<ExecutionResult> | ExecutionResult>,
  getVariableValues: (inputs: { [key: string]: any }) => CoercedVariableValues,
  operationName: string | undefined
): CompiledQuery["subscribe"] {
  const {
    resolvers,
    typeResolvers,
    isTypeOfs,
    serializers,
    resolveInfos,
    literals
  } = compilationContext;
  const trimmer = createNullTrimmer(compilationContext);
  const fnName = operationName || "subscribe";

  const ret = {
    async [fnName](
      rootValue: any,
      context: any,
      variables: Maybe<{ [key: string]: any }>
    ): Promise<AsyncIterableIterator<ExecutionResult> | ExecutionResult> {
      // this can be shared across in a batch request
      const parsedVariables = getVariableValues(variables || {});

      // Return early errors if variable coercing failed.
      if (failToParseVariables(parsedVariables)) {
        return { errors: parsedVariables.errors };
      }

      const executionContext: ExecutionContext = {
        rootValue,
        context,
        variables: parsedVariables.coerced,
        inspect,
        GraphQLError: GraphqlJitError,
        resolvers,
        typeResolvers,
        isTypeOfs,
        serializers,
        resolveInfos,
        literals,
        trimmer,
        rt: jitRuntime,
        promiseCounter: 0,
        nullErrors: [],
        errors: [],
        data: {}
      };

      // eslint-disable-next-line no-useless-call
      return func.call(null, executionContext);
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

  async function mapResult(
    result: IteratorResult<T, R>
  ): Promise<IteratorResult<U, R>> {
    if (result.done) {
      return result;
    }

    try {
      return { value: await callback(result.value), done: false };
    } catch (error) {
      if (typeof iterator.return === "function") {
        try {
          await iterator.return();
        } catch (e) {
          /* ignore error */
        }
      }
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
      return typeof iterator.throw === "function"
        ? mapResult(await iterator.throw(error))
        : Promise.reject(error);
    },
    [Symbol.asyncIterator]() {
      return this;
    }
  };
}

function joinOriginPaths(originPaths: string[]) {
  return originPaths.join(".");
}

function isNotNull<T>(it: T): it is Exclude<T, null | undefined> {
  return it != null;
}
