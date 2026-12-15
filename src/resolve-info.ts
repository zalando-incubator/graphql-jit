import {
  doTypesOverlap,
  type FieldNode,
  type GraphQLCompositeType,
  type GraphQLNamedType,
  GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLResolveInfo,
  GraphQLSchema,
  isAbstractType,
  isCompositeType,
  isListType,
  isNonNullType,
  isObjectType,
  isUnionType,
  Kind,
  type SelectionSetNode
} from "graphql";
import memoize from "lodash.memoize";
import mergeWith from "lodash.mergewith";
import { memoize2 } from "./memoize.js";

// TODO(boopathi): Use negated types to express
// Enrichments<T> = { [key in (string & not keyof GraphQLResolveInfo)]: T[key] }
// in TypeScript 3.5
// https://github.com/Microsoft/TypeScript/pull/29317
export type GraphQLJitResolveInfo<Enrichments> = GraphQLResolveInfo &
  Enrichments;

export interface ResolveInfoEnricherInput {
  schema: GraphQLResolveInfo["schema"];
  fragments: GraphQLResolveInfo["fragments"];
  operation: GraphQLResolveInfo["operation"];
  parentType: GraphQLObjectType;
  returnType: GraphQLOutputType;
  fieldName: string;
  fieldNodes: FieldNode[];
}

export interface FieldExpansion {
  // The possible return types that the field can return
  // It includes all the types in the Schema that intersect with the actual return type
  [returnType: string]: TypeExpansion;
}

const LeafFieldSymbol = Symbol("LeafFieldSymbol");

export interface LeafField {
  [LeafFieldSymbol]: true;
}

export interface TypeExpansion {
  // The fields that are requested in the Query for a particular type
  // `true` indicates a leaf node
  [fieldName: string]: FieldExpansion | LeafField;
}

function createLeafField<T extends object>(props: T): T & LeafField {
  return {
    [LeafFieldSymbol]: true,
    ...props
  };
}

export function isLeafField(obj: LeafField | FieldExpansion): obj is LeafField {
  return (
    obj != null && Object.prototype.hasOwnProperty.call(obj, LeafFieldSymbol)
  );
}

/**
 * Run the optional enricher while planning and return a thunk that materializes
 * fresh resolve info for each resolver call. The return type preserves the
 * declaration exposed by the resolve-info subpath.
 */
export function createResolveInfoThunk<T>(
  {
    schema,
    fragments,
    operation,
    parentType,
    fieldName,
    fieldType,
    fieldNodes
  }: {
    schema: GraphQLResolveInfo["schema"];
    fragments: GraphQLResolveInfo["fragments"];
    operation: GraphQLResolveInfo["operation"];
    parentType: GraphQLObjectType;
    fieldType: GraphQLOutputType;
    fieldName: string;
    fieldNodes: FieldNode[];
  },
  enricher?: (inp: ResolveInfoEnricherInput) => T
): any {
  const enrichment =
    typeof enricher === "function"
      ? enricher({
          fieldName,
          fieldNodes,
          returnType: fieldType,
          parentType,
          schema,
          fragments,
          operation
        })
      : undefined;
  const enrichedInfo =
    enrichment !== null &&
    typeof enrichment === "object" &&
    !Array.isArray(enrichment)
      ? (enrichment as Record<string, unknown>)
      : {};
  // Capture the shape once, including for an enricher that returns a proxy.
  // Read its values only at execution, in the captured key order.
  const keys = Object.keys(enrichedInfo);
  if (keys.length === 1 && keys[0] === "fieldExpansion") {
    return function getGraphQLResolveInfo(
      rootValue: unknown,
      variableValues: unknown,
      path: unknown
    ) {
      return {
        fieldName,
        fieldNodes,
        returnType: fieldType,
        parentType,
        path,
        schema,
        fragments,
        rootValue,
        operation,
        variableValues,
        fieldExpansion: enrichedInfo.fieldExpansion
      };
    };
  }

  const base = function getGraphQLResolveInfo(
    rootValue: unknown,
    variableValues: unknown,
    path: unknown
  ) {
    return {
      fieldName,
      fieldNodes,
      returnType: fieldType,
      parentType,
      path,
      schema,
      fragments,
      rootValue,
      operation,
      variableValues
    };
  };
  if (keys.length === 0) return base;

  return function getGraphQLResolveInfo(
    rootValue: unknown,
    variableValues: unknown,
    path: unknown
  ) {
    const info = base(rootValue, variableValues, path);
    for (const key of keys) {
      // Match literal data properties without invoking inherited setters.
      const descriptor = {
        __proto__: null,
        value: enrichedInfo[key],
        writable: true,
        enumerable: true,
        configurable: true
      };
      Object.defineProperty(info, key, descriptor);
    }
    return info;
  };
}

