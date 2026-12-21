import {
  assertObjectType,
  assertScalarType,
  assertUnionType,
  buildSchema,
  execute,
  parse
} from "graphql";
import { compileQuery, isCompiledQuery } from "../execution";

async function withTimeout<T>(result: T | Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Execution did not settle")),
          200
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const original = Object.assign(new Error("completion failed"), {
  extensions: { code: "TEST_FAILURE" }
});

test.each([
  ["[Int]", false],
  ["[[Int!]]", null],
  ["[[Int!]!]!", undefined],
  ["[[Int!]!]", 0],
  ["[[Int!]]", ""]
] as const)(
  "locates a rejected %s item with reason %p",
  async (type, reason) => {
    const schema = buildSchema(`type Query { value: ${type}, ok: Int }`);
    assertObjectType(schema.getQueryType()).getFields().value.resolve = () => {
      const list = [Promise.reject(reason), 2];
      return type === "[Int]" ? list : [list, [3]];
    };
    const document = parse("{ list: value ok }");
    const rootValue = { ok: 7 };
    const expected = await withTimeout(
      execute({ schema, document, rootValue })
    );
    expect(expected.errors).toHaveLength(1);
    const compiled = compileQuery(schema, document);
    if (!isCompiledQuery(compiled)) throw compiled;
    const actual = await withTimeout(compiled.query(rootValue, undefined, {}));
    expect(JSON.parse(JSON.stringify(actual))).toEqual(
      JSON.parse(JSON.stringify(expected))
    );
  }
);

function fail(): never {
  throw original;
}

test.each([
  ["concrete field", "Cat", "{ value { n } ok }", false],
  [
    "inline concrete field",
    "Wrapper",
    "{ value { alias: cat { n } ok } ok }",
    original
  ],
  ["nested non-null item", "[[Cat!]!]!", "{ alias: value { n } ok }", original],
  ["abstract field", "Animal", "{ value { n } ok }", true],
  [
    "abstract procedure",
    "[Animal!]",
    "{ value { ...F } ok } fragment F on Cat { n }",
    false
  ],
  ["default abstract resolver", "Animal", "{ value { n } ok }", true],
  ["default abstract no match", "Animal", "{ value { n } ok }", false],
  ["default abstract rejection", "[Animal!]", "{ value { n } ok }", original],
  ["resolveType rejection", "Animal!", "{ value { n } ok }", true]
] as const)("awaits type hooks: %s", async (name, type, query, verdict) => {
  const schema = buildSchema(`
    type Query { value: ${type}, ok: Int }
    type Wrapper { cat: Cat!, ok: Int }
    union Animal = Cat | Dog
    type Cat { n: Int }
    type Dog { n: Int }
  `);
  const contextValue = { token: true };
  const cat = { n: 5 };
  const value = type.startsWith("[[")
    ? [[cat]]
    : type.startsWith("[")
      ? [cat]
      : type === "Wrapper"
        ? { cat, ok: 9 }
        : cat;
  const rootValue = { value, ok: 7 };
  const resolveN = jest.fn(async (source) => source.n);
  const catType = assertObjectType(schema.getType("Cat"));
  catType.getFields().n.resolve = resolveN;
  const check = jest.fn<
    ReturnType<NonNullable<typeof catType.isTypeOf>>,
    Parameters<NonNullable<typeof catType.isTypeOf>>
  >(() => {
    const promise =
      verdict instanceof Error
        ? Promise.reject(verdict)
        : Promise.resolve(verdict);
    // Suppress unhandled rejections if a regressed executor ignores the hook.
    void promise.catch(() => undefined);
    return promise;
  });
  catType.isTypeOf = check;
  if (!name.startsWith("default")) {
    assertUnionType(schema.getType("Animal")).resolveType = () => {
      const promise =
        name === "resolveType rejection"
          ? Promise.reject(original)
          : Promise.resolve("Cat");
      void promise.catch(() => undefined);
      return promise;
    };
  }
  const document = parse(query);
  const expected = await withTimeout(
    execute({ schema, document, rootValue, contextValue })
  );
  const expectedCalls = [check.mock.calls.length, resolveN.mock.calls.length];
  check.mockClear();
  resolveN.mockClear();
  const compiled = compileQuery(schema, document);
  if (!isCompiledQuery(compiled)) throw compiled;
  const actual = await withTimeout(compiled.query(rootValue, contextValue, {}));
  expect(JSON.parse(JSON.stringify(actual))).toEqual(
    JSON.parse(JSON.stringify(expected))
  );
  expect([check.mock.calls.length, resolveN.mock.calls.length]).toEqual(
    expectedCalls
  );
  for (const [input, context, info] of check.mock.calls) {
    expect(input).toBe(cat);
    expect(context).toBe(contextValue);
    expect(info.fieldName).toBe(type === "Wrapper" ? "cat" : "value");
  }
});

test.each([
  [
    "nullable async field",
    "Animal",
    async () => ({}),
    "{ value { __typename } ok }"
  ],
  [
    "non-null async field",
    "Animal!",
    async () => ({}),
    "{ value { __typename } ok }"
  ],
  [
    "nullable sync item followed by a valid item",
    "[Animal]",
    async () => [{}, { kind: "Dog" }],
    "{ value { __typename } ok }"
  ],
  [
    "non-null promised item",
    "[Animal!]",
    () => [Promise.resolve({})],
    "{ value { __typename } ok }"
  ],
  [
    "nested promised item",
    "[[Animal!]]",
    () => [[Promise.resolve({})]],
    "{ value { __typename } ok }"
  ],
  ["sync field", "Animal", () => ({}), "{ value { __typename } ok }"],
  ["throwing isTypeOf", "Cat", async () => ({}), "{ value { n } ok }"],
  [
    "throwing inline isTypeOf",
    "Wrapper",
    async () => ({ cat: {} }),
    "{ value { alias: cat { n } ok } ok }"
  ],
  [
    "throwing inline getter",
    "Wrapper",
    async () => ({
      get ok() {
        return fail();
      }
    }),
    "{ value { alias: ok } ok }"
  ],
  [
    "throwing inline object getter",
    "Wrapper",
    () => ({
      get child() {
        return fail();
      }
    }),
    "{ value { alias: child { ok } ok } ok }"
  ],
  [
    "throwing iterator",
    "[Int]",
    async () => ({
      *[Symbol.iterator]() {
        yield Promise.resolve(1);
        fail();
      }
    }),
    "{ value ok }"
  ],
  [
    "throwing nested iterator",
    "[[Int]]",
    async () => [[1], { [Symbol.iterator]: fail }],
    "{ value ok }"
  ],
  ["throwing serialize", "Custom", async () => ({}), "{ value ok }"],
  [
    "throwing foreign then method",
    "Int",
    () => ({ then: fail }),
    "{ value ok }"
  ],
  [
    "throwing resolver then getter",
    "Int",
    () => ({
      get then() {
        return fail();
      }
    }),
    "{ value ok }"
  ]
] as const)(
  "locates completion errors: %s",
  async (_name, type, resolve, query) => {
    const schema = buildSchema(`
    type Query { value: ${type} ok: Int }
    type Wrapper { cat: Cat child: Wrapper! ok: Int }
    union Animal = Cat | Dog
    type Cat { n: Int }
    type Dog { n: Int }
    scalar Custom
  `);
    assertUnionType(schema.getType("Animal")).resolveType = (value) =>
      value.kind === "Dog" ? "Dog" : fail();
    assertObjectType(schema.getType("Cat")).isTypeOf = fail;
    Object.assign(assertScalarType(schema.getType("Custom")), {
      serialize: fail,
      coerceOutputValue: fail
    });
    assertObjectType(schema.getQueryType()).getFields().value.resolve = resolve;
    const document = parse(query);
    const rootValue = { ok: 7 };
    const expected = await withTimeout(
      execute({ schema, document, rootValue })
    );
    expect(expected.errors).toHaveLength(1);
    const compiled = compileQuery(schema, document);
    if (!isCompiledQuery(compiled)) throw compiled;
    const actual = await withTimeout(compiled.query(rootValue, undefined, {}));
    expect(JSON.parse(JSON.stringify(actual))).toEqual(
      JSON.parse(JSON.stringify(expected))
    );
    expect(actual.errors?.[0].originalError).toBe(original);
  }
);

test.each(["Animal", "Animal!"])(
  "settles a mutation after a throwing type hook (%s)",
  async (type) => {
    const schema = buildSchema(`
    type Query { unused: Int }
    type Mutation { first: ${type}, second: Int, third: Int }
    union Animal = Cat
    type Cat { n: Int }
  `);
    const events: string[] = [];
    const fields = assertObjectType(schema.getMutationType()).getFields();
    fields.first.resolve = async () => {
      events.push("first");
      return {};
    };
    fields.second.resolve = async () => {
      events.push("second");
      return 2;
    };
    fields.third.resolve = () => {
      events.push("third");
      return 3;
    };
    assertUnionType(schema.getType("Animal")).resolveType = fail;
    const document = parse("mutation { first { __typename } second third }");
    const expected = await withTimeout(execute({ schema, document }));
    const expectedEvents = events.splice(0);
    const compiled = compileQuery(schema, document);
    if (!isCompiledQuery(compiled)) throw compiled;

    const unhandled = jest.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const actual = await withTimeout(
        compiled.query(undefined, undefined, {})
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(JSON.parse(JSON.stringify(actual))).toEqual(
        JSON.parse(JSON.stringify(expected))
      );
      expect(events).toEqual(expectedEvents);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  }
);
