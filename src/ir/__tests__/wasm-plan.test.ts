import { buildSchema, GraphQLObjectType, parse } from "graphql";
import { compileQuery, isCompiledQuery } from "../../index.js";

test("compiles and executes a very deep query", async () => {
  const schema = buildSchema(`
    type Query { root: Node }
    type Node { next: Node, value: String }
  `);
  const type = schema.getType("Node");
  if (!(type instanceof GraphQLObjectType)) throw new Error("Expected Node");
  type.getFields().next.resolve = async (node) => node.next;
  const depth = 600;
  const document = parse(
    `{ root { ${"next { ".repeat(depth)} value ${"}".repeat(depth)} } }`
  );
  const compiled = compileQuery(schema, document);
  if (!isCompiledQuery(compiled))
    throw new Error(JSON.stringify(compiled.errors));
  let root: unknown = { value: "end" };
  for (let i = 0; i < depth; i++) root = { next: root };
  const result = await compiled.query({ root }, undefined, {});
  expect(result.errors).toBeUndefined();
  let node = result.data?.root;
  for (let i = 0; i < depth; i++) node = node.next;
  expect(node).toEqual({ value: "end" });
});

test("keeps isolated surrogates in static argument strings", () => {
  const schema = buildSchema("type Query { echo(text: String): String }");
  const field = schema.getQueryType()?.getFields().echo;
  if (field === undefined) throw new Error("Expected echo");
  const text = "high\ud800 low\udc00 pair😀 marker\u{f0000}d800";
  field.args[0].defaultValue = text;
  field.resolve = (_, args) => args.text;
  const compiled = compileQuery(schema, parse("{ echo }"));
  if (!isCompiledQuery(compiled))
    throw new Error(JSON.stringify(compiled.errors));
  expect(compiled.query(undefined, undefined, {})).toEqual({
    data: { echo: text }
  });
});