const compileExpansions = new WeakMap<
  FragmentsType,
  Map<GraphQLSchema, ReturnType<typeof createFieldExpansionEnricher>>
>();

/** Associate the compiler's fresh fragment table with this planning pass. */
export function withFieldExpansionScope<T>(
  fragments: FragmentsType,
  plan: () => T
): T {
  compileExpansions.set(fragments, new Map());
  try {
    return plan();
  } finally {
    compileExpansions.delete(fragments);
  }
}

export function fieldExpansionEnricher(input: ResolveInfoEnricherInput): {
  fieldExpansion: FieldExpansion;
} {
  // A field without a selection set has no expansion to cache or copy.
  if (
    input.fieldNodes.length === 1 &&
    input.fieldNodes[0].selectionSet == null
  ) {
    return { fieldExpansion: {} };
  }
  const { schema, fragments } = input;
  // A custom hook may delegate to the built-in; it still runs once per field.
  const scope = compileExpansions.get(fragments);
  let enrich = scope?.get(schema);
  if (enrich === undefined) {
    enrich = createFieldExpansionEnricher(schema, fragments);
    scope?.set(schema, enrich);
  }
  return enrich(input);
}

/** Cache syntax expansions, never values exposed to a resolver. */
function createFieldExpansionEnricher(
  schema: GraphQLSchema,
  fragments: FragmentsType
) {
  const fields = new WeakMap<
    FieldNode,
    Map<GraphQLOutputType, FieldExpansion>
  >();
  const leafNodes = new WeakMap<FieldNode, LeafField>();
  const selections = new WeakMap<
    SelectionSetNode,
    Map<GraphQLCompositeType, TypeExpansion>
  >();

  function expandField(
    node: FieldNode,
    fieldType: GraphQLOutputType
  ): FieldExpansion | LeafField {
    if (node.selectionSet == null) {
      let leaf = leafNodes.get(node);
      if (leaf === undefined) leafNodes.set(node, (leaf = createLeafField({})));
      return leaf;
    }
    let byType = fields.get(node);
    if (byType === undefined) fields.set(node, (byType = new Map()));
    const previous = byType.get(fieldType);
    if (previous !== undefined) return previous;
    const type = memoizedResolveEndType(fieldType) as GraphQLCompositeType;
    const expansion: FieldExpansion = {};
    if (isObjectType(type)) {
      expansion[type.name] = expandSelections(type, node.selectionSet);
    } else {
      for (const possibleType of memoizedGetPossibleTypes(schema, type)) {
        if (!isUnionType(possibleType)) {
          expansion[possibleType.name] = expandSelections(
            possibleType,
            node.selectionSet
          );
        }
      }
    }
    byType.set(fieldType, expansion);
    return expansion;
  }

  function expandSelections(
    parentType: GraphQLCompositeType,
    selectionSet: SelectionSetNode
  ): TypeExpansion {
    let byType = selections.get(selectionSet);
    if (byType === undefined)
      selections.set(selectionSet, (byType = new Map()));
    let expansion = byType.get(parentType);
    if (expansion === undefined) {
      expansion = expandFieldNodeType(
        schema,
        fragments,
        parentType,
        selectionSet,
        expandField,
        expandSelections
      );
      byType.set(parentType, expansion);
    }
    return expansion;
  }

  return function enrich({ returnType, fieldNodes }: ResolveInfoEnricherInput) {
    let fieldExpansion: FieldExpansion | undefined;
    let leaves: Map<LeafField, LeafField> | undefined;
    for (const fieldNode of fieldNodes) {
      const expansion = expandField(fieldNode, returnType);
      if (isLeafField(expansion)) continue;
      leaves ??= new Map();
      if (fieldExpansion === undefined) {
        const copy = copyExpansion(expansion, leaves);
        if (copy !== undefined) {
          fieldExpansion = copy as FieldExpansion;
          continue;
        }
        fieldExpansion = {};
      }
      deepMerge(fieldExpansion, expansion, leaves);
    }
    return { fieldExpansion: fieldExpansion ?? {} };
  };
}

