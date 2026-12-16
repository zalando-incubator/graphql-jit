import {
  type FieldNode,
  type GraphQLAbstractType,
  GraphQLEnumType,
  GraphQLError,
  type GraphQLField,
  type GraphQLFieldResolver,
  type GraphQLIsTypeOfFn,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLResolveInfo,
  type GraphQLScalarSerializer,
  type GraphQLScalarType,
  type GraphQLType,
  type GraphQLTypeResolver,
  getNamedType,
  isAbstractType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  isSpecifiedScalarType,
  print,
  TypeNameMetaFieldDef,
  versionInfo
} from "graphql";
import {
  type Arguments,
  collectSubfields,
  computeLocations,
  type FieldsAndNodes,
  getArgumentDefs,
  getFieldNodeId,
  type ObjectPath,
  resolveFieldDef
} from "./ast.js";
import { coerceOutputValue, printInvalidArgument } from "./compat.js";
import { planInputValue, type ScalarLiteral } from "./compile-input.js";
import type { CompilationContext, ExecutionContext } from "./execution.js";
import createInspect from "./inspect.js";
import type {
  ArgRef,
  Args,
  AstField,
  Case,
  FieldId,
  FieldPlan,
  NodeId,
  ObjectValue,
  OperationPlan,
  ProcId,
  Procedure,
  Value
} from "./ir/plan.js";
import type { RuntimeTables } from "./ir/runtime-tables.js";
import { createRootNullChecker } from "./non-null.js";
import { createResolveInfoThunk } from "./resolve-info.js";
import {
  planFieldNodesCondition,
  getFieldNodesConditionKey
} from "./skip-include.js";
import { assertValidName } from "./validation.js";

export const inspect = createInspect();

// Only compiler-owned contexts hold the planner state.
export interface PlanContext extends CompilationContext {
  planning: Planning;
  // Planning a procedure: nested abstract values use procedures too.
  inProcedure: boolean;
}

// ---------------------------------------------------------------------------
// Plan: GraphQL operation + schema -> OperationPlan (src/ir/plan.ts).
//
// The walk below describes what the operation does and nothing about the
// generated code. The non-data values the plan refers to (resolvers,
// serializers, type resolvers, isTypeOf hooks, literal argument values and
// resolve-info thunks) stay in PlanEnv. Rust compiles the plan and returns
// descriptors for binding the live values to the executor.
//
// The walk keeps the legacy order (resolver fields are planned after the
// fields of their scope), so errors thrown while planning are the same.
// ---------------------------------------------------------------------------

type Serializer = ExecutionContext["serializers"][string];

/** Values outside the plan, keyed by field id or type name. */
export interface PlanEnv {
  resolvers: Map<FieldId, GraphQLFieldResolver<any, any, any>>;
  /** Field resolve-info thunks for field resolvers and type hooks. */
  infos: Map<FieldId, ResolveInfoThunk>;
  /** External argument values, in bind order. */
  literals: Map<FieldId, unknown[]>;
  serializers: Map<string, Serializer>;
  typeResolvers: Map<
    string,
    { resolve: GraphQLTypeResolver<any, any>; sync: boolean }
  >;
  isTypeOfs: Map<string, GraphQLIsTypeOfFn<any, any>>;
  /** Mutations: whether field errors null the whole response. */
  nullsResponse?: (errors: GraphQLError[]) => boolean;
}

export type ResolveInfoThunk = ReturnType<typeof createResolveInfoThunk>;

/** A resolver field waiting for the end of its scope. */
interface PendingField {
  field: FieldPlan;
  parentType: GraphQLObjectType;
  def: GraphQLField<any, any>;
  fieldNodes: FieldNode[];
  args?: Arguments;
}

/** Planner state, shared by reference with the procedure contexts. */
interface Planning {
  nodes: AstField[];
  nodeIds: Map<FieldNode, NodeId>;
  procedures: (Procedure | undefined)[];
  procedureKeys: Map<string, ProcId>;
  /** Unconsumed collections from the nested-abstract probe, before user hooks. */
  probedSelections?: WeakMap<
    FieldNode[],
    Map<GraphQLObjectType, FieldsAndNodes>
  >;
  nextFieldId: FieldId;
  env: PlanEnv;
}

