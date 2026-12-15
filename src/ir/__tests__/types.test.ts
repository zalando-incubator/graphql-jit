import { buildSchema, parse } from "graphql";
import { compileQuery, isCompiledQuery } from "../../execution.js";
import type { OperationPlan } from "../plan.js";

// { hero { name } }: hero has a resolver, name is read from the hero value.
const plan: OperationPlan = {
  operation: "query",
  root: "Query",
  fields: [
    {
      id: 0,
      key: "hero",
      name: "hero",
      nodes: [0],
      resolver: {},
      value: {
        kind: "object",
        type: "Character",
        fields: [
          {
            id: 1,
            key: "name",
            name: "name",
            nodes: [1],
            value: { kind: "leaf", type: "String" }
          }
        ]
      }
    }
  ],
  procedures: [],
  conditions: [],
  nodes: [
    { name: "hero", line: 1, column: 3 },
    { name: "name", line: 1, column: 10 }
  ]
};

test("the plan is plain data", () => {
  expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
});

test("debug output is a formatted declaration and executes normally", () => {
  const schema = buildSchema(`
    type Character { name: String }
    type Query { hero: Character }
  `);
  let compiled: string | undefined;
  const result = compileQuery(schema, parse("{ hero { name } }"), undefined, {
    debug: {
      enabled: true,
      formatSourceCode: (source) => (compiled = source)
    }
  });
  if (!isCompiledQuery(result)) throw new Error(JSON.stringify(result.errors));
  expect(compiled).toMatch(/^function query\(\w+\)\s*\{\n {2}"use strict";/);
  expect(result.query({ hero: { name: "Luke" } }, undefined, {})).toEqual({
    data: { hero: { name: "Luke" } }
  });
});

test("a __proto__ response key keeps the quoted literal key (C5)", () => {
  const schema = buildSchema("type Query { value: Int }");
  let compiled = "";
  compileQuery(schema, parse("{ __proto__: __typename value }"), undefined, {
    debug: {
      enabled: true,
      formatSourceCode: (source) => (compiled = source)
    }
  });
  expect(compiled).toMatch(/\{"__proto__"\s*:\s*"Query",\s*"value"\s*:/);
});

test("small list item handlers get a loop while nested list handlers stay shared", async () => {
  const schema = buildSchema(`
    type Entry { count: Int }
    type Query { counts: [Int!], entries: [Entry], matrix: [[Int]] }
  `);
  let source = "";
  const compiled = compileQuery(
    schema,
    parse("{ counts entries { count } matrix }"),
    undefined,
    {
      debug: { enabled: true, formatSourceCode: (code) => (source = code) }
    }
  );
  if (!isCompiledQuery(compiled)) throw new Error(JSON.stringify(compiled));

  expect(source.match(/\bfor\s*\(const \w+ of \w+\)/g)).toHaveLength(3);
  expect(source.match(/\.rt\.list\(/g)).toHaveLength(1);
  const result = await compiled.query(
    {
      counts: [0, Promise.resolve(1)],
      entries: [{ count: 2 }],
      matrix: [[Promise.resolve(3), Promise.reject(new Error("item error"))]]
    },
    undefined,
    {}
  );
  expect(result).toMatchObject({
    data: { counts: [0, 1], entries: [{ count: 2 }], matrix: [[3, null]] },
    errors: [{ message: "item error", path: ["matrix", 0, 1] }]
  });
});