type FragmentsType = GraphQLResolveInfo["fragments"];
type GraphQLNamedOutputType = GraphQLNamedType & GraphQLOutputType;
const memoizedResolveEndType = memoize(resolveEndType);
const memoizedGetPossibleTypes = memoize2(getPossibleTypes);

function expandFieldNodeType(
  schema: GraphQLSchema,
  fragments: FragmentsType,
  parentType: GraphQLCompositeType,
  selectionSet: SelectionSetNode,
  expandField: (
    node: FieldNode,
    type: GraphQLOutputType
  ) => FieldExpansion | LeafField,
  expandSelections: (
    type: GraphQLCompositeType,
    selectionSet: SelectionSetNode
  ) => TypeExpansion
): TypeExpansion {
  const typeExpansion: TypeExpansion = {};
  const fields = isUnionType(parentType) ? undefined : parentType.getFields();

  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      const name = selection.name.value;
      if (fields !== undefined && Object.hasOwn(fields, name)) {
        const type = memoizedResolveEndType(fields[name].type);
        mergeSelection(typeExpansion, name, expandField(selection, type));
      }
    } else {
      const selectionSet =
        selection.kind === Kind.INLINE_FRAGMENT
          ? selection.selectionSet
          : fragments[selection.name.value].selectionSet;

      const nextType =
        selection.kind === Kind.INLINE_FRAGMENT
          ? selection.typeCondition
            ? (schema.getType(
                selection.typeCondition.name.value
              ) as GraphQLCompositeType)
            : parentType
          : (schema.getType(
              fragments[selection.name.value].typeCondition.name.value
            ) as GraphQLCompositeType);

      // Keep using the type whose expansion we are building. Abstract fragment
      // conditions can contribute fields only where the two types overlap.
      if (
        nextType === parentType ||
        (isAbstractType(nextType) &&
          doTypesOverlap(schema, parentType, nextType))
      ) {
        const fragment = expandSelections(parentType, selectionSet);
        for (const name of Object.keys(fragment)) {
          mergeSelection(typeExpansion, name, fragment[name]);
        }
      }
    }
  }

  return typeExpansion;
}

function mergeSelection(
  dest: TypeExpansion,
  name: string,
  incoming: FieldExpansion | LeafField
): void {
  if (Object.hasOwn(dest, name)) {
    const current = dest[name];
    if (
      !isLeafField(current) &&
      !isLeafField(incoming) &&
      current !== incoming
    ) {
      // Both branches may be shared with another use of the same syntax.
      const merged: FieldExpansion = {};
      deepMerge(merged, current);
      deepMerge(merged, incoming);
      dest[name] = merged;
    }
  } else {
    dest[name] = incoming;
  }
}

/**
 * Returns a list of Possible types that one can get to from the
 * resolvedType. As an analogy, these are the same types that one
 * can use in a fragment's typeCondition.
 *
 * Note: This is different from schema.getPossibleTypes() that this
 * returns all possible types and not just the ones from the type definition.
 *
 * Example:
 * interface Node {
 *   id: ID!
 * }
 * type User implements Node {
 *   id: ID!
 *   name: String
 * }
 * type Article implements Node {
 *   id: ID!
 *   title: String
 * }
 * union Card = User | Article
 *
 * - schema.getPossibleTypes(Card) would give [User, Article]
 * - This function getPossibleTypes(schema, Card) would give [User, Article, Node]
 *
 */
function getPossibleTypes(
  schema: GraphQLSchema,
  compositeType: GraphQLCompositeType
) {
  if (isObjectType(compositeType)) {
    return [compositeType];
  }

  const possibleTypes: GraphQLCompositeType[] = [];
  const types = schema.getTypeMap();
  for (const typeName in types) {
    if (Object.prototype.hasOwnProperty.call(types, typeName)) {
      const typ = types[typeName];
      if (isCompositeType(typ) && doTypesOverlap(schema, typ, compositeType)) {
        possibleTypes.push(typ);
      }
    }
  }

  return possibleTypes;
}

/**
 * Resolve to the end type of the Output type unwrapping non-null types and lists
 */
