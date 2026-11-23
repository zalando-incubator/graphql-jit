/**
 * Mapping between GQL primitive types and JSON Schema property types
 *
 * @type       {<type>}
 */
import {
  type FieldNode,
  type GraphQLType,
  isAbstractType,
  isEnumType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType
} from "graphql";
import {
  type BooleanSchema,
  type IntegerSchema,
  type NumberSchema,
  type ObjectSchema,
  type RefSchema,
  type Schema,
  type StringSchema
} from "fast-json-stringify";
import { collectFields, collectSubfields, resolveFieldDef } from "./ast.js";
import { getOperationRootType } from "./compat.js";
import { type CompilationContext } from "./execution.js";

const PRIMITIVES: {
  [key: string]:
    | IntegerSchema["type"]
    | NumberSchema["type"]
    | StringSchema["type"]
    | BooleanSchema["type"];
} = {
  Int: "integer",
  Float: "number",
  String: "string",
  Boolean: "boolean",
  ID: "string"
};

/**
 * GQL -> JSON Schema transform
 *
 * @param compilationContext
 * @return     {object}  A plain JavaScript object which conforms to JSON Schema
 */
export function queryToJSONSchema(
  compilationContext: CompilationContext
): Schema {
  const type = getOperationRootType(
    compilationContext.schema,
    compilationContext.operation
  );
  const fields = collectFields(
    compilationContext,
    type,
    compilationContext.operation.selectionSet,
    Object.create(null),
    Object.create(null)
  );
  const fieldProperties = Object.create(null);
  const memo = new Map<string, Exclude<Schema, RefSchema>>();
  const nodeIds = new WeakMap<FieldNode, number>();
  let nextNodeId = 0;
  const getNodeId = (node: FieldNode) => {
    let id = nodeIds.get(node);
    if (id === undefined) {
      id = nextNodeId++;
      nodeIds.set(node, id);
    }
    return id;
  };
  for (const responseName of Object.keys(fields)) {
    const fieldType = resolveFieldDef(
      compilationContext,
      type,
      fields[responseName]
    );
    if (!fieldType) {
      // if field does not exist, it should be ignored for compatibility concerns.
      // Usually, validation would stop it before getting here but this could be an old query
      continue;
    }
    fieldProperties[responseName] = transformNode(
      compilationContext,
      fields[responseName],
      fieldType.type,
      memo,
      getNodeId
    );
  }
  return {
    type: "object",
    properties: {
      data: {
        type: "object",
        properties: fieldProperties,
        nullable: true
      },
      errors: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: true,
          properties: {
            message: {
              type: "string"
            },
            path: {
              type: "array",
              items: {
                type: ["string", "number"]
              }
            },
            locations: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  line: {
                    type: "number"
                  },
                  column: {
                    type: "number"
                  }
                }
              }
            }
          }
        }
      }
    }
  };
}

function transformNode(
  compilationContext: CompilationContext,
  fieldNodes: FieldNode[],
  type: GraphQLType,
  memo: Map<string, Exclude<Schema, RefSchema>>,
  getNodeId: (node: FieldNode) => number
): Exclude<Schema, RefSchema> {
  const memoKey = `${type.toString()}|${fieldNodes.map(getNodeId).join(",")}`;
  const cached = memo.get(memoKey);
  if (cached !== undefined) {
    return cached;
  }
  let result: Exclude<Schema, RefSchema>;
  if (isObjectType(type)) {
    const subfields = collectSubfields(compilationContext, type, fieldNodes);
    const properties = Object.create(null);
    for (const responseName of Object.keys(subfields)) {
      const fieldType = resolveFieldDef(
        compilationContext,
        type,
        subfields[responseName]
      );
      if (!fieldType) {
        // if field does not exist, it should be ignored for compatibility concerns.
        // Usually, validation would stop it before getting here but this could be an old query
        continue;
      }
      properties[responseName] = transformNode(
        compilationContext,
        subfields[responseName],
        fieldType.type,
        memo,
        getNodeId
      );
    }
    result = {
      type: "object",
      properties,
      nullable: true
    };
  } else if (isListType(type)) {
    result = {
      type: "array",
      items: transformNode(
        compilationContext,
        fieldNodes,
        type.ofType,
        memo,
        getNodeId
      ),
      nullable: true
    };
  } else if (isNonNullType(type)) {
    const nullable = transformNode(
      compilationContext,
      fieldNodes,
      type.ofType,
      memo,
      getNodeId
    );
    result = { ...nullable, nullable: false };
  } else if (isEnumType(type)) {
    result = {
      type: "string",
      nullable: true
    };
  } else if (isScalarType(type)) {
    const jsonSchemaType = PRIMITIVES[type.name];
    if (!jsonSchemaType) {
      throw new Error(`Got unexpected PRIMITIVES type: ${type.name}`);
    }
    result = {
      type: jsonSchemaType,
      nullable: true
    };
  } else if (isAbstractType(type)) {
    result = compilationContext.schema.getPossibleTypes(type).reduce(
      (res, t) => {
        const jsonSchema = transformNode(
          compilationContext,
          fieldNodes,
          t,
          memo,
          getNodeId
        );
        (res as ObjectSchema).properties = {
          ...(res as ObjectSchema).properties,
          ...(jsonSchema as ObjectSchema).properties
        };
        return res;
      },
      {
        type: "object",
        properties: {},
        nullable: true
      }
    );
  } else {
    throw new Error(`Got unhandled type: ${type.name}`);
  }
  memo.set(memoKey, result);
  return result;
}
