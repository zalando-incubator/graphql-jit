/**
 * Mapping between GQL primitive types and JSON Schema property types
 *
 * @type       {<type>}
 */
import {
  FieldNode,
  getOperationRootType,
  GraphQLType,
  isAbstractType,
  isEnumType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType
} from "graphql";
import { JSONSchema6, JSONSchema6TypeName } from "json-schema";
import { collectFields, collectSubfields, resolveFieldDef } from "./ast";
import { CompilationContext } from "./execution";

const PRIMITIVES: { [key: string]: JSONSchema6TypeName } = {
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
): JSONSchema6 {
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
  const memo = new Map<string, JSONSchema6>();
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
        type: ["object", "null"],
        properties: fieldProperties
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
  memo: Map<string, JSONSchema6>,
  getNodeId: (node: FieldNode) => number
): JSONSchema6 {
  const memoKey = `${type.toString()}|${fieldNodes.map(getNodeId).join(",")}`;
  const cached = memo.get(memoKey);
  if (cached !== undefined) {
    return cached;
  }
  let result: JSONSchema6;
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
      type: ["object", "null"],
      properties
    };
  } else if (isListType(type)) {
    result = {
      type: ["array", "null"],
      items: transformNode(
        compilationContext,
        fieldNodes,
        type.ofType,
        memo,
        getNodeId
      )
    };
  } else if (isNonNullType(type)) {
    const nullable = transformNode(
      compilationContext,
      fieldNodes,
      type.ofType,
      memo,
      getNodeId
    );
    if (nullable.type && Array.isArray(nullable.type)) {
      const nonNullable = nullable.type.filter((x) => x !== "null");
      result = {
        ...nullable,
        type: nonNullable.length === 1 ? nonNullable[0] : nonNullable
      };
    } else {
      result = {};
    }
  } else if (isEnumType(type)) {
    result = {
      type: ["string", "null"]
    };
  } else if (isScalarType(type)) {
    const jsonSchemaType = PRIMITIVES[type.name];
    if (!jsonSchemaType) {
      result = {};
    } else {
      result = {
        type: [jsonSchemaType, "null"]
      };
    }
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
        res.properties = { ...res.properties, ...jsonSchema.properties };
        return res;
      },
      {
        type: ["object", "null"],
        properties: {}
      } as JSONSchema6
    );
  } else {
    throw new Error(`Got unhandled type: ${type.name}`);
  }
  memo.set(memoKey, result);
  return result;
}