function resolveEndType(typ: GraphQLOutputType): GraphQLNamedOutputType {
  if (isListType(typ) || isNonNullType(typ)) {
    return memoizedResolveEndType(typ.ofType);
  }
  return typ;
}

/** Preserve marker identity within an expansion, but never between results. */
function copyLeaf(value: LeafField, leaves: Map<LeafField, LeafField>) {
  let copy = leaves.get(value);
  if (copy === undefined) {
    copy = { ...value };
    leaves.set(value, copy);
  }
  return copy;
}

function copyExpansion(
  source: object,
  leaves: Map<LeafField, LeafField>
): ExpansionMap | undefined {
  if (!isExpansionMap(source)) return undefined;
  const copy: ExpansionMap = {};
  for (const key in source) {
    if (!Object.hasOwn(source, key) || key === "__proto__") return undefined;
    const value = source[key];
    if (typeof value !== "object" || value === null) return undefined;
    if (hasLeafMarker(value)) {
      copy[key] = copyLeaf(value, leaves);
      continue;
    }
    const child = copyExpansion(value, leaves);
    if (child === undefined) return undefined;
    copy[key] = child;
  }
  return copy;
}

type ExpansionMap = Record<string, unknown>;

/** Merge the expansion tree directly; only unusual entries need a generic merge. */
function deepMerge(
  dest: FieldExpansion | TypeExpansion,
  src: object,
  leaves?: Map<LeafField, LeafField>
) {
  if (
    !isExpansionMap(dest) ||
    !isExpansionMap(src) ||
    Object.keys(Object.prototype).length > 0
  ) {
    mergeLegacy(dest, src, leaves);
    return;
  }
  mergeMaps(dest, src, leaves);
}

function isExpansionMap(value: unknown): value is ExpansionMap {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function hasLeafMarker(value: unknown): value is LeafField {
  return value != null && Object.hasOwn(value, LeafFieldSymbol);
}

// lodash's merge guards these keys; the direct paths below never assign them.
function isPrototypeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

/** Copy into a new branch without testing for overlapping destination keys. */
function copyMergeBranch(
  source: ExpansionMap,
  leaves: Map<LeafField, LeafField> | undefined
): ExpansionMap {
  const copy: ExpansionMap = {};
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (key in copy || isPrototypeKey(key)) {
      mergeLegacy(copy, { [key]: value }, leaves);
    } else if (hasLeafMarker(value)) {
      copy[key] = leaves === undefined ? value : copyLeaf(value, leaves);
    } else if (isExpansionMap(value)) {
      copy[key] = copyMergeBranch(value, leaves);
    } else {
      mergeLegacy(copy, { [key]: value }, leaves);
    }
  }
  return copy;
}

function mergeMaps(
  dest: ExpansionMap,
  src: ExpansionMap,
  leaves?: Map<LeafField, LeafField>
) {
  if (dest === src) return;
  for (const key of Object.keys(src)) {
    const incoming = src[key];
    const current = dest[key];
    if (isPrototypeKey(key) || (key in dest && !Object.hasOwn(dest, key))) {
      mergeLegacy(dest, { [key]: incoming }, leaves);
    } else if (hasLeafMarker(current)) {
      if (hasLeafMarker(incoming)) {
        dest[key] = { ...current, ...incoming };
      }
    } else if (hasLeafMarker(incoming)) {
      dest[key] = leaves === undefined ? incoming : copyLeaf(incoming, leaves);
    } else if (isExpansionMap(incoming)) {
      if (current === undefined) {
        dest[key] = copyMergeBranch(incoming, leaves);
      } else if (isExpansionMap(current)) {
        mergeMaps(current, incoming, leaves);
      } else {
        mergeLegacy(dest, { [key]: incoming }, leaves);
      }
    } else {
      mergeLegacy(dest, { [key]: incoming }, leaves);
    }
  }
}

// lodash does not copy symbol keys; the customizer preserves the leaf marker.
function mergeLegacy(
  dest: object,
  src: object,
  leaves?: Map<LeafField, LeafField>
) {
  mergeWith(dest, src, (objValue, srcValue): LeafField | undefined => {
    if (isLeafField(objValue)) {
      if (isLeafField(srcValue)) {
        return {
          ...objValue,
          ...srcValue
        };
      }
      return objValue;
    } else if (isLeafField(srcValue)) {
      return leaves === undefined ? srcValue : copyLeaf(srcValue, leaves);
    }
    return undefined;
  });
}
