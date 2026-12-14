import { buildSchema, Kind, parse } from "graphql";
import { compileQuery, isCompiledQuery } from "../execution.js";
import {
  createResolveInfoThunk,
  fieldExpansionEnricher,
  isLeafField,
  type FieldExpansion,
  type ResolveInfoEnricherInput
} from "../resolve-info.js";

function thunkInput() {
  const schema = buildSchema("type Query { field: String }");
  const parentType = schema.getQueryType();
  const [operation] = parse("{ field }").definitions;
  if (!parentType || operation.kind !== Kind.OPERATION_DEFINITION) {
    throw new Error("Expected a query operation");
  }
  const [fieldNode] = operation.selectionSet.selections;
  if (fieldNode.kind !== Kind.FIELD) {
    throw new Error("Expected a field selection");
  }
  return {
    schema,
    parentType,
    fragments: {},
    operation,
    fieldName: "field",
    fieldNodes: [fieldNode],
    fieldType: parentType.getFields().field.type
  };
}

test("enricher keys that are not identifiers", () => {
  const input = thunkInput();
  const protoValue = { enriched: true };
  const thunk = createResolveInfoThunk(input, () => ({
    "a-b": "value",
    ["__proto__"]: protoValue
  }));

  const info = thunk(undefined, {}, undefined);

  expect(Object.hasOwn(info, "a-b")).toBe(true);
  expect(info["a-b"]).toBe("value");
  expect(Object.hasOwn(info, "__proto__")).toBe(true);
  expect(Object.getOwnPropertyDescriptor(info, "__proto__")).toEqual({
    value: protoValue,
    writable: true,
    enumerable: true,
    configurable: true
  });
  expect(Object.getPrototypeOf(info)).toBe(Object.prototype);

  const next = createResolveInfoThunk(input, () => ({
    "a-b": "next",
    ["__proto__"]: null
  }));
  expect(next(undefined, {}, undefined)).toMatchObject({ "a-b": "next" });
  expect(thunk(undefined, {}, undefined)["a-b"]).toBe("value");

  const reordered = createResolveInfoThunk(input, () => ({
    ["__proto__"]: null,
    "a-b": "last"
  }));
  expect(Object.keys(reordered(undefined, {}, undefined)).slice(-2)).toEqual([
    "__proto__",
    "a-b"
  ]);
});

test("captures proxy keys once and reads their current values in order", () => {
  const calls: string[] = [];
  const symbol = Symbol();
  let value = 0;
  const target = {
    [symbol]: true,
    get fieldName() {
      return ++value;
    },
    deleted: "original"
  };
  Object.defineProperty(target, "hidden", { value: true });
  const enrichment = new Proxy<Record<PropertyKey, unknown>>(target, {
    ownKeys(object) {
      calls.push("keys");
      return Reflect.ownKeys(object);
    },
    get(object, key, receiver) {
      calls.push(String(key));
      return Reflect.get(object, key, receiver);
    }
  });
  const thunk = createResolveInfoThunk(thunkInput(), () => {
    calls.push("enrich");
    return enrichment;
  });
  expect(calls).toEqual(["enrich", "keys"]);

  Reflect.deleteProperty(target, "deleted");
  Object.assign(target, { added: true });
  const first = thunk(undefined, {}, undefined);
  const second = thunk(undefined, {}, undefined);
  expect(calls).toEqual([
    "enrich",
    "keys",
    "fieldName",
    "deleted",
    "fieldName",
    "deleted"
  ]);
  expect(first).not.toBe(second);
  expect(first.fieldName).toBe(1);
  expect(second.fieldName).toBe(2);
  expect(Object.keys(first)[0]).toBe("fieldName");
  expect(Object.hasOwn(first, "deleted")).toBe(true);
  expect(first.deleted).toBeUndefined();
  for (const key of ["added", "hidden", symbol]) {
    expect(Object.hasOwn(first, key)).toBe(false);
  }
});

test("reads the sole fieldExpansion key at execution and returns fresh info", () => {
  let value = 0;
  const thunk = createResolveInfoThunk(thunkInput(), () => ({
    get fieldExpansion() {
      return ++value;
    }
  }));
  expect(value).toBe(0);
  const rootValue = {};
  const variableValues = { id: "one" };
  const path = { key: "field" };
  const first = thunk(rootValue, variableValues, path);
  const second = thunk(undefined, {}, undefined);

  expect(first).not.toBe(second);
  expect(first.rootValue).toBe(rootValue);
  expect(first.variableValues).toBe(variableValues);
  expect(first.path).toBe(path);
  expect(Object.getOwnPropertyDescriptor(first, "fieldExpansion")).toEqual({
    value: 1,
    writable: true,
    enumerable: true,
    configurable: true
  });
  expect(second.fieldExpansion).toBe(2);
});

