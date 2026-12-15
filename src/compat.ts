import * as graphql from "graphql";
import * as printer from "graphql/language/printer.js";
import {
  GraphQLSchema,
  GraphQLError,
  versionInfo,
  type FieldNode,
  type GraphQLField,
  type ASTNode,
  type OperationDefinitionNode,
  type GraphQLObjectType,
  type GraphQLFormattedError,
  type ConstValueNode,
  type ValueNode,
  type GraphQLInputType,
  type GraphQLEnumType,
  GraphQLScalarType,
  SchemaMetaFieldDef,
  TypeMetaFieldDef,
  TypeNameMetaFieldDef
} from "graphql";
import {
  getArgumentValues,
  getVariableValues
} from "graphql/execution/values.js";
import { type Maybe } from "./types.js";
import { type CompilationContext } from "./execution.js";

/**
 * A helper file to support backward compatibility for different versions of graphql-js.
 */

/**
 * v15 does not have schema.getRootType
 * v16 has both
 * v17 will not have getOperationRootType
 *
 * To support all these 3 versions of graphql-js, at least for migration, this helper
 * would be useful.
 *
 * This can be removed once we drop support for v15.
 *
 * GraphQL v17 would remove getOperationRootType.
 */
export function getOperationRootType(
  schema: GraphQLSchema,
  operation: OperationDefinitionNode
): GraphQLObjectType {
  if (versionInfo.major < 16) {
    return (graphql as any).getOperationRootType(schema, operation);
  }

  const type = (schema as any).getRootType(operation.operation);

  if (!type) {
    throw new Error(`No root type for operation ${operation.operation}`);
  }

  return type;
}

/**
 * v16 and lower versions don't have .toJSON method on GraphQLError
 * v17 does have .toJSON and doesn't have "formatError" export anymore
 */
export function formatError(error: GraphQLError): GraphQLFormattedError {
  if (versionInfo.major < 16) {
    return (graphql as any).formatError(error);
  }

  return (error as any).toJSON();
}

/**
 * v17 dropped support for positional arguments in GraphQLError constructor
 * https://github.com/graphql/graphql-js/pull/3577
 */
export function getGraphQLErrorOptions(
  nodes: Maybe<ReadonlyArray<ASTNode> | ASTNode>
): ConstructorParameters<typeof GraphQLError>[1] {
  if (versionInfo.major < 16) {
    return nodes as any;
  }

  return { nodes } as any;
}

export function printInvalidArgument(value: ValueNode): string {
  // Recent v16 releases bound the size of literals in diagnostics.
  const { printForError } = printer as typeof printer & {
    printForError?: typeof printer.print;
  };
  return (printForError ?? printer.print)(value);
}

export function coerceSubscriptionVariables(
  schema: GraphQLSchema,
  operation: OperationDefinitionNode,
  inputs: Record<string, unknown>
) {
  const result = getVariableValues(
    schema,
    operation.variableDefinitions ?? [],
    inputs,
    {
      maxErrors: 50
    }
  );
  if (result.errors) return { errors: result.errors };
  if (versionInfo.major < 17) {
    const { coerced } = result as typeof result & {
      coerced: Record<string, unknown>;
    };
    return {
      coerced,
      getArguments: (field: GraphQLField<any, any>, node: FieldNode) =>
        getArgumentValues(field, node, coerced as any)
    };
  }
  // v17's argument coercer also needs the sources for variables nested in scalar literals.
  return {
    coerced: result.variableValues.coerced,
    getArguments: (field: GraphQLField<any, any>, node: FieldNode) =>
      getArgumentValues(field, node, result.variableValues)
  };
}

/**
 * Resolves the field on the given source object. In particular, this
 * figures out the value that the field returns by calling its resolve function,
 * then calls completeValue to complete promises, serialize scalars, or execute
 * the sub-selection-set for objects.
 */