/**
 * Plans the operation.
 *
 * Implements the "Evaluating operations" section of the spec. Every root
 * field is resolved, with a default resolver if it has none, for
 * consistency and protection for null root values.
 */
export function planOperation(
  context: PlanContext,
  type: GraphQLObjectType,
  fieldMap: FieldsAndNodes
): { plan: OperationPlan; env: PlanEnv } {
  const scope: PendingField[] = [];
  const fields = planFields(context, type, fieldMap, scope, true);
  const { planning } = context;
  if (context.operation.operation === "mutation") {
    planning.env.nullsResponse = createRootNullChecker(context);
  }
  planPendingFields(context, scope);
  return {
    plan: {
      operation: context.operation.operation,
      root: type.name,
      fields,
      procedures: planning.procedures as Procedure[],
      conditions: context.conditions,
      nodes: planning.nodes
    },
    env: planning.env
  };
}

function planNodes(context: PlanContext, fieldNodes: FieldNode[]): NodeId[] {
  const { nodes, nodeIds } = context.planning;
  return fieldNodes.map((node) => {
    let id = nodeIds.get(node);
    if (id === undefined) {
      id = nodes.length;
      const entry: AstField = { name: node.name.value };
      if (node.loc) {
        entry.line = node.loc.startToken.line;
        entry.column = node.loc.startToken.column;
      }
      nodes.push(entry);
      nodeIds.set(node, id);
    }
    return id;
  });
}

/** ExecuteSelectionSet: the fields of an object type, in CollectFields order. */
function planFields(
  context: PlanContext,
  type: GraphQLObjectType,
  fieldMap: FieldsAndNodes,
  scope: PendingField[],
  alwaysResolve: boolean
): FieldPlan[] {
  const fields: FieldPlan[] = [];
  for (const name of Object.keys(fieldMap)) {
    const fieldNodes = fieldMap[name];
    const def = resolveFieldDef(context, type, fieldNodes);
    if (!def) {
      // Field is invalid, should have been caught in validation
      // but the error is swallowed for compatibility reasons.
      continue;
    }
    const include = planFieldNodesCondition(context, fieldNodes);
    const field = {
      id: context.planning.nextFieldId++,
      key: name,
      name: def.name,
      nodes: planNodes(context, fieldNodes)
    } as FieldPlan;
    if (include !== undefined) {
      field.include = include;
    }
    fields.push(field);
    if (def === TypeNameMetaFieldDef) {
      field.value = { kind: "typename" };
      continue;
    }
    let resolver = def.resolve;
    if (!resolver && alwaysResolve) {
      const fieldName = def.name;
      resolver = (parent) => parent && parent[fieldName];
    }
    if (resolver) {
      // Arguments and value are planned with the scope's pending fields.
      field.resolver = {};
      field.value = { kind: "typename" };
      let args: Arguments | undefined;
      if (def.args.length > 0) {
        // Argument coercion can call a scalar hook.
        context.planning.probedSelections = undefined;
        try {
          args = getArgumentDefs(def, fieldNodes[0]);
        } catch (error) {
          if (
            !(
              error instanceof GraphQLError &&
              alwaysResolve &&
              fields.length === 1 &&
              context.operation.operation === "subscription"
            )
          ) {
            throw error;
          }
          // The source argument coercer reports this at subscribe time with
          // the response path. Direct execution must also reject the field.
          resolver = () => {
            throw error;
          };
        }
      }
      scope.push({ field, parentType: type, def, fieldNodes, args });
      context.planning.env.resolvers.set(field.id, resolver);
    } else {
      field.value = planValue(context, def.type, fieldNodes, scope);
      let completion = field.value;
      while (completion.kind === "list") {
        completion = completion.item;
      }
      if (
        completion.kind === "abstract" ||
        (completion.kind === "object" && completion.isTypeOf)
      ) {
        context.planning.env.infos.set(
          field.id,
          planResolveInfo(context, type, def.name, def.type, fieldNodes)
        );
      }
    }
  }
  return fields;
}

