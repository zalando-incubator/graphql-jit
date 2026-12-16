import {
  buildSchema,
  execute,
  GraphQLInputObjectType,
  GraphQLScalarType,
  parse,
  subscribe,
  validate
} from "graphql";
import { compileQuery, isAsyncIterable, isCompiledQuery } from "../execution";

const supportsOneOf =
  "isOneOf" in
  new GraphQLInputObjectType({
    name: "Probe",
    fields: {}
  });

const schema = buildSchema(`
  scalar Token
  input Input { a: Int! = 5 }
  input Deep { inputs: [Input!] }
  input Custom { token: Token! = "default" }
  input Strict { token: Token! }
  ${supportsOneOf ? "input Choice @oneOf { custom: Custom, count: Int }" : ""}
  type Query {
    input(i: Input = {a: 99}): String
    list(items: [Int!]): String
    deep(d: Deep): String
    arg(a: Int! = 6): String
    custom(c: Custom): String
    strict(c: Strict): String
    ${supportsOneOf ? "choice(c: Choice): String" : ""}
  }
  type Subscription {
    event(i: Input): String
    stream: Query
  }
`);
const token = schema.getType("Token") as GraphQLScalarType;
token.parseValue = (value) => (value === "nullish" ? null : { value });
token.parseLiteral = (node) => ({ literal: "value" in node && node.value });
if ("coerceInputValue" in token) token.coerceInputValue = token.parseValue;

const resolve = jest.fn((_source, args) => JSON.stringify(args));
const queryType = schema.getQueryType();
const subscriptionType = schema.getSubscriptionType();
if (!queryType || !subscriptionType)
  throw new Error("Expected test root types");
for (const field of Object.values(queryType.getFields())) {
  field.resolve = resolve;
}
const source = jest.fn(async function* () {
  yield { stream: {} };
});
const subscriptionFields = subscriptionType.getFields();
subscriptionFields.event.resolve = resolve;
subscriptionFields.event.subscribe = source;
subscriptionFields.stream.subscribe = source;

function formatted(value: unknown) {
  return JSON.parse(JSON.stringify(value));
}

const cases = [
  ["input field default", "($n: Int) { result: input(i: {a: $n}) }", 3],
  ["argument default", "($n: Int) { result: arg(a: $n) }", 3],
  ["list item", "($n: Int = 5) { result: list(items: [$n]) }", 3],
  ["deep input", "($n: Int) { result: deep(d: {inputs: [{a: $n}]}) }", 3],
  [
    "multiple failing destinations",
    "($n: Int) { result: deep(d: {inputs: [{a: $n}, {a: $n}]}) }",
    3
  ],
  ["singleton list", "($n: Int) { result: deep(d: {inputs: {a: $n}}) }", 3],
  ["scalar input", "($n: Token) { result: custom(c: {token: $n}) }", "valid"],
  ...(supportsOneOf
    ? [
        ["oneOf field", "($n: Int) { result: choice(c: {count: $n}) }", 3],
        [
          "oneOf holding a scalar input",
          "($n: Token) { result: choice(c: {custom: {token: $n}}) }",
          "valid"
        ]
      ]
    : [])
] as [string, string, number | string][];

describe.each(cases)(
  "variable in a non-null position: %s",
  (_name, operation, valid) => {
    test.each(["absent", "null", "valid"])(
      "matches graphql-js with a %s variable",
      async (kind) => {
        const document = parse(`query ${operation}`);
        // Validation rejects a nullable variable in a @oneOf field, but
        // execution still has to hold for unvalidated documents.
        if (!_name.startsWith("oneOf field")) {
          expect(validate(schema, document)).toEqual([]);
        }
        const variableValues =
          kind === "absent" ? {} : { n: kind === "null" ? null : valid };
        const expected = await execute({ schema, document, variableValues });
        const compiled = compileQuery(schema, document);
        if (!isCompiledQuery(compiled))
          throw new Error(JSON.stringify(compiled));
        resolve.mockClear();
        const actual = await compiled.query(
          undefined,
          undefined,
          variableValues
        );
        expect(formatted(actual)).toEqual(formatted(expected));
        expect(resolve).toHaveBeenCalledTimes(expected.errors ? 0 : 1);
      }
    );
  }
);

test.each([{}, { i: null }])(
  "keeps nullable argument semantics for %j",
  async (variableValues) => {
    const document = parse("query ($i: Input) { result: input(i: $i) }");
    const expected = await execute({ schema, document, variableValues });
    const compiled = compileQuery(schema, document);
    if (!isCompiledQuery(compiled)) throw new Error(JSON.stringify(compiled));
    expect(
      formatted(await compiled.query(undefined, undefined, variableValues))
    ).toEqual(formatted(expected));
  }
);

test("checks null returned from a nullable variable's scalar coercer", async () => {
  const document = parse(
    "query ($n: Token) { result: custom(c: {token: $n}) }"
  );
  const variableValues = { n: "nullish" };
  const expected = await execute({ schema, document, variableValues });
  const compiled = compileQuery(schema, document);
  if (!isCompiledQuery(compiled)) throw new Error(JSON.stringify(compiled));
  resolve.mockClear();
  expect(
    formatted(await compiled.query(undefined, undefined, variableValues))
  ).toEqual(formatted(expected));
  expect(resolve).not.toHaveBeenCalled();
});

test("checks null returned from a non-null variable's scalar coercer", async () => {
  const document = parse(
    "query ($n: Token!) { result: strict(c: {token: $n}) }"
  );
  const variableValues = { n: "nullish" };
  const expected = await execute({ schema, document, variableValues });
  const compiled = compileQuery(schema, document);
  if (!isCompiledQuery(compiled)) throw new Error(JSON.stringify(compiled));
  resolve.mockClear();
  expect(
    formatted(await compiled.query(undefined, undefined, variableValues))
  ).toEqual(formatted(expected));
  expect(resolve).not.toHaveBeenCalled();
});
describe.each([
  ["source argument", "result: event(i: {a: $n})"],
  ["event argument", "stream { result: input(i: {a: $n}) }"]
])("subscription %s", (_name, selection) => {
  test.each(["absent", "null", "valid"])(
    "matches graphql-js with a %s variable",
    async (kind) => {
      const document = parse(`subscription ($n: Int) { ${selection} }`);
      expect(validate(schema, document)).toEqual([]);
      const variableValues =
        kind === "absent" ? {} : { n: kind === "null" ? null : 3 };
      const compiled = compileQuery(schema, document);
      if (!isCompiledQuery(compiled) || !compiled.subscribe) {
        throw new Error("Expected a compiled subscription");
      }
      const expected = await subscribe({ schema, document, variableValues });
      source.mockClear();
      resolve.mockClear();
      const actual = await compiled.subscribe(
        undefined,
        undefined,
        variableValues
      );
      if (isAsyncIterable(expected)) {
        if (!isAsyncIterable(actual))
          throw new Error("Expected an event stream");
        const event = await expected.next();
        resolve.mockClear();
        expect(formatted(await actual.next())).toEqual(formatted(event));
        expect(await actual.next()).toEqual(await expected.next());
        expect(source).toHaveBeenCalledTimes(1);
      } else {
        expect(formatted(actual)).toEqual(formatted(expected));
        expect(source).not.toHaveBeenCalled();
      }
      expect(resolve).toHaveBeenCalledTimes(kind === "null" ? 0 : 1);
    }
  );
});
