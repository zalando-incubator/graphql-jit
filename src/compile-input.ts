import {
  type GraphQLInputType,
  isInputObjectType,
  isLeafType,
  isListType,
  isNonNullType
} from "graphql";
import type { InputExpr } from "./ir/plan.js";

/**
 * A custom scalar literal from the document that parses to an object.
 *
 * GraphQL-JS parses literals on every execution, so each resolver call gets
 * its own value. A value parsed at compile time would instead be shared by
 * every execution of the compiled query, and a resolver that mutates it would
 * change it for the following executions.
 *
 * The literal is parsed twice when compiling, and `value` and `again` are the
 * results. `planInputValue` describes a copy of `value` when `planCopy`
 * can make one. Otherwise it references a fresh parse at execution time.
 */
export class ScalarLiteral {
  constructor(
    readonly value: unknown,
    readonly again: unknown,
    readonly parse: () => unknown
  ) {}
}

/** Whether a value can be mutated, so that it must not be shared. */
export function isMutable(value: unknown): boolean {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

type Bind<Ref> = (value: unknown) => Ref;

/**
 * Plans a coerced input expression. Lists and input objects are inlined,
 * so every execution gets fresh containers that variables can
 * be written into. Scalar and enum values are internal values that need not be
 * serializable (bigint, Date, class instances...), so non-primitive ones are
 * stored outside the source with `bind`, which returns a dependency reference.
 * A `ScalarLiteral` is copied with `planCopy` if it can be. Otherwise,
 * `parseLiteral` supplies a reference to the value parsed at execution time.
 */
export function planInputValue<Ref>(
  val: any,
  type: GraphQLInputType,
  bind: Bind<Ref>,
  parseLiteral?: (literal: ScalarLiteral) => Ref
): InputExpr<Ref> {
  return planInput<Ref>(val, val, type, bind, (value) => {
    if (!(value instanceof ScalarLiteral)) {
      return planShared(value, bind);
    }
    const copy = planCopy(value.value, value.again, bind);
    if (copy !== undefined) {
      return copy;
    }
    /* istanbul ignore if */
    if (!parseLiteral) {
      throw new Error("Unexpected custom scalar literal.");
    }
    return { kind: "bound", ref: parseLiteral(value) };
  });
}

/**
 * Like `planInputValue`, for a value coerced from a literal: `value` and
 * `again` are the results of coercing it twice. Returns undefined if a scalar
 * value cannot be copied with `planCopy`, in which case the literal has to
 * be coerced again for every execution.
 */
export function planInputCopy<Ref>(
  value: unknown,
  again: unknown,
  type: GraphQLInputType,
  bind: Bind<Ref>
): InputExpr<Ref> | undefined {
  let copied = true;
  const expr = planInput<Ref>(value, again, type, bind, (leaf, leafAgain) => {
    const copy = planCopy(leaf, leafAgain, bind);
    if (copy === undefined) {
      copied = false;
      return { kind: "undefined" };
    }
    return copy;
  });
  return copied ? expr : undefined;
}

function planInput<Ref>(
  val: any,
  again: any,
  type: GraphQLInputType,
  bind: Bind<Ref>,
  planLeaf: (value: unknown, again: unknown) => InputExpr<Ref>
): InputExpr<Ref> {
  if (val == null) {
    return val === null ? { kind: "null" } : { kind: "undefined" };
  }
  if (isNonNullType(type)) {
    return planInput(val, again, type.ofType, bind, planLeaf);
  }
  if (isLeafType(type)) {
    return planLeaf(val, again);
  }
  if (isListType(type)) {
    if (Object.getPrototypeOf(val) !== Array.prototype) {
      // a programmatic default that is not a plain array, e.g. an array
      // subclass, is passed as is, like GraphQL.js does
      return { kind: "bound", ref: bind(val) };
    }
    const items = Array.from<InputExpr<Ref>, InputExpr<Ref> | null>(
      val.map((item: unknown, i: number) =>
        planInput(item, again?.[i], type.ofType, bind, planLeaf)
      ),
      (item) => item ?? null
    );
    // Match upstream array literals, where the last hole was a trailing comma.
    if (items.at(-1) === null) {
      items.pop();
    }
    return { kind: "list", items };
  }
  if (isInputObjectType(type)) {
    const proto = Object.getPrototypeOf(val);
    if (proto !== Object.prototype && proto !== null) {
      // a programmatic default that is a class instance is passed as is,
      // like GraphQL.js does
      return { kind: "bound", ref: bind(val) };
    }
    const fields = type.getFields();
    const entries: { key: string; value: InputExpr<Ref> }[] = [];
    for (const key of Object.keys(val)) {
      // unknown keys of a programmatic default are passed as is
      const value = fields[key]
        ? planInput(val[key], again?.[key], fields[key].type, bind, planLeaf)
        : { kind: "bound" as const, ref: bind(val[key]) };
      entries.push({ key, value });
    }
    return { kind: "object", nullProto: false, entries };
  }
  /* istanbul ignore next */
  throw new Error(`Unexpected input type: "${type}".`);
}

/**
 * Emits a value that every execution shares: primitives are inlined and other
 * values are bound.
 */
function planShared<Ref>(value: unknown, bind: Bind<Ref>): InputExpr<Ref> {
  switch (typeof value) {
    case "number":
      return { kind: "number", value };
    case "string":
      return { kind: "string", value };
    case "boolean":
      return { kind: "bool", value };
    case "undefined":
      return { kind: "undefined" };
    default:
      return value === null
        ? { kind: "null" }
        : { kind: "bound", ref: bind(value) };
  }
}

/**
 * Emits an expression that builds a value parsed from a literal, given `a`
 * and `b`, the results of parsing it twice.
 *
 * What is the same in both is what parsing returns every time: it is shared,
 * as GraphQL-JS shares it too. Objects that parsing creates anew are copied
 * when they are dates, arrays or plain objects with plain data properties, so
 * that every execution gets its own without parsing again. Returns undefined
 * for any other object, such as a class instance, and when `a` and `b`
 * differ.
 */
function planCopy<Ref>(
  a: unknown,
  b: unknown,
  bind: Bind<Ref>
): InputExpr<Ref> | undefined {
  const copied = new Set<object>();

  function copy(a: unknown, b: unknown): InputExpr<Ref> | undefined {
    if (Object.is(a, b)) {
      return planShared(a, bind);
    }
    if (
      typeof a !== "object" ||
      a === null ||
      typeof b !== "object" ||
      b === null ||
      // an object found twice would be copied twice
      copied.has(a) ||
      copied.has(b)
    ) {
      return undefined;
    }
    copied.add(a);
    copied.add(b);
    const proto = Object.getPrototypeOf(a);
    const keys = Reflect.ownKeys(a);
    if (
      proto !== Object.getPrototypeOf(b) ||
      !Object.isExtensible(a) ||
      !Object.isExtensible(b) ||
      !sameKeys(keys, Reflect.ownKeys(b))
    ) {
      return undefined;
    }
    if (proto === Date.prototype) {
      const time = (a as Date).getTime();
      return keys.length === 0 && Object.is(time, (b as Date).getTime())
        ? { kind: "date", time }
        : undefined;
    }
    if (proto === Array.prototype) {
      const length = (a as unknown[]).length;
      // holes and properties other than items and length are not copied
      if (keys.length !== length + 1) {
        return undefined;
      }
      const items = [];
      for (let i = 0; i < length; i++) {
        const item = copyProperty(a, b, String(i));
        if (item === undefined) {
          return undefined;
        }
        items.push(item);
      }
      return { kind: "list", items };
    }
    if (proto === Object.prototype || proto === null) {
      const entries = [];
      for (const key of keys) {
        if (typeof key !== "string") {
          return undefined;
        }
        const value = copyProperty(a, b, key);
        if (value === undefined) {
          return undefined;
        }
        entries.push({ key, value });
      }
      return { kind: "object", nullProto: proto === null, entries };
    }
    return undefined;
  }

  function copyProperty(
    a: object,
    b: object,
    key: string
  ): InputExpr<Ref> | undefined {
    const da = Object.getOwnPropertyDescriptor(a, key);
    const db = Object.getOwnPropertyDescriptor(b, key);
    if (!isPlainData(da) || !isPlainData(db)) {
      return undefined;
    }
    return copy(da.value, db.value);
  }

  return copy(a, b);
}

/** Whether a property is one that an object or array literal creates. */
function isPlainData(
  descriptor: PropertyDescriptor | undefined
): descriptor is PropertyDescriptor {
  return (
    descriptor !== undefined &&
    "value" in descriptor &&
    descriptor.writable === true &&
    descriptor.enumerable === true &&
    descriptor.configurable === true
  );
}

function sameKeys(
  a: ReadonlyArray<string | symbol>,
  b: ReadonlyArray<string | symbol>
): boolean {
  return a.length === b.length && a.every((key, i) => key === b[i]);
}
