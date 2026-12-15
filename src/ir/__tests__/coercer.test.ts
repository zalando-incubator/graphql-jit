import {
  buildSchema,
  GraphQLError,
  GraphQLInputObjectType,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  Kind,
  parse,
  validateSchema,
  versionInfo
} from "graphql";
import { parseScript, strip } from "./parse.js";
import { compileVariableParsing } from "../../variables.js";

test("reports the GraphQL schema error for an empty input object", () => {
  const empty = new GraphQLInputObjectType({ name: "Empty", fields: {} });
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "Query",
      fields: {
        field: { type: GraphQLString, args: { input: { type: empty } } }
      }
    })
  });
  const operation = parse("query Q($input: Empty) { field(input: $input) }")
    .definitions[0];
  if (operation.kind !== Kind.OPERATION_DEFINITION) {
    throw new Error("Expected an operation definition");
  }

  const compile = () =>
    compileVariableParsing(schema, operation.variableDefinitions ?? []);
  expect(compile).toThrow(GraphQLError);
  expect(compile).toThrow(validateSchema(schema)[0].message);
});

test("uses the current variable location for matching builtin coercers", () => {
  const schema = buildSchema("type Query { field(input: Int): Int }");
  const source = "query Q($input: Int!) { field(input: $input) }";
  for (const [prefix, line] of [
    ["", 1],
    ["\n", 2]
  ] as const) {
    const operation = parse(prefix + source).definitions[0];
    if (operation.kind !== Kind.OPERATION_DEFINITION) {
      throw new Error("Expected an operation definition");
    }
    const compile = () =>
      compileVariableParsing(schema, operation.variableDefinitions ?? []);
    const first = compile();
    const second = compile();
    expect(first).not.toBe(second);
    expect(first({})).toEqual(second({}));
    expect(second({})).toMatchObject({
      errors: [{ locations: [{ line, column: 9 }] }]
    });
  }
});

test("uses the current schema defaults for recursive input coercers", () => {
  const operation = parse(
    "query Q($input: Filter = {}) { field(input: $input) }"
  ).definitions[0];
  if (operation.kind !== Kind.OPERATION_DEFINITION) {
    throw new Error("Expected an operation definition");
  }
  for (const value of [1, 2]) {
    const schema = buildSchema(`
      input Filter { values: [Int] = [${value}], nested: Filter }
      type Query { field(input: Filter): Int }
    `);
    const compile = () =>
      compileVariableParsing(schema, operation.variableDefinitions ?? []);
    const first = compile();
    const second = compile();
    expect(second({})).toEqual(first({}));
    expect(second({})).toMatchObject({
      coerced: { input: { values: [value] } }
    });
    expect(second({ input: { nested: {} } })).toMatchObject({
      coerced: { input: { values: [value], nested: { values: [value] } } }
    });
  }
});