function planPendingFields(context: PlanContext, scope: PendingField[]) {
  for (const pending of scope) {
    planResolvedField(context, pending);
  }
}

function planResolvedField(context: PlanContext, pending: PendingField) {
  const { field, parentType, def, fieldNodes, args } = pending;
  const childScope: PendingField[] = [];
  field.value = planValue(context, def.type, fieldNodes, childScope);
  context.planning.env.infos.set(
    field.id,
    planResolveInfo(context, parentType, def.name, def.type, fieldNodes)
  );
  if (args !== undefined) {
    // Input planning can also coerce scalar defaults.
    context.planning.probedSelections = undefined;
    field.resolver = planArguments(context, args, field);
  }
  // Child fields are planned after this field's arguments.
  planPendingFields(context, childScope);
}

/**
 * CompleteValue for a field value.
 * @param outputType type of the value
 * @param scope pending resolver fields of the enclosing scope
 */
function planValue(
  context: PlanContext,
  outputType: GraphQLType,
  fieldNodes: FieldNode[],
  scope: PendingField[]
): Value {
  const nonNull = isNonNullType(outputType);
  const type = nonNull ? outputType.ofType : outputType;
  const flags: { nonNull?: true } = nonNull ? { nonNull: true } : {};
  const { env } = context.planning;
  if (isLeafType(type)) {
    if (
      context.options.disableLeafSerialization &&
      (type instanceof GraphQLEnumType || isSpecifiedScalarType(type))
    ) {
      return { kind: "leaf", type: type.name, ...flags, raw: true };
    }
    if (!env.serializers.has(type.name)) {
      env.serializers.set(
        type.name,
        getSerializer(type, context.options.customSerializers[type.name])
      );
    }
    return { kind: "leaf", type: type.name, ...flags };
  }
  if (isObjectType(type)) {
    const probed = context.planning.probedSelections?.get(fieldNodes);
    const collected = probed?.get(type);
    // Consume each collection once; resolver info must not share fieldNodes
    // arrays with another completion that happens to have the same shape.
    if (collected !== undefined) probed?.delete(type);
    const fieldMap = collected ?? collectSubfields(context, type, fieldNodes);
    const value = { kind: "object", type: type.name, ...flags } as ObjectValue;
    if (typeof type.isTypeOf === "function") {
      value.isTypeOf = true;
      env.isTypeOfs.set(type.name, type.isTypeOf);
    }
    value.fields = planFields(context, type, fieldMap, scope, false);
    return value;
  }
  if (isAbstractType(type)) {
    return planAbstractType(context, type, fieldNodes, flags);
  }
  if (isListType(type)) {
    const itemScope: PendingField[] = [];
    const item = planValue(context, type.ofType, fieldNodes, itemScope);
    planPendingFields(context, itemScope);
    return { kind: "list", ...flags, item };
  }
  /* istanbul ignore next */
  throw new Error(`unsupported type: ${type.toString()}`);
}

function hasNestedAbstractType(
  context: PlanContext,
  type: GraphQLObjectType | GraphQLAbstractType,
  fieldNodes: FieldNode[]
): boolean {
  let key = type.name + "|";
  for (const node of fieldNodes) key += getFieldNodeId(context, node) + ",";
  const cached = context.nestedAbstractCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  context.nestedAbstractCache.set(key, false);
  const objectTypes = isAbstractType(type)
    ? context.schema.getPossibleTypes(type)
    : [type];
  const selections = (context.planning.probedSelections ??= new WeakMap());
  let byType = selections.get(fieldNodes);
  if (byType === undefined) {
    byType = new Map();
    selections.set(fieldNodes, byType);
  }
  for (const objectType of objectTypes) {
    const subfields = collectSubfields(context, objectType, fieldNodes);
    byType.set(objectType, subfields);
    for (const responseName of Object.keys(subfields)) {
      const fieldDef = resolveFieldDef(
        context,
        objectType,
        subfields[responseName]
      );
      if (!fieldDef) {
        continue;
      }
      const namedType = getNamedType(fieldDef.type);
      if (isAbstractType(namedType)) {
        context.nestedAbstractCache.set(key, true);
        return true;
      }
      if (
        isObjectType(namedType) &&
        hasNestedAbstractType(context, namedType, subfields[responseName])
      ) {
        context.nestedAbstractCache.set(key, true);
        return true;
      }
    }
  }
  return false;
}

