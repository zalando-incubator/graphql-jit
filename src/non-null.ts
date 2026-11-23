import {
  type ExecutionResult,
  type FieldNode,
  type GraphQLError,
  type GraphQLType,
  isListType,
  isNonNullType,
  isObjectType,
  isAbstractType
} from "graphql";
import {
  collectFields,
  collectSubfields,
  resolveFieldDef,
  getFieldNodeId
} from "./ast.js";
import { getOperationRootType } from "./compat.js";
import { type CompilationContext } from "./execution.js";

interface QueryMetadata {
  isNullable: boolean;
  children: { [key: string]: QueryMetadata };
}

export type NullTrimmer = (data: any, errors: GraphQLError[]) => any;

/**
 *
 * @param {CompilationContext} compilationContext
 * @returns {(data: any, errors: GraphQLError[]) => {data: any; errors: GraphQLError[]}}
 */
export function createNullTrimmer(
  compilationContext: CompilationContext
): NullTrimmer {
  return trimData(parseQueryNullables(compilationContext));
}

/**
 * Creates a check for whether any of the field errors in non null fields
 * propagate to the root, which makes the whole response `null`.
 */
export function createRootNullChecker(
  compilationContext: CompilationContext
): (errors: GraphQLError[]) => boolean {
  const nullable = parseQueryNullables(compilationContext);
  return (errors) =>
    errors.some(
      ({ path }) =>
        path != null && findNullableAncestor(nullable, path).length === 0
    );
}

/**
 * Trims a data response according to the field errors in non null fields.
 *
 * Errors are filtered to ensure a single field error per field.
 *
 * @param {QueryMetadata} nullable Description of the query and their nullability
 * @returns {(data: any, errors: GraphQLError[]) => {data: any; errors: GraphQLError[]}}
 * the trimmed data and a filtered list of errors.
 */
function trimData(nullable: QueryMetadata): NullTrimmer {
  return (data: any, errors: GraphQLError[]): ExecutionResult => {
    const finalErrors = [];
    const processedErrors = new Set<string>();
    for (const error of errors) {
      if (!error.path) {
        // should never happen, it is a bug if it does
        throw new Error("no path available for tree trimming");
      }
      if (processedErrors.has(error.path.join("."))) {
        // there can be multiple field errors in some scenario
        // there is no need to continue processing and it should not be part of the final response
        continue;
      }
      const ancestors = findNullableAncestor(nullable, error.path);
      // The top level field is always nullable
      // http://facebook.github.io/graphql/June2018/#sec-Errors-and-Non-Nullability
      //
      // There is no mention if the following errors need to be present in the response.
      // For now we assume this is not needed.
      if (ancestors.length === 0) {
        data = null;
        finalErrors.push(error);
        break;
      }
      removeBranch(data, ancestors);
      processedErrors.add(error.path.join("."));
      finalErrors.push(error);
    }
    return { data, errors: finalErrors };
  };
}

/**
 * Removes a branch out of the response data by mutating the original object.
 *
 * @param tree response data
 * @param {Array<number | string>} branch array with the path that should be trimmed
 */
function removeBranch(tree: any, branch: Array<number | string>): void {
  for (let i = 0; i < branch.length - 1; ++i) {
    // if ancestor has already been removed, there's nothing to do
    if (tree[branch[i]] === null) {
      return;
    }
    tree = tree[branch[i]];
  }
  const toNull = branch[branch.length - 1];
  tree[toNull] = null;
}

/**
 * Name of the child used in array to contain the description.
 *
 * Only used for list to contain the child description.
 */
const ARRAY_CHILD_NAME = "index";

/**
 *
 * @param {QueryMetadata} nullable Description of the query and their nullability
 * @param {ReadonlyArray<string | number>} paths path of the error location
 * @returns {Array<string | number>} path of the branch to be made null
 */
function findNullableAncestor(
  nullable: QueryMetadata,
  paths: ReadonlyArray<string | number>
): Array<string | number> {
  let lastNullable = 0;
  for (let i = 0; i < paths.length; ++i) {
    const path = paths[i];
    const child =
      nullable.children[typeof path === "string" ? path : ARRAY_CHILD_NAME];
    if (!child) {
      // Stopping the search since we reached a leaf node,
      // the loop should be on its final iteration
      break;
    }
    if (child.isNullable) {
      lastNullable = i + 1;
    }
    nullable = child;
  }
  return paths.slice(0, lastNullable);
}

