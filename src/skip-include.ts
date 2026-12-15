import {
  type DirectiveNode,
  type FieldNode,
  GraphQLError,
  GraphQLIncludeDirective,
  GraphQLSkipDirective,
  Kind,
  type SelectionNode,
  type TypeNode,
  valueFromASTUntyped,
  type VariableNode
} from "graphql";
import type { CompilationContext } from "./execution.js";
import { getGraphQLErrorOptions } from "./compat.js";
import { getFieldNodeId } from "./ast.js";
import type { Cond, OrCond } from "./ir/plan.js";
import type { BoolValue } from "./ir/plan.js";

type Always = { kind: "true" };
type DirectiveCondition = {
  kind: "directive";
  skip?: BoolValue;
  include?: BoolValue;
};
type SelectionCondition = Always | DirectiveCondition;

/**
 * The condition of a collected field node, as built while collecting fields.
 * A fragment's OR node is shared (by identity) by every field collected
 * through that fragment; it gets a branch per spread.
 */
export type ShouldInclude = SelectionCondition | AndNode | OrNode;

export interface AndNode {
  kind: "and";
  parts: [ShouldInclude, ...DirectiveCondition[]];
}
export type OrNode = {
  kind: "or";
  parts: ShouldInclude[];
  /** A fragment's condition, shared by its fields. */
  fragment: boolean;
};

/** A planned condition: plan data, or always. */
export type PlannedCond = Cond | Always;

export const ALWAYS_INCLUDE: Always = {
  kind: "true"
};

/**
 * Maps (fieldNodes, fieldNode) to that node's skip/include condition.
 *
 * Keyed by (fieldNodes, fieldNode) rather than FieldNode alone because
 * the same AST node can be collected in multiple places with different
 * conditions.
 */
const shouldIncludeByFieldNodes = new WeakMap<
  FieldNode[],
  Map<FieldNode, ShouldInclude>
>();

export function getFieldNodeShouldInclude(
  fieldNodes: FieldNode[],
  fieldNode: FieldNode
): ShouldInclude | undefined {
  return shouldIncludeByFieldNodes.get(fieldNodes)?.get(fieldNode);
}

export function setFieldNodeShouldInclude(
  fieldNodes: FieldNode[],
  fieldNode: FieldNode,
  shouldInclude: ShouldInclude
) {
  let shouldIncludeByNode = shouldIncludeByFieldNodes.get(fieldNodes);
  if (!shouldIncludeByNode) {
    shouldIncludeByNode = new Map();
    shouldIncludeByFieldNodes.set(fieldNodes, shouldIncludeByNode);
  }
  shouldIncludeByNode.set(fieldNode, shouldInclude);
}

export function createFragmentShouldInclude(
  firstBranch: ShouldInclude
): OrNode {
  return { kind: "or", parts: [firstBranch], fragment: true };
}

export function addFragmentShouldIncludeBranch(
  node: OrNode,
  branch: ShouldInclude
) {
  if (!node.parts.includes(branch)) {
    node.parts.push(branch);
  }
}

/**
 * Combines `shouldInclude` with the selection's directives using `&&`.
 */
export function andShouldInclude(
  shouldInclude: ShouldInclude,
  condition: SelectionCondition
): ShouldInclude {
  if (condition.kind === "true") {
    return shouldInclude;
  }
  if (shouldInclude.kind === "and") {
    const key = conditionKey(condition);
    if (
      shouldInclude.parts.some(
        (part, index) => index > 0 && conditionKey(part) === key
      )
    ) {
      return shouldInclude;
    }
    return { kind: "and", parts: [...shouldInclude.parts, condition] };
  }
  return { kind: "and", parts: [shouldInclude, condition] };
}

/**
 * Plans the condition under which at least one of the field nodes is
 * included; undefined when always. The OR for a field stays inline; a
 * fragment's OR with several branches becomes a shared condition
 * (`context.conditions`), hash-consed by content.
 */
