import { buildSchema, parse } from "graphql";
import { compileQuery, isCompiledQuery } from "../index.js";

const schema = buildSchema("type Query { value(n: Int!): Int }");
const names = [
  "compilation",
  "ir",
  "irwire",
  "variables_ir",
  "variables_irwire",
  "variables_compilation"
].map((name) => `__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_${name}`);

function compile(source: string, debug: boolean) {
  const compiled = compileQuery(schema, parse(source), undefined, {
    debug: debug ? { enabled: true } : undefined
  });
  if (!isCompiledQuery(compiled)) throw compiled;
  return compiled as unknown as Record<string, any>;
}

test("debug mode exposes the IR, the wire bytes and the generated source", () => {
  const compiled = compile("query ($n: Int!) { value(n: $n) }", true);
  expect(typeof compiled[names[0]]).toBe("string");
  expect(compiled[names[1]]).toMatchObject({ fields: expect.any(Array) });
  expect(compiled[names[2]]).toBeInstanceOf(Uint8Array);
  expect(compiled[names[2]].length).toBeGreaterThan(0);
  expect(compiled[names[3]]).toMatchObject({
    variables: [expect.objectContaining({ name: "n" })]
  });
  expect(compiled[names[4]]).toBeInstanceOf(Uint8Array);
  expect(compiled[names[5]]).toContain("//# sourceURL=");
});

test("variable fields exist without variable definitions in debug mode", () => {
  const compiled = compile("{ value(n: 1) }", true);
  expect(compiled[names[3]]).toMatchObject({ variables: [] });
  expect(compiled[names[4]]).toBeInstanceOf(Uint8Array);
  expect(typeof compiled[names[5]]).toBe("string");
});

test("nothing is exposed without debug", () => {
  const compiled = compile("query ($n: Int!) { value(n: $n) }", false);
  for (const name of names) expect(name in compiled).toBe(false);
});