/**
 * The procedure completing `objectType` for these field nodes. Planned once
 * per (type, nullability when checked by isTypeOf, field nodes and their
 * conditions); its response path is a runtime parameter.
 */
function planProcedure(
  context: PlanContext,
  objectType: GraphQLObjectType,
  fieldNodes: FieldNode[],
  fieldNodesKey: string,
  nonNull: boolean
): ProcId {
  const { procedures, procedureKeys } = context.planning;
  // Abstract dispatch has already handled null and Error values. Only a
  // concrete isTypeOf failure needs a different error site for Item!.
  const checkedNonNull = nonNull && typeof objectType.isTypeOf === "function";
  const key = `${objectType.name}|${
    checkedNonNull ? "nullErrors" : "errors"
  }|${fieldNodesKey}`;
  const cached = procedureKeys.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const proc = procedures.length;
  procedures.push(undefined);
  procedureKeys.set(key, proc);
  const procContext: PlanContext = { ...context, inProcedure: true };
  const scope: PendingField[] = [];
  const value = planValue(procContext, objectType, fieldNodes, scope);
  planPendingFields(procContext, scope);
  if (value.kind !== "object") {
    /* istanbul ignore next */
    throw new Error("Expected an object completion");
  }
  if (checkedNonNull) value.nonNull = true;
  procedures[proc] = {
    type: objectType.name,
    nodes: planNodes(context, fieldNodes),
    value
  };
  return proc;
}

function planAbstractType(
  context: PlanContext,
  type: GraphQLAbstractType,
  fieldNodes: FieldNode[],
  flags: { nonNull?: true }
): Value {
  const nonNull = flags.nonNull === true;
  const { env } = context.planning;
  const possibleTypes = context.schema.getPossibleTypes(type);
  let resolver = env.typeResolvers.get(type.name);
  if (!resolver) {
    const sync = !type.resolveType && !possibleTypes.some((t) => t.isTypeOf);
    const resolveType: GraphQLTypeResolver<any, any> =
      type.resolveType ?? (sync ? typeNameFromValue : defaultResolveTypeFn);
    resolver = {
      sync,
      resolve(value, ctx, info) {
        return resolveType.call(this, value, ctx, info, type);
      }
    };
    env.typeResolvers.set(type.name, resolver);
  }
  const cases: Case[] = [];
  if (context.inProcedure || hasNestedAbstractType(context, type, fieldNodes)) {
    const fieldNodesKey = getFieldNodesConditionKey(context, fieldNodes);
    for (const objectType of possibleTypes) {
      cases.push({
        kind: "call",
        type: objectType.name,
        proc: planProcedure(
          context,
          objectType,
          fieldNodes,
          fieldNodesKey,
          nonNull
        )
      });
    }
  } else {
    for (const objectType of possibleTypes) {
      const scope: PendingField[] = [];
      const value = planValue(context, objectType, fieldNodes, scope);
      if (value.kind !== "object") {
        /* istanbul ignore next */
        throw new Error("Expected an object completion");
      }
      if (nonNull) value.nonNull = true;
      planPendingFields(context, scope);
      cases.push(value);
    }
  }
  return {
    kind: "abstract",
    type: type.name,
    ...flags,
    sync: resolver.sync || undefined,
    cases
  };
}

function planResolveInfo(
  context: PlanContext,
  parentType: GraphQLObjectType,
  fieldName: string,
  fieldType: GraphQLOutputType,
  fieldNodes: FieldNode[]
): ResolveInfoThunk {
  const { schema, fragments, operation } = context;
  const { resolverInfoEnricher } = context.options;
  // Enrichers receive the schema and AST. Don't use previously collected
  // selections after user code can modify them.
  if (typeof resolverInfoEnricher === "function") {
    context.planning.probedSelections = undefined;
  }
  return createResolveInfoThunk(
    {
      schema,
      fragments,
      operation,
      parentType,
      fieldName,
      fieldType,
      fieldNodes
    },
    resolverInfoEnricher
  );
}