export function planFieldNodesCondition(
  context: CompilationContext,
  fieldNodes: FieldNode[]
): Cond | undefined {
  let planned: PlannedCond;
  if (fieldNodes.length === 1) {
    planned = planFieldNodeCondition(context, fieldNodes, fieldNodes[0]);
  } else {
    const branches = fieldNodes.map(
      (fieldNode) =>
        getFieldNodeShouldInclude(fieldNodes, fieldNode) ?? ALWAYS_INCLUDE
    );
    planned = planCondition(context, {
      kind: "or",
      parts: branches,
      fragment: false
    });
  }
  return planned.kind === "true" ? undefined : planned;
}

function planFieldNodeCondition(
  context: CompilationContext,
  fieldNodes: FieldNode[],
  fieldNode: FieldNode
): PlannedCond {
  return planCondition(
    context,
    getFieldNodeShouldInclude(fieldNodes, fieldNode) ?? ALWAYS_INCLUDE
  );
}

export function getFieldNodesConditionKey(
  context: CompilationContext,
  fieldNodes: FieldNode[]
): string {
  if (fieldNodes.length === 1) {
    const node = fieldNodes[0];
    const id = getFieldNodeId(context, node);
    const condition = planFieldNodeCondition(context, fieldNodes, node);
    // The prefix distinguishes the common case from serialized tuples.
    return condition.kind === "true"
      ? "#" + id
      : JSON.stringify([[id, condition]]);
  }
  return JSON.stringify(
    fieldNodes.map((fieldNode) => [
      getFieldNodeId(context, fieldNode),
      planFieldNodeCondition(context, fieldNodes, fieldNode)
    ])
  );
}

// The normalized IR retains the grouping of the source used by the old keys.
// In particular, a directive with both comparisons is distinct from an AND
// assembled from two separate directives.
function conditionKey(condition: ShouldInclude | PlannedCond): string {
  return JSON.stringify(condition);
}

function planCondition(
  context: CompilationContext,
  node: ShouldInclude
): PlannedCond {
  if (node.kind === "and") {
    const [parent, ...directives] = node.parts;
    const plannedParent = planCondition(context, parent);
    if (plannedParent.kind === "true") {
      return directives.length === 1
        ? directives[0]
        : { kind: "and", parts: directives };
    }
    const parentKey = conditionKey(plannedParent);
    const parts = [
      plannedParent,
      ...directives.filter((part) => conditionKey(part) !== parentKey)
    ];
    return parts.length === 1 ? plannedParent : { kind: "and", parts };
  }
  if (node.kind !== "or") {
    return node;
  }
  const cached = context.resolvedOrNodes.get(node);
  if (cached !== undefined) {
    return cached;
  }

  const distinct = new Map<string, Cond>();
  for (const branch of node.parts) {
    const condition = planCondition(context, branch);
    if (condition.kind === "true") {
      if (node.fragment) {
        context.resolvedOrNodes.set(node, ALWAYS_INCLUDE);
      }
      return ALWAYS_INCLUDE;
    }
    distinct.set(conditionKey(condition), condition);
  }

  const parts = [...distinct.values()];
  if (parts.length === 1) {
    if (node.fragment) {
      context.resolvedOrNodes.set(node, parts[0]);
    }
    return parts[0];
  }
  const result: OrCond = { kind: "or", parts };
  if (!node.fragment) {
    return result;
  }
  // Fragment conditions are computed once per execution; equal ones share
  // an entry.
  const key = conditionKey(result);
  let id = context.conditionIndexByKey.get(key);
  if (id === undefined) {
    id = context.conditions.length;
    context.conditions.push(result);
    context.conditionIndexByKey.set(key, id);
  }
  const resolved: Cond = { kind: "shared", id };
  context.resolvedOrNodes.set(node, resolved);
  return resolved;
}

/**
 * Compiles the selection's @skip and @include directives into condition IR.
 */
export function planSkipInclude(
  compilationContext: CompilationContext,
  node: SelectionNode
): SelectionCondition {
  // minor optimization to avoid compilation if there are no directives
  if (node.directives == null || node.directives.length < 1) {
    return ALWAYS_INCLUDE;
  }

  return planSkipIncludeDirectiveValues(compilationContext, node.directives);
}

