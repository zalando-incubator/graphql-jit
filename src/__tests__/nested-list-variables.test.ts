import {
  assertScalarType,
  buildSchema,
  execute,
  parse,
  versionInfo
} from "graphql";
import { compileQuery, isCompiledQuery } from "../index";

describe("nested list variables", () => {
  test.each([
    ["built-in scalar", { a: "bad" }, ".a", '"bad"'],
    [
      "nested list item",
      { items: [[{ a: 1 }], [{ a: "bad" }]] },
      ".items[1][0].a",
      '"bad"'
    ],
    ["singleton list item", { items: { a: "bad" } }, ".items.a", '"bad"'],
    ["enum", { items: [[{ choice: "BAD" }]] }, ".items[0][0].choice", '"BAD"'],
    [
      "custom scalar",
      { items: [[{ custom: "bad" }]] },
      ".items[0][0].custom",
      '"bad"'
    ],
    ["invalid object", { items: [[42]] }, ".items[0][0]", "42"],
    ["unknown field", { items: [[{ extra: 42 }]] }, ".items[0][0]", '"extra"']
  ])(
    "identifies the variable and input path for a %s error",
    async (_name, filter, path, detail) => {
      const schema = buildSchema(`
      scalar Custom
      enum Choice { GOOD }
      input Filter { a: Int, items: [[Item]] }
      input Item { a: Int, choice: Choice, custom: Custom }
      type Query { x(i: Filter): Int }
    `);
      const rejectInput = () => {
        throw new Error('Cannot coerce "bad"');
      };
      Object.assign(assertScalarType(schema.getType("Custom")), {
        parseValue: rejectInput,
        coerceInputValue: rejectInput
      });
      const document = parse("query ($filter: Filter) { x(i: $filter) }");
      const variableValues = { filter };
      const expected = await execute({ schema, document, variableValues });
      const compiled = compileQuery(schema, document);
      if (!isCompiledQuery(compiled)) throw compiled;
      const actual = await compiled.query(undefined, undefined, variableValues);
      const identify = ({
        data,
        errors
      }: Awaited<ReturnType<typeof execute>>) => ({
        data,
        errors: errors?.map(({ message, locations, path: errorPath }) => ({
          variable: /^Variable ("\$\w+")/.exec(message)?.[1],
          detail: message.includes(detail),
          locations,
          path: errorPath
        }))
      });
      expect(expected.errors).toHaveLength(1);
      expect(expected.errors?.[0].message).toContain(
        versionInfo.major >= 17 ? `at ${path}:` : `at "filter${path}";`
      );
      expect(identify(actual)).toEqual(identify(expected));
      expect(actual.errors?.[0].message).toContain(`at "filter${path}";`);
    }
  );

  test("compiles deeply nested list variables in linear size", () => {
    const schema = buildSchema("type Query { f: Int }");
    const depth = 30;
    const type = "[".repeat(depth) + "Int" + "]".repeat(depth);
    const document = parse(`query ($v: ${type}) { f }`);

    const NativeFunction = Function;
    let coercerChars = 0;
    const constructor = jest
      .spyOn(globalThis, "Function")
      .mockImplementation((...args: string[]) => {
        const source = args.at(-1);
        if (source?.includes("function getVariables("))
          coercerChars = source.length;
        return NativeFunction(...args);
      });

    const start = Date.now();
    try {
      const compiled = compileQuery(schema, document);
      expect(isCompiledQuery(compiled)).toBe(true);
    } finally {
      constructor.mockRestore();
    }
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(200);
    expect(coercerChars).toBeGreaterThan(0);
    expect(coercerChars).toBeLessThan(50000);
  });

  test("coerces a single value into nested lists at depth 2 and 3", async () => {
    const schema = buildSchema(`
      type Query {
        d2(v: [[Int]]): String
        d3(v: [[[Int]]]): String
      }
    `);
    const queryType = schema.getQueryType();
    if (!queryType) {
      throw new Error("Expected query type");
    }
    const fields = queryType.getFields();
    fields.d2.resolve = (_src, args) => JSON.stringify(args.v);
    fields.d3.resolve = (_src, args) => JSON.stringify(args.v);

    for (const [query, expected] of [
      ["query ($v: [[Int]]) { d2(v: $v) }", { d2: "[[1]]" }],
      ["query ($v: [[[Int]]]) { d3(v: $v) }", { d3: "[[[1]]]" }]
    ] as const) {
      const document = parse(query);
      const compiled = compileQuery(schema, document);
      if (!isCompiledQuery(compiled)) {
        throw new Error("Expected compiled query");
      }
      const jitResult = await compiled.query({}, {}, { v: 1 });
      const refResult = await execute({
        schema,
        document,
        variableValues: { v: 1 }
      });
      expect(jitResult).toEqual({ data: expected });
      expect(jitResult).toEqual(refResult);
    }
  });

  test("reports nested list error paths", async () => {
    const schema = buildSchema(`
      input In { a: Int! }
      type Query {
        nums(v: [[Int!]]): String
        objs(v: [[In]]): String
      }
    `);

    const numsDoc = parse("query ($v: [[Int!]]) { nums(v: $v) }");
    const numsCompiled = compileQuery(schema, numsDoc);
    if (!isCompiledQuery(numsCompiled)) {
      throw new Error("Expected compiled query");
    }
    const numsRes = await numsCompiled.query({}, {}, { v: [[1], [null]] });
    expect(numsRes.errors?.[0].message).toContain("at value[1][0].");

    const objsDoc = parse("query ($v: [[In]]) { objs(v: $v) }");
    const objsCompiled = compileQuery(schema, objsDoc);
    if (!isCompiledQuery(objsCompiled)) {
      throw new Error("Expected compiled query");
    }
    const r0 = await objsCompiled.query({}, {}, { v: { a: null } });
    expect(r0.errors?.[0].message).toContain("at value.a.");
    const r1 = await objsCompiled.query({}, {}, { v: [{ a: null }] });
    expect(r1.errors?.[0].message).toContain("at value[0].a.");
    const r2 = await objsCompiled.query({}, {}, { v: [[{ a: null }]] });
    expect(r2.errors?.[0].message).toContain("at value[0][0].a.");
  });
});