test("prints equivalent debug and standard variable coercer trees", () => {
  const schema = buildSchema(`
    input Filter { tags: [String!] }
    type Query { field(filter: Filter): String }
  `);
  const operation = parse(
    'query Filters($filter: Filter = {tags: ["a"]}) { field(filter: $filter) }'
  ).definitions[0];
  if (operation.kind !== Kind.OPERATION_DEFINITION) {
    throw new Error("Expected an operation definition");
  }
  const definitions = operation.variableDefinitions ?? [];
  const empty = compileVariableParsing(schema, []);
  const nextEmpty = compileVariableParsing(schema, []);
  expect(nextEmpty).not.toBe(empty);
  const firstValues = empty({});
  const secondValues = nextEmpty({});
  expect(firstValues).toStrictEqual({ errors: undefined, coerced: {} });
  expect(secondValues).toStrictEqual(firstValues);
  expect(secondValues).not.toBe(firstValues);
  if (!("coerced" in firstValues) || !("coerced" in secondValues)) {
    throw new Error("Expected empty coerced values");
  }
  expect(secondValues.coerced).not.toBe(firstValues.coerced);
  const formatSourceCode = jest.fn(
    (source: string) => "/* formatted */ " + source
  );
  const sourceName = "graphql-jit://tests/Filters.variables.js";
  const FunctionConstructor = globalThis.Function;
  const constructor = jest
    .spyOn(globalThis, "Function")
    .mockImplementation((...args: string[]) => FunctionConstructor(...args));
  try {
    const standard = compileVariableParsing(schema, definitions);
    const debug = compileVariableParsing(schema, definitions, {
      operation,
      compilerOptions: {
        enabled: true,
        variablesSourceName: sourceName,
        formatSourceCode
      }
    });
    expect(constructor).toHaveBeenCalledTimes(2);
    const standardSource = constructor.mock.calls[0].at(-1) ?? "";
    const debugSource = constructor.mock.calls[1].at(-1) ?? "";
    expect(formatSourceCode).toHaveBeenCalledTimes(1);
    expect(debugSource).toContain("/* formatted */");
    expect(debugSource).toContain(`//# sourceURL=${sourceName}`);
    expect(strip(parseScript(debugSource))).toEqual(
      strip(parseScript(standardSource))
    );
    expect(debug({})).toEqual(standard({}));
    const intercepted = compileVariableParsing(schema, []);
    expect(constructor).toHaveBeenCalledTimes(3);
    expect(intercepted({})).toStrictEqual(firstValues);
  } finally {
    constructor.mockRestore();
  }
});

test("only checks an own key for a singleton list when normalizing list inputs", () => {
  const schema = buildSchema("type Query { field(input: [Int]): Int }");
  const operation = parse("query Q($input: [Int]) { field(input: $input) }")
    .definitions[0];
  if (operation.kind !== Kind.OPERATION_DEFINITION) {
    throw new Error("Expected an operation definition");
  }
  const coerce = compileVariableParsing(
    schema,
    operation.variableDefinitions ?? []
  );
  const getOwnPropertyDescriptor = jest.fn(Reflect.getOwnPropertyDescriptor);
  expect(
    coerce(new Proxy({ input: [1] }, { getOwnPropertyDescriptor }))
  ).toEqual({ coerced: { input: [1] } });
  expect(getOwnPropertyDescriptor).not.toHaveBeenCalled();
  expect(coerce(new Proxy({ input: 1 }, { getOwnPropertyDescriptor }))).toEqual(
    { coerced: { input: [1] } }
  );
  expect(getOwnPropertyDescriptor).toHaveBeenCalledTimes(1);
});

// GraphQL.js 15 does not know the @oneOf directive.
(versionInfo.major >= 16 ? test : test.skip)(
  "coerces exactly one non-null field in OneOf variables",
  () => {
    const schema = buildSchema(`
    input Choice @oneOf { name: String, id: ID }
    type Query { field(input: Choice): String }
  `);
    const operation = parse("query Q($input: Choice) { field(input: $input) }")
      .definitions[0];
    if (operation.kind !== Kind.OPERATION_DEFINITION) {
      throw new Error("Expected an operation definition");
    }
    const coerce = compileVariableParsing(
      schema,
      operation.variableDefinitions ?? []
    );
    expect(coerce({ input: { id: 42 } })).toMatchObject({
      coerced: { input: { id: "42" } }
    });
    for (const input of [
      {},
      { id: null },
      { id: "42", name: "a" },
      Object.create({ id: "42" })
    ]) {
      expect(coerce({ input })).toMatchObject({
        errors: [
          {
            message: expect.stringContaining(
              'Within OneOf Input Object type "Choice"'
            )
          }
        ]
      });
    }
    // A field that fails to coerce is reported once, without a OneOf error.
    const invalid = coerce({ input: { name: { not: "a string" } } });
    expect(invalid).toMatchObject({
      errors: [
        { message: expect.stringContaining('at "input.name"; Expected type') }
      ]
    });
    expect((invalid as { errors: unknown[] }).errors).toHaveLength(1);
  }
);
