// ---------------------------------------------------------------------------
// Execution plan (OperationPlan): what the operation does, in GraphQL terms.
//
// Plain data. No generated names, slots, hoisting, scopes, error messages or
// response paths: those are derived from the tree position by Rust lowering.
// Query AST field nodes are referenced by index into `nodes`, and schema
// types and fields by name.
// Non-data values (resolver functions, serializers, literal argument values,
// resolve-info inputs) are kept by the planner in a separate environment keyed
// by field id or type name.
// ---------------------------------------------------------------------------

export type TypeName = string;
export type ResponseKey = string;

/** Index into OperationPlan.nodes. */
export type NodeId = number;
/** FieldPlan.id: dense operation-local id, assigned as fields are collected. */
export type FieldId = number;
/** Index into OperationPlan.conditions. */
export type CondId = number;
/** Index into OperationPlan.procedures. */
export type ProcId = number;

export type OperationPlan = {
  operation: "query" | "mutation" | "subscription";
  /**
   * Root object type. Every root field is resolved: fields without a
   * resolver get one that reads the property.
   */
  root: TypeName;
  fields: FieldPlan[];
  /** Shared completions of a concrete type of an abstract field. */
  procedures: Procedure[];
  /** Fragment-spread conditions shared by several fields. */
  conditions: OrCond[];
  /** Query AST field nodes: field name and location. */
  nodes: AstField[];
};

export type AstField = { name: string; line?: number; column?: number };

/** ExecuteField for one response key of a selection set. */
export type FieldPlan = {
  id: FieldId;
  key: ResponseKey;
  /** Field name in the schema, on the enclosing object type. */
  name: string;
  nodes: NodeId[];
  /** Absent: always included. */
  include?: Cond;
  /**
   * Present: the value is the result of calling the field resolver with
   * these arguments. Absent: the property `name` of the parent value is
   * completed in place.
   */
  resolver?: Args;
  value: Value;
};

/** CompleteValue by output type. `nonNull` marks a Non-Null wrapper. */
export type Value =
  | { kind: "typename" }
  | LeafValue
  | ObjectValue
  | AbstractValue
  | ListValue;

export type LeafValue = {
  kind: "leaf";
  type: TypeName;
  nonNull?: true;
  /** Returned without serialization (disableLeafSerialization). */
  raw?: true;
};

export type ObjectValue = {
  kind: "object";
  type: TypeName;
  nonNull?: true;
  /** The type's isTypeOf hook is checked. */
  isTypeOf?: true;
  fields: FieldPlan[];
};

export type AbstractValue = {
  kind: "abstract";
  type: TypeName;
  nonNull?: true;
  /** Uses the default resolver without any possible-type hooks. */
  sync?: true;
  /** One per possible type, in schema order. */
  cases: Case[];
};

export type ListValue = { kind: "list"; nonNull?: true; item: Value };

/** A concrete type of an abstract value: completed in place or by a procedure. */
export type Case = ObjectValue | ProcCall;

export type ProcCall = { kind: "call"; type: TypeName; proc: ProcId };

/**
 * The completion of `type` for the field nodes `nodes`, shared by every
 * abstract position with the same field nodes and per-node conditions.
 * If isTypeOf is checked, nullability must also match. The response path
 * is a runtime parameter.
 */
export type Procedure = { type: TypeName; nodes: NodeId[]; value: ObjectValue };

export type Cond =
  | { kind: "directive"; skip?: BoolValue; include?: BoolValue }
  | { kind: "and"; parts: Cond[] }
  | OrCond
  | { kind: "shared"; id: CondId };

export type OrCond = { kind: "or"; parts: Cond[] };

export type Loc = { line: number; column: number };

/**
 * Arguments of a resolver call. `literal` refs index the external values
 * bound for this field (in the planner's environment).
 */
export type Args = {
  values?: { name: string; value: InputExpr<ArgRef> }[];
  /** Number of external values bound while planning (some may be unused). */
  literals?: number;
  /** Custom scalar literals parsed at execution time. */
  parsed?: {
    arg: string;
    type: string;
    /** The literal as printed in the query. */
    printed: string;
    at: Loc[];
    /** Literal index of the parse function. */
    parse: number;
  }[];
  /** Arguments (or parts of them) read from variables. */
  variables?: {
    variable: string;
    /** Property path inside the arguments object. */
    path: string[];
    /** The argument is of a non-null type. */
    nonNull?: { nullMessage: string; missingMessage?: string; at: Loc[] };
  }[];
};

export type ArgRef =
  | { kind: "literal"; index: number }
  // The per-execution result of `parsed[index]`.
  | { kind: "parsed"; index: number };

export type BoolValue =
  | { kind: "literal"; value: boolean }
  | { kind: "variable"; name: string };

export type InputExpr<Ref> =
  | { kind: "null" }
  | { kind: "undefined" }
  | { kind: "bool"; value: boolean }
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  // A null entry is an array hole from a sparse programmatic default.
  | { kind: "list"; items: (InputExpr<Ref> | null)[] }
  | { kind: "date"; time: number }
  | {
      kind: "object";
      nullProto: boolean;
      entries: { key: string; value: InputExpr<Ref> }[];
    }
  | { kind: "bound"; ref: Ref }
  | { kind: "boundCall"; ref: Ref };