test.each([
  ["null", null],
  ["undefined", undefined],
  ["string", "value"],
  ["array", ["value"]]
])("normalizes an invalid enricher return value (%s)", (_, value) => {
  const input = thunkInput();
  const plain = createResolveInfoThunk(input);
  const thunk = createResolveInfoThunk(input, () => value);
  const first = thunk(undefined, {}, undefined);
  expect(first).toStrictEqual(plain(undefined, {}, undefined));
  expect(first).not.toBe(thunk(undefined, {}, undefined));
});

test("propagates errors at the point the enricher or getter runs", () => {
  const input = thunkInput();
  const error = new Error("enrichment failed");
  expect(() => {
    createResolveInfoThunk(input, () => {
      throw error;
    });
  }).toThrow(error);
  const thunk = createResolveInfoThunk(input, () => ({
    get fieldExpansion() {
      throw error;
    }
  }));
  expect(() => thunk(undefined, {}, undefined)).toThrow(error);
});

test("copies branches and leaf markers in single-field expansions", () => {
  const schema = buildSchema(`
    type Query { root: Parent }
    type Parent { child: Child, constructor: Child }
    type Child { id: ID }
  `);
  const parentType = schema.getQueryType();
  const [operation] = parse(
    "{ root { child { id } constructor { id } } }"
  ).definitions;
  if (!parentType || operation.kind !== Kind.OPERATION_DEFINITION) {
    throw new Error("Expected a query operation");
  }
  const [fieldNode] = operation.selectionSet.selections;
  if (fieldNode.kind !== Kind.FIELD) {
    throw new Error("Expected a field selection");
  }
  const input = {
    schema,
    parentType,
    fragments: {},
    operation,
    fieldName: "root",
    fieldNodes: [fieldNode],
    returnType: parentType.getFields().root.type
  };

  const first = fieldExpansionEnricher(input).fieldExpansion as FieldExpansion;
  const second = fieldExpansionEnricher(input).fieldExpansion as FieldExpansion;
  const firstChild = first.Parent.child as FieldExpansion;
  const secondChild = second.Parent.child as FieldExpansion;

  expect(first).toEqual(second);
  expect(Object.hasOwn(first.Parent, "constructor")).toBe(true);
  expect(first.Parent).not.toBe(second.Parent);
  expect(firstChild.Child).not.toBe(secondChild.Child);
  expect(isLeafField(firstChild.Child.id)).toBe(true);
  expect(firstChild.Child.id).not.toBe(secondChild.Child.id);
  delete first.Parent.child;
  expect(second.Parent.child).toBe(secondChild);
  expect(fieldExpansionEnricher(input).fieldExpansion).toEqual(second);
});

test.each([false, true])(
  "expansion isolates resolver fields (forwarding wrapper: %s)",
  (wrap) => {
    const schema = buildSchema(`
    type Query { root: Parent }
    type Parent { child: Child }
    type Child { id: ID, name: String }
  `);
    const doc = parse(`
    { a: root { ...Part } b: root { ...Part } b: root { child { name } } }
    fragment Part on Parent { child { id } }
  `);
    const expansions: FieldExpansion[] = [];
    const queryType = schema.getQueryType();
    if (!queryType) throw new Error("Expected a query type");
    queryType.getFields().root.resolve = (_, __, ___, info) => {
      expansions.push(
        (info as typeof info & { fieldExpansion: FieldExpansion })
          .fieldExpansion
      );
      return { child: { id: "1", name: "example" } };
    };
    const calls: (string | undefined)[] = [];
    const resolverInfoEnricher = wrap
      ? (input: ResolveInfoEnricherInput) => {
          calls.push(input.fieldNodes[0].alias?.value);
          return fieldExpansionEnricher(input);
        }
      : fieldExpansionEnricher;
    const compiled = compileQuery(schema, doc, undefined, {
      resolverInfoEnricher
    });
    expect(calls).toEqual(wrap ? ["a", "b"] : []);
    if (!isCompiledQuery(compiled)) throw new Error("Expected a query");
    expect(compiled.query({}, {}, {})).toEqual({
      data: {
        a: { child: { id: "1" } },
        b: { child: { id: "1", name: "example" } }
      }
    });

    const [first, second] = expansions.map(
      (expansion) => (expansion.Parent.child as FieldExpansion).Child
    );
    expect(first).not.toBe(second);
    expect(first.id).not.toBe(second.id);
    expect(isLeafField(second.id)).toBe(true);
    expect(Object.keys(first)).toEqual(["id"]);
    expect(Object.keys(second)).toEqual(["id", "name"]);
  }
);