function planArguments(
  context: PlanContext,
  args: Arguments,
  field: FieldPlan
): Args {
  const literals: unknown[] = [];
  const bind = (value: unknown): ArgRef => {
    literals.push(value);
    return { kind: "literal", index: literals.length - 1 };
  };
  const parsed: NonNullable<Args["parsed"]> = [];
  const values: NonNullable<Args["values"]> = [];
  for (const name of Object.keys(args.values)) {
    const parseLiteral = (literal: ScalarLiteral): ArgRef => {
      const index = parsed.length;
      const valueNode = args.nodes[name].value;
      parsed.push({
        arg: name,
        type: String(args.types[name]),
        printed: print(valueNode),
        at: computeLocations([valueNode]),
        parse: bind(literal.parse).index
      });
      return { kind: "parsed", index };
    };
    const value = planInputValue(
      args.values[name],
      args.types[name],
      bind,
      parseLiteral
    );
    values.push({ name, value });
  }
  const variables: NonNullable<Args["variables"]> = [];
  for (const variable of args.missing) {
    const varName = variable.valueNode.name.value;
    assertValidName(varName, "variable name");
    const path: string[] = [];
    for (let section = variable.path; section; section = section.prev) {
      if (section.type !== "literal") {
        /* istanbul ignore next */
        throw new Error("should only have received literal paths");
      }
      path.push(section.key);
    }
    const entry: NonNullable<Args["variables"]>[number] = {
      variable: varName,
      path
    };
    if (isNonNullType(variable.type) || variable.oneOf) {
      // A custom scalar may parse a non-null variable to null, so the check
      // is planned for every use in a non-null or @oneOf position.
      entry.nonNull = planVariableCheck(variable, path.length === 1);
    }
    variables.push(entry);
  }
  const plan: Args = {};
  if (values.length > 0) plan.values = values;
  if (literals.length > 0) {
    plan.literals = literals.length;
    context.planning.env.literals.set(field.id, literals);
  }
  if (parsed.length > 0) plan.parsed = parsed;
  if (variables.length > 0) plan.variables = variables;
  return plan;
}

function planVariableCheck(
  variable: Arguments["missing"][number],
  direct: boolean
) {
  const { valueNode, type, hasDefault, argument, oneOf } = variable;
  const { definition, node } = argument;
  const name = valueNode.name.value;
  let nullMessage: string;
  let missingMessage: string;
  let at = computeLocations([oneOf ? oneOf.node : valueNode]);
  if (versionInfo.major >= 17) {
    // The assignment path includes implicit singleton list items; the
    // GraphQL.js diagnostic path only includes indices written in the AST.
    const parts: ObjectPath[] = [];
    for (let part = variable.path?.prev; part; part = part.prev) {
      parts.push(part);
    }
    // The diagnostic of a @oneOf field points at the input object itself.
    if (oneOf) parts.pop();
    let path = "";
    for (const part of parts) {
      if (!part.implicitListItem) {
        path += /^\d/.test(part.key) ? `[${part.key}]` : `.${part.key}`;
      }
    }
    const prefix = `Argument "${definition}" has invalid value${
      path ? ` at ${path}` : ""
    }: Expected variable "$${name}" provided to`;
    if (oneOf) {
      const target = `field "${oneOf.field}" for OneOf Input Object type "${oneOf.type}"`;
      nullMessage = `${prefix} ${target} not to be null.`;
      missingMessage = `${prefix} ${target} to provide a runtime value.`;
    } else {
      nullMessage = `${prefix} non-null type "${type}" not to be null.`;
      missingMessage = `${prefix} type "${type}" to provide a runtime value.`;
    }
  } else if (direct) {
    nullMessage = `Argument "${definition.name}" of non-null type "${type}" must not be null.`;
    missingMessage = `Argument "${definition.name}" of required type "${type}" was provided the variable "$${name}" which was not provided a runtime value.`;
  } else {
    at = computeLocations([node.value]);
    nullMessage = `Argument "${
      definition.name
    }" has invalid value ${printInvalidArgument(node.value)}.`;
    missingMessage = nullMessage;
  }
  return {
    nullMessage,
    missingMessage: hasDefault ? undefined : missingMessage,
    at
  };
}