function planSkipIncludeDirectiveValues(
  compilationContext: CompilationContext,
  directives: readonly DirectiveNode[]
): SelectionCondition {
  const skipDirective = directives.find(
    (it) => it.name.value === GraphQLSkipDirective.name
  );
  const includeDirective = directives.find(
    (it) => it.name.value === GraphQLIncludeDirective.name
  );

  const skip = skipDirective
    ? planSkipIncludeDirective(compilationContext, skipDirective)
    : undefined;
  const include = includeDirective
    ? planSkipIncludeDirective(compilationContext, includeDirective)
    : undefined;

  return skip || include
    ? { kind: "directive", skip, include }
    : ALWAYS_INCLUDE;
}

function planSkipIncludeDirective(
  compilationContext: CompilationContext,
  directive: DirectiveNode
): BoolValue {
  const ifNode = directive.arguments?.find((it) => it.name.value === "if");
  if (ifNode == null) {
    throw new GraphQLError(
      `Directive '${directive.name.value}' is missing required arguments: 'if'`,
      getGraphQLErrorOptions([directive])
    );
  }

  switch (ifNode.value.kind) {
    case Kind.VARIABLE:
      validateSkipIncludeVariableType(compilationContext, ifNode.value);
      return { kind: "variable", name: ifNode.value.name.value };
    case Kind.BOOLEAN: {
      // A hand-built document can hold any value here.
      const value: unknown = ifNode.value.value;
      if (typeof value !== "boolean") {
        throw new GraphQLError(
          `Argument 'if' on Directive '${
            directive.name.value
          }' has an invalid value of type '${typeof value}'. Expected type 'Boolean!'`,
          getGraphQLErrorOptions([ifNode])
        );
      }
      return { kind: "literal", value };
    }
    default:
      throw new GraphQLError(
        `Argument 'if' on Directive '${
          directive.name.value
        }' has an invalid value (${valueFromASTUntyped(
          ifNode.value
        )}). Expected type 'Boolean!'`,
        getGraphQLErrorOptions([ifNode])
      );
  }
}

/**
 * Validate the skip and include directive's argument values at compile time.
 *
 * This validation step is required as these directives are part of an
 * implicit schema in GraphQL.
 *
 * @param compilationContext {CompilationContext}
 * @param variable {VariableNode} the variable used in 'if' argument of the skip/include directive
 */
function validateSkipIncludeVariableType(
  compilationContext: CompilationContext,
  variable: VariableNode
) {
  const variableDefinition =
    compilationContext.operation.variableDefinitions?.find(
      (it) => it.variable.name.value === variable.name.value
    );
  if (variableDefinition == null) {
    throw new GraphQLError(
      `Variable '${variable.name.value}' is not defined`,
      getGraphQLErrorOptions([variable])
    );
  }

  // Part of Spec text: https://spec.graphql.org/June2018/#sec-All-Variable-Usages-are-Allowed
  if (
    !(
      // The variable definition is a Non-nullable Boolean type
      (
        (variableDefinition.type.kind === Kind.NON_NULL_TYPE &&
          variableDefinition.type.type.kind === Kind.NAMED_TYPE &&
          variableDefinition.type.type.name.value === "Boolean") ||
        // or the variable definition is a nullable Boolean type with a non-null default value
        (variableDefinition.type.kind === Kind.NAMED_TYPE &&
          variableDefinition.type.name.value === "Boolean" &&
          variableDefinition.defaultValue != null &&
          variableDefinition.defaultValue.kind !== Kind.NULL)
      )
    )
  ) {
    throw new GraphQLError(
      `Variable '${variable.name.value}' of type '${typeNodeToString(
        variableDefinition.type
      )}' used in position expecting type 'Boolean!'`,
      getGraphQLErrorOptions([variableDefinition])
    );
  }
}

/**
 * Print the string representation of the TypeNode for error messages
 *
 * @param type {TypeNode} type node to be converted to string representation
 */
function typeNodeToString(type: TypeNode): string {
  switch (type.kind) {
    case Kind.NAMED_TYPE:
      return type.name.value;
    case Kind.NON_NULL_TYPE:
      return `${typeNodeToString(type.type)}!`;
    case Kind.LIST_TYPE:
      return `[${typeNodeToString(type.type)}]`;
  }
}
