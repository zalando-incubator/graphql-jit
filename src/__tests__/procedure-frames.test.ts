import {
  buildSchema,
  parse,
  Kind,
  responsePathAsArray,
  type GraphQLObjectType,
  type GraphQLScalarType,
  type ValueNode
} from "graphql";
import { compileQuery, isCompiledQuery } from "../execution.js";

const schema = () =>
  buildSchema(`
  type Query { item: Item }
  interface Item { rows: [[Row]] fast: [String] tag(token: Token!): String }
  type A implements Item { rows: [[Row]] fast: [String] tag(token: Token!): String }
  type B implements Item { rows: [[Row]] fast: [String] tag(token: Token!): String }
  type Row { choice: Choice }
  interface Choice { label: String }
  type Only implements Choice { label: String }
  scalar Token
`);

function compile(s: ReturnType<typeof schema>, query: string) {
  const result = compileQuery(s, parse(query), undefined, {
    debug: { enabled: true }
  });
  if (!isCompiledQuery(result)) throw new Error(result.errors?.[0].message);
  return result;
}

function itemField(s: ReturnType<typeof schema>) {
  const query = s.getQueryType();
  if (!query) throw new Error("Expected a query type");
  return query.getFields().item;
}

const selection = (token: string) => `{
  __typename
  rows { choice { label } }
  fast
  tag(token: ${token})
}`;

test("keeps resolver and list bindings and paths per abstract instance", async () => {
  const s = schema();
  class Token {
    constructor(readonly value: string) {}
  }
  const tokenType = s.getType("Token") as GraphQLScalarType;
  const parseToken = (node: ValueNode) =>
    node.kind === Kind.STRING ? new Token(node.value) : undefined;
  // GraphQL.js 17 reads coerceInputLiteral; older versions read parseLiteral.
  tokenType.coerceInputLiteral = parseToken;
  tokenType.parseLiteral = parseToken;
  const tags: unknown[] = [];
  for (const name of ["A", "B"]) {
    (s.getType(name) as GraphQLObjectType).getFields().tag.resolve = (
      _,
      { token },
      __,
      info
    ) => {
      tags.push([
        name,
        info.parentType.name,
        info.fieldNodes[0].loc?.start,
        info.path.prev?.key
      ]);
      return Promise.resolve(`${name}:${token.value}`);
    };
  }
  (s.getType("Only") as GraphQLObjectType).getFields().label.resolve = (
    value,
    _,
    __,
    info
  ) => `${value.label}:${responsePathAsArray(info.path).join(".")}`;

  const query = `{ left: item ${selection('"x"')} right: item ${selection(
    '"y"'
  )} }`;
  const item = (name: string, fast: unknown) => ({
    __typename: name,
    rows: [[Promise.resolve({ choice: { __typename: "Only", label: name } })]],
    fast: [fast]
  });
  itemField(s).resolve = (_, __, ___, info) =>
    info.path.key === "left" ? item("A", "a") : item("B", Promise.resolve("b"));
  const result = compile(s, query);
  const output = await result.query(undefined, undefined, {});
  expect(output).toEqual({
    data: {
      left: {
        __typename: "A",
        rows: [[{ choice: { label: "A:left.rows.0.0.choice.label" } }]],
        fast: ["a"],
        tag: "A:x"
      },
      right: {
        __typename: "B",
        rows: [[{ choice: { label: "B:right.rows.0.0.choice.label" } }]],
        fast: ["b"],
        tag: "B:y"
      }
    }
  });
  expect(tags).toEqual([
    ["A", "A", query.indexOf("tag"), "left"],
    ["B", "B", query.lastIndexOf("tag"), "right"]
  ]);
});

test("keeps abstract argument and promised list errors at their own sites", async () => {
  const s = schema();
  let called = false;
  for (const name of ["A", "B"]) {
    (s.getType(name) as GraphQLObjectType).getFields().tag.resolve = () => {
      called = true;
      return "unexpected";
    };
  }
  itemField(s).resolve = (_, __, ___, info) => ({
    __typename: info.path.key === "left" ? "A" : "B",
    rows: [[Promise.reject(new Error(String(info.path.key)))]],
    fast: [Promise.reject(0)]
  });
  const result = compile(
    s,
    `query($token: Token) {
    left: item ${selection("$token")}
    right: item ${selection("$token")}
  }`
  );
  const output = await result.query(undefined, undefined, {});
  expect(called).toBe(false);
  expect(
    output.errors?.map(({ path, locations }) => [path, locations?.[0].line])
  ).toEqual([
    [["left", "tag"], 6],
    [["right", "tag"], 12],
    [["left", "rows", 0, 0], 4],
    [["left", "fast", 0], 5],
    [["right", "rows", 0, 0], 10],
    [["right", "fast", 0], 11]
  ]);
});
