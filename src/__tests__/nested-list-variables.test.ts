import { buildSchema, execute, parse } from "graphql";
import { compileQuery, isCompiledQuery } from "../index";

describe("nested list variables", () => {
  test("compiles deeply nested list variables in linear size", () => {
    const schema = buildSchema("type Query { f: Int }");
    const depth = 30;
    const type = "[".repeat(depth) + "Int" + "]".repeat(depth);
    const document = parse(`query ($v: ${type}) { f }`);

    const origApply = Function.apply;
    let coercerChars = 0;
    Function.apply = function (this: any, thisArg: any, args?: any) {
      if (this === Function && Array.isArray(args)) {
        coercerChars = Math.max(
          coercerChars,
          String(args[args.length - 1]).length
        );
      }
      return origApply.call(this, thisArg, args);
    };

    const start = Date.now();
    try {
      const compiled = compileQuery(schema, document);
      expect(isCompiledQuery(compiled)).toBe(true);
    } finally {
      Function.apply = origApply;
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
