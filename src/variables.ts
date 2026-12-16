import {
  type ConstValueNode,
  GraphQLBoolean,
  GraphQLError,
  GraphQLFloat,
  GraphQLID,
  type GraphQLInputObjectType,
  type GraphQLInputType,
  GraphQLInt,
  getNamedType,
  GraphQLSchema,
  GraphQLString,
  isEnumType,
  isInputObjectType,
  isInputType,
  isListType,
  isNonNullType,
  isScalarType,
  print,
  type OperationDefinitionNode,
  typeFromAST,
  type VariableDefinitionNode
} from "graphql";
import { computeLocations } from "./ast.js";
import { planInputCopy, planInputValue } from "./compile-input.js";
import type {
  CoercerProgram,
  DefaultPlan,
  InputObjectParser,
  InputPlan,
  VarPlan
} from "./ir/coercer-plan.js";
import { compileWasmCoercer, loadWasm } from "./ir/wasm-backend.js";
import { coercionRuntime } from "./variable-runtime.js";
import { GraphQLError as GraphQLJITError } from "./error.js";
import {
  coerceConstLiteral,
  coerceInputValue,
  getDefaultValue,
  getGraphQLErrorOptions,
  hasDefaultValue
} from "./compat.js";
import { assertValidName } from "./validation.js";
import {
  formatDebugVariableCoercer,
  type CompilerDebugOptions
} from "./debug.js";

const nativeFunction = Function;
let emptyCoercer:
  | { wasm: ReturnType<typeof loadWasm>; factory: CoercerFactory }
  | undefined;

interface FailedVariableCoercion {
  errors: ReadonlyArray<GraphQLError>;
}

interface VariableValues {
  coerced: { [key: string]: any };
}

export type CoercedVariableValues = FailedVariableCoercion | VariableValues;

type Coercer = (inputs: { [key: string]: any }) => CoercedVariableValues;
type CoercerFactory = (
  runtime: typeof coercionRuntime,
  deps: unknown[]
) => Coercer;

export function failToParseVariables(x: any): x is FailedVariableCoercion {
  return x.errors;
}

interface CompilationContext {
  dependencies: unknown[];
  namedDeps: Map<GraphQLInputType, number>;
  parserIds: Map<GraphQLInputObjectType, number>;
  parsers: InputObjectParser[];
}

/** What the compiler produced for the variable coercer, filled in debug mode. */
export interface VariableCompilationDebugOutput {
  /** The coercer program built in JS. */
  ir?: CoercerProgram;
  /** The bytes of `ir` sent to the WASM compiler. */
  irwire?: Uint8Array;
  /** The generated source, after any `formatSourceCode`. */
  compilation?: string;
}

interface VariableCompilationDebugOptions {
  compilerOptions: CompilerDebugOptions;
  operation: OperationDefinitionNode;
  output?: VariableCompilationDebugOutput;
}

function createCoercerFactory(source: string): CoercerFactory {
  // eslint-disable-next-line no-new-func
  return new Function("rt", "deps", source) as CoercerFactory;
}

export function compileVariableParsing(
  schema: GraphQLSchema,
  varDefNodes: ReadonlyArray<VariableDefinitionNode>,
  debug?: VariableCompilationDebugOptions,
  wasm = loadWasm()
): Coercer {
  if (!debug && varDefNodes.length === 0 && Function === nativeFunction) {
    // An empty coercer has no schema, document or dependency values to bind.
    // Reuse its factory, not the result: each compile still creates a coercer.
    // Debug formatters and callers observing Function still get the normal path.
    if (emptyCoercer?.wasm !== wasm) {
      const ir: CoercerProgram = {
        variables: [],
        parsers: [],
        dependencyCount: 0
      };
      emptyCoercer = {
        wasm,
        factory: createCoercerFactory(
          compileWasmCoercer(ir, wasm, false).source
        )
      };
    }
    return emptyCoercer.factory(coercionRuntime, []);
  }
  const errors = [];
  const context: CompilationContext = {
    dependencies: [],
    namedDeps: new Map(),
    parserIds: new Map(),
    parsers: []
  };

  const variables: VarPlan[] = [];
  for (let i = 0; i < varDefNodes.length; i++) {
    const varDefNode = varDefNodes[i];
    const varName = varDefNode.variable.name.value;
    assertValidName(varName, "variable name");
    const varType = typeFromAST(schema, varDefNode.type as any);
    if (!varType || !isInputType(varType)) {
      // Must use input types for variables. This should be caught during
      // validation, however is checked again here for safety.
      errors.push(
        new (GraphQLJITError as any)(
          `Variable "$${varName}" expected value of type ` +
            `"${
              varType || print(varDefNode.type)
            }" which cannot be used as an input type.`,
          computeLocations([varDefNode.type])
        )
      );
      continue;
    }

    const location = computeLocations([varDefNode]);
    const literal = varDefNode.defaultValue;
    variables.push({
      name: varName,
      location,
      ownKeyOnly: varName in Object.prototype,
      plan: planInput(
        context,
        varType,
        literal === undefined
          ? undefined
          : coerceConstLiteral(literal, varType),
        literal
      )
    });
  }

  if (errors.length > 0) {
    throw errors;
  }

  const ir: CoercerProgram = {
    variables,
    parsers: context.parsers,
    dependencyCount: context.dependencies.length
  };
  const printed = compileWasmCoercer(ir, wasm, debug !== undefined);
  const source = debug
    ? formatDebugVariableCoercer(
        printed.source,
        debug.operation.name?.value,
        debug.compilerOptions
      )
    : printed.source;
  if (debug?.output) {
    debug.output.ir = ir;
    debug.output.irwire = printed.bytes;
    debug.output.compilation = source;
  }
  return createCoercerFactory(source)(coercionRuntime, context.dependencies);
}