/**
 * Produce a description of the query regarding its nullability.
 *
 * Leaf nodes are not present in this representation since they are not
 * interesting for removing branches of the response tree.
 *
 * The structure is recursive like the query.
 * @param {CompilationContext} compilationContext Execution content
 * @returns {QueryMetadata} description of the query
 */
function parseQueryNullables(
  compilationContext: CompilationContext
): QueryMetadata {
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
  const properties = Object.create(null);
  const memo = new Map<string, QueryMetadata | null>();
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
    const property = transformNode(
      compilationContext,
      fields[responseName],
      fieldType.type,
      memo
    );
    if (property != null) {
      properties[responseName] = property;
    }
  }
  return {
    isNullable: true,
    children: properties
  };
}

// Metadata may be shared through the memo, so it is never mutated: a node
// that differs between the merged types is replaced by a merged copy. Merged
// copies are cached by the pair of nodes, so that a pair reached through many
// aliases is merged once.
const mergedNodes = new WeakMap<
  QueryMetadata,
  WeakMap<QueryMetadata, QueryMetadata>
>();

function mergeNodes(dst: QueryMetadata, src: QueryMetadata): QueryMetadata {
  if (dst === src) {
    return dst;
  }
  let bySrc = mergedNodes.get(dst);
  if (bySrc === undefined) {
    bySrc = new WeakMap();
    mergedNodes.set(dst, bySrc);
  }
  let merged = bySrc.get(src);
  if (merged === undefined) {
    const children = Object.assign(Object.create(null), dst.children);
    mergeChildren(children, src.children);
    merged = { isNullable: src.isNullable, children };
    bySrc.set(src, merged);
  }
  return merged;
}

function mergeChildren(
  target: { [key: string]: QueryMetadata },
  source: { [key: string]: QueryMetadata }
): void {
  for (const key of Object.keys(source)) {
    const dst = target[key];
    target[key] =
      dst === undefined ? source[key] : mergeNodes(dst, source[key]);
  }
}
/**
 * Processes a single node to produce a description of itself and its children.
 *
 * Leaf nodes are ignore and removed from the description
 * @param {CompilationContext} compilationContext
 * @param {FieldNode[]} fieldNodes list of fields
 * @param {GraphQLType} type Current type being processed.
 * @returns {QueryMetadata | null} null if node is a leaf, otherwise a description of the node and its children.
 */
function transformNode(
  compilationContext: CompilationContext,
  fieldNodes: FieldNode[],
  type: GraphQLType,
  memo: Map<string, QueryMetadata | null>
): QueryMetadata | null {
  const memoKey = `${type.toString()}|${fieldNodes
    .map((n) => getFieldNodeId(compilationContext, n))
    .join(",")}`;
  if (memo.has(memoKey)) {
    return memo.get(memoKey) ?? null;
  }
  let result: QueryMetadata | null = null;
  if (isNonNullType(type)) {
    const nullable = transformNode(
      compilationContext,
      fieldNodes,
      type.ofType,
      memo
    );
    if (nullable != null) {
      result = {
        isNullable: false,
        children: nullable.children
      };
    }
  } else if (isObjectType(type)) {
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
      const property = transformNode(
        compilationContext,
        subfields[responseName],
        fieldType.type,
        memo
      );
      if (property != null) {
        properties[responseName] = property;
      }
    }
    result = {
      isNullable: true,
      children: properties
    };
  } else if (isListType(type)) {
    const child = transformNode(
      compilationContext,
      fieldNodes,
      type.ofType,
      memo
    );
    if (child != null) {
      result = {
        isNullable: true,
        children: { [ARRAY_CHILD_NAME]: child }
      };
    } else {
      result = {
        isNullable: true,
        children: {}
      };
    }
  } else if (isAbstractType(type)) {
    result = compilationContext.schema.getPossibleTypes(type).reduce(
      (res, t) => {
        const property = transformNode(compilationContext, fieldNodes, t, memo);
        if (property != null) {
          // We do a deep merge because children can have subset of properties
          // TODO: Possible bug: two object with different nullability on objects.
          mergeChildren(res.children, property.children);
        }
        return res;
      },
      {
        isNullable: true,
        children: Object.create(null)
      }
    );
  }

  memo.set(memoKey, result);
  return result;
}