export function resolveFieldDef(
  compilationContext: CompilationContext,
  parentType: GraphQLObjectType,
  fieldNodes: FieldNode[]
): Maybe<GraphQLField<any, any>> {
  const fieldNode = fieldNodes[0];
  const fieldName = fieldNode.name.value;

  if (versionInfo.major < 17) {
    const schema = compilationContext.schema;
    if (
      fieldName === SchemaMetaFieldDef.name &&
      schema.getQueryType() === parentType
    ) {
      return SchemaMetaFieldDef;
    }
    if (
      fieldName === TypeMetaFieldDef.name &&
      schema.getQueryType() === parentType
    ) {
      return TypeMetaFieldDef;
    }
    if (fieldName === TypeNameMetaFieldDef.name) {
      return TypeNameMetaFieldDef;
    }
    return parentType.getFields()[fieldName];
  }

  return (compilationContext.schema as any).getField(parentType, fieldName);
}

interface DefaultCarrier {
  type: GraphQLInputType;
  defaultValue?: unknown;
  default?: { value?: unknown; literal?: ConstValueNode };
}

/**
 * v17 SDL-built schemas store defaults as `default = { literal }` (an AST
 * node that must be coerced against the type); programmatic v17 schemas use
 * `default = { value }`, and v16 and lower use `defaultValue`.
 */
export function getDefaultValue(argOrField: DefaultCarrier): unknown {
  const def = argOrField.default;
  if (def !== undefined) {
    if (def.literal !== undefined) {
      return coerceConstLiteral(def.literal, argOrField.type);
    }
    return def.value;
  }
  return argOrField.defaultValue;
}

/**
 * Coerces a constant literal, such as a variable or SDL default value.
 * v17's `valueFromAST` ignores input field defaults stored in `.default`,
 * so `coerceInputLiteral` is used there instead.
 */
export function coerceConstLiteral(
  valueNode: ConstValueNode,
  type: GraphQLInputType
): unknown {
  /* istanbul ignore if -- v17 only */
  if (versionInfo.major >= 17) {
    return (graphql as any).coerceInputLiteral(valueNode, type);
  }
  return graphql.valueFromAST(valueNode, type);
}

export function hasDefaultValue(argOrField: DefaultCarrier): boolean {
  return (
    argOrField.default !== undefined || argOrField.defaultValue !== undefined
  );
}

/**
 * v17 deprecates parseLiteral in favor of coerceInputLiteral for custom scalars.
 * Custom scalars may still only define parseLiteral, so on v17 we also check
 * for the method's existence.
 */
export function coerceInputLiteral(
  type: GraphQLScalarType<unknown, unknown>,
  valueNode: ConstValueNode
): any {
  // Use coerceInputLiteral if available (built-in scalars in v17+).
  // Otherwise fall back to parseLiteral (custom scalars, or v16 and lower).
  if (versionInfo.major >= 17 && (type as any).coerceInputLiteral) {
    return (type as any).coerceInputLiteral(valueNode);
  }

  return (type as any).parseLiteral(valueNode, {});
}

/**
 * v17 prefers `coerceOutputValue` over the legacy `serialize`, and the two
 * can differ when both are defined. Custom scalars may define only one.
 */
export function coerceOutputValue(
  type: GraphQLScalarType<unknown, unknown> | GraphQLEnumType,
  value: unknown
): unknown {
  const t = type as any;
  return versionInfo.major >= 17 && t.coerceOutputValue
    ? t.coerceOutputValue(value)
    : t.serialize(value);
}

/**
 * v17 prefers `coerceInputValue` over the legacy `parseValue`, and the two
 * can differ when both are defined. Custom scalars may define only one.
 */
export function coerceInputValue(
  type: GraphQLScalarType<unknown, unknown> | GraphQLEnumType,
  value: unknown
): unknown {
  const t = type as any;
  return versionInfo.major >= 17 && t.coerceInputValue
    ? t.coerceInputValue(value)
    : t.parseValue(value);
}