function bindDependency(context: CompilationContext, value: unknown): number {
  return context.dependencies.push(value) - 1;
}

// Schema defaults can share opaque values. Variable literals are copied
// when possible and coerced again at execution time otherwise.
function planDefault(
  context: CompilationContext,
  type: GraphQLInputType,
  value: unknown,
  literal: ConstValueNode | undefined
): DefaultPlan {
  const bind = (value: unknown) => bindDependency(context, value);
  if (literal === undefined) {
    return { kind: "const", value: planInputValue(value, type, bind) };
  }
  const coerce = () => coerceConstLiteral(literal, type);
  const copy = planInputCopy(value, coerce(), type, bind);
  if (copy !== undefined) {
    return { kind: "const", value: copy };
  }
  return {
    kind: "recoerce",
    dep: bind(coerce),
    message: ` has invalid default value ${print(literal)}.`
  };
}

function planInput(
  context: CompilationContext,
  type: GraphQLInputType,
  defaultValue?: unknown,
  literal?: ConstValueNode
): InputPlan {
  assertValidName(getNamedType(type).name, "type name");
  const defaultPlan =
    defaultValue === undefined
      ? undefined
      : planDefault(context, type, defaultValue, literal);
  const nonNull = isNonNullType(type);
  return {
    nonNull,
    typeString: String(type),
    default: defaultPlan,
    value: planPresent(context, nonNull ? type.ofType : type)
  };
}

function planPresent(
  context: CompilationContext,
  type: GraphQLInputType
): InputPlan["value"] {
  if (isScalarType(type)) {
    switch (type.name) {
      case GraphQLID.name:
        return { kind: "builtin", scalar: "ID" };
      case GraphQLString.name:
        return { kind: "builtin", scalar: "String" };
      case GraphQLBoolean.name:
        return { kind: "builtin", scalar: "Boolean" };
      case GraphQLInt.name:
        return { kind: "builtin", scalar: "Int" };
      case GraphQLFloat.name:
        return { kind: "builtin", scalar: "Float" };
      default: {
        let dep = context.namedDeps.get(type);
        if (dep === undefined) {
          dep = bindDependency(context, (v: unknown) =>
            coerceInputValue(type, v)
          );
          context.namedDeps.set(type, dep);
        }
        return { kind: "custom", scalar: type.name, parse: dep };
      }
    }
  }
  if (isEnumType(type)) {
    let dep = context.namedDeps.get(type);
    if (dep === undefined) {
      dep = bindDependency(context, type.getValue.bind(type));
      context.namedDeps.set(type, dep);
    }
    return { kind: "enum", enum: type.name, getValue: dep };
  }
  if (isListType(type)) {
    return {
      kind: "list",
      item: planInput(context, type.ofType)
    };
  }
  if (isInputObjectType(type)) {
    return { kind: "object", parser: planObjectParser(context, type) };
  }
  /* istanbul ignore next */
  throw new Error(`unknown type: ${type}`);
}

function planObjectParser(
  context: CompilationContext,
  type: GraphQLInputObjectType
): number {
  const existing = context.parserIds.get(type);
  if (existing !== undefined) {
    return existing;
  }
  const fields = Object.values(type.getFields());
  if (fields.length === 0) {
    const nodes = type.astNode
      ? [type.astNode, ...type.extensionASTNodes]
      : type.extensionASTNodes;
    throw new GraphQLError(
      `Input Object type ${type.name} must define one or more fields.`,
      getGraphQLErrorOptions(nodes)
    );
  }
  const parser: InputObjectParser = {
    type: type.name,
    oneOf: type.isOneOf === true,
    fields: []
  };
  // Reserve the parser before visiting recursive fields.
  const id = context.parsers.push(parser) - 1;
  context.parserIds.set(type, id);
  for (const field of fields) {
    const defaultValue = hasDefaultValue(field)
      ? getDefaultValue(field)
      : undefined;
    parser.fields.push({
      name: field.name,
      plan: planInput(context, field.type, defaultValue)
    });
  }
  return id;
}