/** Binds live values in the order recorded by Rust lowering. */
export function bindTables(
  context: PlanContext,
  env: PlanEnv,
  tables: RuntimeTables
): void {
  const get = <K, V>(map: Map<K, V>, key: K): V => {
    const value = map.get(key);
    if (value === undefined) {
      throw new Error(`Missing planned value for ${String(key)}`);
    }
    return value;
  };
  context.sites = tables.sites;
  for (const binding of tables.bindings) {
    switch (binding.table) {
      case "resolvers":
        context.resolvers[binding.key] = get(env.resolvers, binding.field);
        break;
      case "serializers":
        context.serializers[binding.key] = get(env.serializers, binding.type);
        break;
      case "typeResolvers":
        context.typeResolvers[binding.key] = get(
          env.typeResolvers,
          binding.type
        ).resolve;
        break;
      case "isTypeOfs":
        context.isTypeOfs[binding.key] = get(env.isTypeOfs, binding.type);
        break;
      case "resolveInfos":
        context.resolveInfos[binding.key] = get(env.infos, binding.field);
        break;
      case "literals":
        context.literals[binding.key] =
          "field" in binding
            ? get(env.literals, binding.field)[binding.index]
            : env.nullsResponse;
        break;
    }
  }
}

export function isPromise(value: any): value is Promise<any> {
  return (
    value != null &&
    typeof value === "object" &&
    typeof value.then === "function"
  );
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
  const serialize =
    customSerializer || ((val: any) => coerceOutputValue(scalar, val));
  return function leafSerializer(
    context: ExecutionContext,
    v: any,
    onError: (
      c: ExecutionContext,
      msg: string,
      original: unknown,
      ...idx: number[]
    ) => void,
    ...idx: number[]
  ) {
    try {
      const value = serialize(v);
      if (isInvalid(value)) {
        onError(
          context,
          `Expected a value of type "${name}" but received: ${v}`,
          undefined,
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
        e,
        ...idx
      );
      return null;
    }
  };
}

function typeNameFromValue(value: any): string | undefined {
  const name =
    value != null && typeof value === "object" ? value.__typename : undefined;
  return typeof name === "string" ? name : undefined;
}

/** Default abstract type resolver, including asynchronous possible-type checks. */
function defaultResolveTypeFn(
  value: any,
  contextValue: any,
  info: GraphQLResolveInfo,
  abstractType: GraphQLAbstractType
): string | Promise<string | undefined> | undefined {
  const name = typeNameFromValue(value);
  if (name !== undefined) return name;

  // Otherwise, test each possible type.
  const possibleTypes = info.schema.getPossibleTypes(abstractType);
  const pending: Promise<boolean>[] = [];
  for (let i = 0; i < possibleTypes.length; ++i) {
    const type = possibleTypes[i];
    if (type.isTypeOf) {
      const isTypeOfResult = type.isTypeOf(value, contextValue, info);

      if (isPromise(isTypeOfResult)) {
        const promise = Promise.resolve(isTypeOfResult);
        // A later synchronous match or throw can bypass Promise.all.
        void promise.catch(() => undefined);
        pending[i] = promise;
      } else if (isTypeOfResult) {
        return type.name;
      }
    }
  }

  if (pending.length) {
    return Promise.all(pending).then((checks) => {
      const index = checks.findIndex(Boolean);
      return index === -1 ? undefined : possibleTypes[index].name;
    });
  }
  return undefined;
}

/**
 * Returns true if a value is undefined, or NaN.
 */
function isInvalid(value: any): boolean {
  // eslint-disable-next-line no-self-compare
  return value === undefined || value !== value;
}
