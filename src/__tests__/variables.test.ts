/**
 * Based on https://github.com/graphql/graphql-js/blob/master/src/execution/__tests__/variables-test.js
 */

import {
  buildSchema,
  type GraphQLArgumentConfig,
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLFloat,
  GraphQLID,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  execute,
  parse,
  versionInfo
} from "graphql";
import { compileQuery, isCompiledQuery } from "../index";
import createInspect from "../inspect";

const inspect = createInspect(10, 4);

const TestComplexScalar = new GraphQLScalarType({
  name: "ComplexScalar",
  serialize(value: any) {
    if (value === "DeserializedValue") {
      return "SerializedValue";
    }
    return null;
  },
  parseValue(value: any) {
    if (value === "SerializedValue") {
      return "DeserializedValue";
    }
    return null;
  },
  parseLiteral(ast: any) {
    if (ast.value === "SerializedValue") {
      return "DeserializedValue";
    }
    return null;
  }
});

const TestComplexThrowingScalar = new GraphQLScalarType({
  name: "ComplexThrowingScalar",
  serialize() {
    throw new Error("complex-scalar-error");
  },
  parseValue() {
    throw new Error("complex-scalar-error");
  },
  parseLiteral() {
    return null;
  }
});

const TestInputObject = new GraphQLInputObjectType({
  name: "TestInputObject",
  fields: {
    a: { type: GraphQLString },
    b: { type: new GraphQLList(GraphQLString) },
    c: { type: new GraphQLNonNull(GraphQLString) },
    d: { type: TestComplexScalar },
    e: { type: new GraphQLList(GraphQLString) }
  }
});

const TestInputObjectWithDefaultValue = new GraphQLInputObjectType({
  name: "TestInputObjectWithDefaultValue",
  fields: {
    a: { type: GraphQLString },
    b: { type: GraphQLString, defaultValue: "default" }
  }
});

const TestThrowingInputObject = new GraphQLInputObjectType({
  name: "TestThrowingInputObject",
  fields: {
    a: { type: TestComplexThrowingScalar }
  }
});

const TestNestedInputObject = new GraphQLInputObjectType({
  name: "TestNestedInputObject",
  fields: {
    na: { type: new GraphQLNonNull(TestInputObject) },
    nb: { type: new GraphQLNonNull(GraphQLString), defaultValue: "NB" },
    nc: { type: new GraphQLList(new GraphQLNonNull(TestInputObject)) }
  }
});

const TestEnum = new GraphQLEnumType({
  name: "TestEnum",
  values: {
    NULL: { value: null },
    UNDEFINED: { value: undefined },
    NAN: { value: NaN },
    FALSE: { value: false },
    CUSTOM: { value: "custom value" },
    DEFAULT_VALUE: {}
  }
});

function fieldWithInputArg(inputArg: GraphQLArgumentConfig) {
  return {
    type: GraphQLString,
    args: { input: inputArg },
    resolve(_: any, args: any) {
      // eslint-disable-next-line no-prototype-builtins
      if (args.hasOwnProperty("input")) {
        return inspect(args.input);
      }
      return undefined;
    }
  };
}

const TestType = new GraphQLObjectType({
  name: "TestType",
  fields: {
    fieldWithEnumInput: fieldWithInputArg({ type: TestEnum }),
    fieldWithNonNullableEnumInput: fieldWithInputArg({
      type: new GraphQLNonNull(TestEnum)
    }),
    fieldWithDefaultInputValue: fieldWithInputArg({
      type: TestInputObjectWithDefaultValue
    }),
    fieldWithObjectInput: fieldWithInputArg({ type: TestInputObject }),
    fieldWithObjectThrowingInput: fieldWithInputArg({
      type: TestThrowingInputObject
    }),
    fieldWithNullableStringInput: fieldWithInputArg({ type: GraphQLString }),
    fieldWithNullableIDInput: fieldWithInputArg({ type: GraphQLID }),
    fieldWithNullableIntInput: fieldWithInputArg({ type: GraphQLInt }),
    fieldWithNullableFloatInput: fieldWithInputArg({ type: GraphQLFloat }),
    fieldWithNullableBooleanInput: fieldWithInputArg({ type: GraphQLBoolean }),
    fieldWithNonNullableStringInput: fieldWithInputArg({
      type: new GraphQLNonNull(GraphQLString)
    }),
    fieldWithNonNullableIDInput: fieldWithInputArg({
      type: new GraphQLNonNull(GraphQLID)
    }),
    fieldWithNonNullableIntInput: fieldWithInputArg({
      type: new GraphQLNonNull(GraphQLInt)
    }),
    fieldWithNonNullableFloatInput: fieldWithInputArg({
      type: new GraphQLNonNull(GraphQLFloat)
    }),
    fieldWithNonNullableBooleanInput: fieldWithInputArg({
      type: new GraphQLNonNull(GraphQLBoolean)
    }),
    fieldWithDefaultArgumentValue: fieldWithInputArg({
      type: GraphQLString,
      defaultValue: "Hello World"
    }),
    fieldWithNonNullableStringInputAndDefaultArgumentValue: fieldWithInputArg({
      type: new GraphQLNonNull(GraphQLString),
      defaultValue: "Hello World"
    }),
    fieldWithNestedInputObject: fieldWithInputArg({
      type: TestNestedInputObject
    }),
    list: fieldWithInputArg({ type: new GraphQLList(GraphQLString) }),
    superNestedList: fieldWithInputArg({
      type: new GraphQLList(new GraphQLList(new GraphQLList(GraphQLString)))
    }),
    nnList: fieldWithInputArg({
      type: new GraphQLNonNull(new GraphQLList(GraphQLString))
    }),
    listNN: fieldWithInputArg({
      type: new GraphQLList(new GraphQLNonNull(GraphQLString))
    }),
    nnListNN: fieldWithInputArg({
      type: new GraphQLNonNull(
        new GraphQLList(new GraphQLNonNull(GraphQLString))
      )
    })
  }
});

const schema = new GraphQLSchema({ query: TestType });

describe.each([false, true])(
  "missing variables in input object literals (runtime coercion: %s)",
  (runtimeCoercion) => {
    const marker = new GraphQLScalarType({
      name: "Marker",
      parseValue: String,
      parseLiteral: () => "marker",
      serialize: String
    });
    const inputType = new GraphQLInputObjectType({
      name: "MissingVariableInput",
      fields: {
        a: { type: GraphQLString, defaultValue: "dflt" },
        b: { type: GraphQLString },
        marker: { type: marker }
      }
    });
    const wrapperType = new GraphQLInputObjectType({
      name: "MissingVariableWrapper",
      fields: {
        child: { type: inputType },
        children: { type: new GraphQLList(inputType) },
        items: { type: new GraphQLList(GraphQLString) },
        marker: { type: marker }
      }
    });
    const s = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          echo: {
            type: GraphQLString,
            args: { input: { type: inputType } },
            resolve: (_source, args) => {
              const input = { ...args.input };
              delete input.marker;
              return JSON.stringify(input);
            }
          },
          nested: {
            type: GraphQLString,
            args: { input: { type: wrapperType } },
            resolve: (_source, args) =>
              JSON.stringify(args.input, (key, value) =>
                key === "marker" ? undefined : value
              )
          }
        }
      })
    });
    const cases: [string, string, Record<string, unknown>, object][] = [
      ["field default and omission", "", {}, { a: "dflt" }],
      ["explicit null", "", { v: null, w: null }, { a: null, b: null }],
      [
        "provided value",
        "",
        { v: "provided", w: "b" },
        { a: "provided", b: "b" }
      ],
      ["variable default", '= "variable"', {}, { a: "variable" }],
      ["null variable default", "= null", {}, { a: null }],
      [
        "runtime override of variable default",
        '= "variable"',
        { v: "runtime" },
        { a: "runtime" }
      ]
    ];

    test.each(cases)(
      "preserves %s",
      async (_name, defaultValue, variableValues, expected) => {
        const document = parse(`
        query ($v: String ${defaultValue}, $w: String) {
          echo(input: {a: $v, b: $w ${
            runtimeCoercion ? ', marker: "marker"' : ""
          }})
        }
      `);
        const reference = await execute({
          schema: s,
          document,
          variableValues
        });
        expect(reference).toEqual({ data: { echo: JSON.stringify(expected) } });
        const prepared = compileQuery(s, document);
        expect(prepared).not.toHaveProperty("errors");
        if (!isCompiledQuery(prepared)) {
          return;
        }
        expect(
          await prepared.query(undefined, undefined, variableValues)
        ).toEqual(reference);
      }
    );

    test.each([
      ["nested object", "child: {a: $v, b: $w}", { child: { a: "dflt" } }],
      [
        "object list",
        "children: [{a: $v, b: $w}]",
        { children: [{ a: "dflt" }] }
      ],
      [
        "single object coerced to a list",
        "children: {a: $v, b: $w}",
        { children: [{ a: "dflt" }] }
      ],
      ["absent list item", "items: [$w]", { items: [null] }]
    ])("handles absent variables in a %s", async (_name, fields, expected) => {
      const document = parse(`
        query ($v: String, $w: String) {
          nested(input: { ${fields} ${
            runtimeCoercion ? ', marker: "marker"' : ""
          } })
        }
      `);
      const reference = await execute({
        schema: s,
        document,
        variableValues: {}
      });
      expect(reference).toEqual({ data: { nested: JSON.stringify(expected) } });
      const prepared = compileQuery(s, document);
      expect(prepared).not.toHaveProperty("errors");
      if (!isCompiledQuery(prepared)) {
        return;
      }
      expect(await prepared.query(undefined, undefined, {})).toEqual(reference);
    });
  }
);

function executeQuery(query: string, variableValues?: any, s = schema) {
  const document = parse(query);
  const prepared = compileQuery(s, document, "");
  if (!isCompiledQuery(prepared)) {
    return prepared;
  }
  return prepared.query(undefined, undefined, variableValues);
}

describe("Execute: Handles inputs", () => {
  describe("Handles objects and nullability", () => {
    describe("using inline structs", () => {
      test("executes with complex input", async () => {
        const result = await executeQuery(`
          {
            fieldWithObjectInput(input: {a: "foo", b: ["bar"], c: "baz"})
          }
        `);

        expect(result).toEqual({
          data: {
            fieldWithObjectInput: '{ a: "foo", b: ["bar"], c: "baz" }'
          }
        });
      });

      test("properly parses single value to list", async () => {
        const result = await executeQuery(`
          {
            fieldWithObjectInput(input: {a: "foo", b: "bar", c: "baz"})
          }
        `);

        expect(result).toEqual({
          data: {
            fieldWithObjectInput: '{ a: "foo", b: ["bar"], c: "baz" }'
          }
        });
      });

      test("properly parses null value to null", async () => {
        const result = await executeQuery(`
          {
            fieldWithObjectInput(input: {a: null, b: null, c: "C", d: null})
          }
        `);

        expect(result).toEqual({
          data: {
            fieldWithObjectInput: '{ a: null, b: null, c: "C", d: null }'
          }
        });
      });

      test("properly parses null value in list", async () => {
        const result = await executeQuery(`
          {
            fieldWithObjectInput(input: {b: ["A",null,"C"], c: "C"})
          }
        `);

        expect(result).toEqual({
          data: {
            fieldWithObjectInput: '{ b: ["A", null, "C"], c: "C" }'
          }
        });
      });

      test("does not use incorrect value", async () => {
        const result = await executeQuery(`
          {
            fieldWithObjectInput(input: ["foo", "bar", "baz"])
          }
        `);

        expect(result).toMatchObject({
          errors: [
            {
              message:
                'Argument "input" of type "TestInputObject" has invalid value ["foo", "bar", "baz"].',
              locations: [{ line: 3, column: 41 }]
            }
          ]
        });
      });

      test("does not use incorrect nested value", async () => {
        const result = await executeQuery(`
          {
            fieldWithObjectInput(input: {b: ["A",null,"C"], c: false})
          }
        `);

        expect(result).toMatchObject({
          errors: [
            {
              message:
                versionInfo.major < 17
                  ? 'Argument "input" of type "TestInputObject" has invalid value {b: ["A", null, "C"], c: false}.'
                  : 'Argument "input" of type "TestInputObject" has invalid value { b: ["A", null, "C"], c: false }.',
              locations: [{ line: 3, column: 41 }]
            }
          ]
        });
      });

      test("properly parses nested objects", async () => {
        const result = await executeQuery(`
          {
            fieldWithNestedInputObject(input: {na: {b: ["A",null,"C"], c: "C"}, nc: [{b: ["NC"]}]})
          }
        `);

        expect(result).toEqual({
          data: {
            fieldWithNestedInputObject:
              '{ na: { b: ["A", null, "C"], c: "C" }, nb: "NB", nc: [{ b: ["NC"] }] }'
          }
        });
      });

      test("properly runs parseLiteral on complex scalar types", async () => {
        const result = await executeQuery(`
          {
            fieldWithObjectInput(input: {c: "foo", d: "SerializedValue"})
          }
        `);

        expect(result).toEqual({
          data: {
            fieldWithObjectInput: '{ c: "foo", d: "DeserializedValue" }'
          }
        });
      });
    });

    describe("using variables", () => {
      const doc = `
        query ($input: TestInputObject) {
          fieldWithObjectInput(input: $input)
        }
      `;

      test("executes with complex input", async () => {
        const params = { input: { a: "foo", b: ["bar"], c: "baz" } };
        const result = await executeQuery(doc, params);

        expect(result).toEqual({
          data: {
            fieldWithObjectInput: '{ a: "foo", b: ["bar"], c: "baz" }'
          }
        });
      });

      test("uses undefined when variable not provided", async () => {
        const result = await executeQuery(
          `
          query q($input: String) {
            fieldWithNullableStringInput(input: $input)
          }`,
          {
            // Intentionally missing variable values.
          }
        );

        expect(result).toEqual({
          data: {
            fieldWithNullableStringInput: null
          }
        });
      });

      test("uses null when variable provided explicit null value", async () => {
        const result = await executeQuery(
          `
          query q($input: String) {
            fieldWithNullableStringInput(input: $input)
          }`,
          { input: null }
        );

        expect(result).toEqual({
          data: {
            fieldWithNullableStringInput: "null"
          }
        });
      });

      test("uses default value when not provided", async () => {
        const result = await executeQuery(`
          query ($input: TestInputObject = {a: "foo", b: ["bar"], c: "baz"}) {
            fieldWithObjectInput(input: $input)
          }
        `);

        expect(result).toEqual({
          data: {
            fieldWithObjectInput: '{ a: "foo", b: ["bar"], c: "baz" }'
          }
        });
      });

      test("executes with complex inlined variables", async () => {
        const result = await executeQuery(
          `
          query q($a: String, $b: String, $c: String!) {
            fieldWithObjectInput(input: {a: $a, b: [$b], c: $c})
          }
        `,
          { a: "foo", b: "bar", c: "baz" }
        );

        // Fields set from variables are added at runtime, after the fields
        // from literals, so the key order differs from GraphQL.js.
        expect(result).toEqual({
          data: {
            fieldWithObjectInput: '{ b: ["bar"], a: "foo", c: "baz" }'
          }
        });
      });

      test("properly parses nested variables", async () => {
        const result = await executeQuery(
          `
          query q($a: String, $b: String, $c: String!) {
            fieldWithNestedInputObject(input: {
            na: {b: ["A",null, $a], c: "C"},
            nb: "NB",
            nc: [{b: [], c: $c}, {b: ["NC", $b]}]})
          }
        `,
          {
            a: "A",
            b: "B",
            c: "C"
          }
        );

        expect(result).toEqual({
          data: {
            fieldWithNestedInputObject:
              '{ na: { b: ["A", null, "A"], c: "C" }, ' +
              'nb: "NB", nc: [{ b: [], c: "C" }, { b: ["NC", "B"] }] }'
          }
        });
      });
      test("properly parses nested variables to list", async () => {
        const result = await executeQuery(
          `
          query q($b: String) {
            fieldWithNestedInputObject(input: {
            na: {b: []},
            nb: "NB",
            nc: {b: ["NC", $b]}
            })
          }
        `,
          {
            b: "B"
          }
        );

        expect(result).toEqual({
          data: {
            fieldWithNestedInputObject:
              '{ na: { b: [] }, nb: "NB", nc: [{ b: ["NC", "B"] }] }'
          }
        });
      });

      test("does not use default value when provided", async () => {
        const result = await executeQuery(
          `query q($input: String = "Default value") {
            fieldWithNullableStringInput(input: $input)
          }`,
          { input: "Variable value" }
        );

        expect(result).toEqual({
          data: {
            fieldWithNullableStringInput: '"Variable value"'
          }
        });
      });

      test("uses explicit null value instead of default value", async () => {
        const result = await executeQuery(
          `
          query q($input: String = "Default value") {
            fieldWithNullableStringInput(input: $input)
          }`,
          { input: null }
        );

        expect(result).toEqual({
          data: {
            fieldWithNullableStringInput: "null"
          }
        });
      });

      test("uses null default value when not provided", async () => {
        const result = await executeQuery(
          `
          query q($input: String = null) {
            fieldWithNullableStringInput(input: $input)
          }`,
          {
            // Intentionally missing variable values.
          }
        );

        expect(result).toEqual({
          data: {
            fieldWithNullableStringInput: "null"
          }
        });
      });

      test("properly parses single value to list", async () => {
        const params = { input: { a: "foo", b: "bar", c: "baz" } };
        const result = await executeQuery(doc, params);

        expect(result).toEqual({
          data: {
            fieldWithObjectInput: '{ a: "foo", b: ["bar"], c: "baz" }'
          }
        });
      });

      test("executes with complex scalar input", async () => {
        const params = { input: { c: "foo", d: "SerializedValue" } };
        const result = await executeQuery(doc, params);

        expect(result).toEqual({
          data: {
            fieldWithObjectInput: '{ c: "foo", d: "DeserializedValue" }'
          }
        });
      });

      test("preserves originalError when custom scalar throws", async () => {
        const params = { input: { a: "SerializedValue" } };
        const result = await executeQuery(
          `
        query ($input: TestThrowingInputObject) {
          fieldWithObjectThrowingInput(input: $input)
        }
      `,
          params
        );

        expect(result).toMatchObject({
          errors: [
            {
              message:
                'Variable "$input" got invalid value "SerializedValue" at "input.a"; Expected type ComplexThrowingScalar.',
              locations: [{ line: 2, column: 16 }]
            }
          ]
        });
        expect(result.errors?.[0].originalError?.message).toBe(
          "complex-scalar-error"
        );
      });

      test("errors on null for nested non-null", async () => {
        const params = { input: { a: "foo", b: "bar", c: null } };
        const result = await executeQuery(doc, params);

        expect(result).toMatchObject({
          errors: [
            {
              message:
                'Variable "$input" got invalid value { a: "foo", b: "bar", c: null }; ' +
                "Expected non-nullable type String! not to be null at value.c.",
              locations: [{ line: 2, column: 16 }]
            }
          ]
        });
      });

      test("errors on incorrect type", async () => {
        const result = await executeQuery(doc, { input: "foo bar" });

        expect(result).toMatchObject({
          errors: [
            {
              message:
                'Variable "$input" got invalid value "foo bar"; ' +
                "Expected type TestInputObject to be an object.",
              locations: [{ line: 2, column: 16 }]
            }
          ]
        });
      });

      test("errors on omission of nested non-null", async () => {
        const result = await executeQuery(doc, {
          input: { a: "foo", b: "bar" }
        });

        expect(result).toMatchObject({
          errors: [
            {
              message:
                'Variable "$input" got invalid value { a: "foo", b: "bar" }; ' +
                "Field value.c of required type String! was not provided.",
              locations: [{ line: 2, column: 16 }]
            }
          ]
        });
      });

      test("errors on addition of unknown input field", async () => {
        const params = {
          input: { a: "foo", b: "bar", c: "baz", extra: "dog" }
        };
        const result = await executeQuery(doc, params);

        expect(result).toMatchObject({
          errors: [
            {
              message:
                'Variable "$input" got invalid value { a: "foo", b: "bar", c: "baz", extra: "dog" }; ' +
                'Field "extra" is not defined by type TestInputObject.',
              locations: [{ line: 2, column: 16 }]
            }
          ]
        });
      });
    });
  });

  describe("Handles custom enum values", () => {
    test("allows custom enum values as inputs", async () => {
      const result = executeQuery(`
        {
          null: fieldWithEnumInput(input: NULL)
          NaN: fieldWithEnumInput(input: NAN)
          false: fieldWithEnumInput(input: FALSE)
          customValue: fieldWithEnumInput(input: CUSTOM)
          defaultValue: fieldWithEnumInput(input: DEFAULT_VALUE)
        }
      `);

      expect(result).toEqual({
        data: {
          null: "null",
          NaN: "NaN",
          false: "false",
          customValue: '"custom value"',
          defaultValue: '"DEFAULT_VALUE"'
        }
      });
    });

    test("field error when random enum value as enum input", async () => {
      const result = executeQuery(`
        {
          fieldWithEnumInput(input: WRONG)
        }
      `);

      expect(result).toMatchObject({
        errors: [
          {
            locations: [
              {
                column: 37,
                line: 3
              }
            ],
            message:
              'Argument "input" of type "TestEnum" has invalid value WRONG.'
          }
        ]
      });
    });

    test("field error when random string as enum input", async () => {
      const result = executeQuery(`
        {
          fieldWithEnumInput(input: "random")
        }
      `);

      expect(result).toMatchObject({
        errors: [
          {
            locations: [
              {
                column: 37,
                line: 3
              }
            ],
            message:
              'Argument "input" of type "TestEnum" has invalid value "random".'
          }
        ]
      });
    });

    test("allows non-nullable inputs to have null as enum custom value", async () => {
      const result = await executeQuery(`
        {
          fieldWithNonNullableEnumInput(input: NULL)
        }
      `);

      expect(result).toEqual({
        data: {
          fieldWithNonNullableEnumInput: "null"
        }
      });
    });

    describe("using variables", () => {
      const doc = `
        query ($input: TestEnum) {
          fieldWithEnumInput(input: $input)
        }
      `;

      test("uses undefined when variable not provided", async () => {
        const result = await executeQuery(doc, {});

        expect(result).toEqual({
          data: {
            fieldWithEnumInput: null
          }
        });
      });

      test("uses null when variable provided explicit null value", async () => {
        const result = await executeQuery(doc, { input: null });

        expect(result).toEqual({
          data: {
            fieldWithEnumInput: "null"
          }
        });
      });

      test("uses default value when not provided", async () => {
        const result = await executeQuery(
          `
        query ($input: TestEnum = FALSE) {
          fieldWithEnumInput(input: $input)
        }
      `,
          {}
        );

        expect(result).toEqual({
          data: {
            fieldWithEnumInput: "false"
          }
        });
      });

      test("does not use default value when provided", async () => {
        const result = await executeQuery(
          `query ($input: TestEnum = FALSE) {
          fieldWithEnumInput(input: $input)
        }`,
          { input: "NAN" }
        );

        expect(result).toEqual({
          data: {
            fieldWithEnumInput: "NaN"
          }
        });
      });

      test("uses explicit null value instead of default value", async () => {
        const result = await executeQuery(
          `
          query q($input: TestEnum = FALSE) {
            fieldWithEnumInput(input: $input)
          }`,
          { input: null }
        );

        expect(result).toEqual({
          data: {
            fieldWithEnumInput: "null"
          }
        });
      });

      test("uses null default value when not provided", async () => {
        const result = await executeQuery(
          `
          query q($input: TestEnum = NULL) {
            fieldWithEnumInput(input: $input)
          }`,
          {
            // Intentionally missing variable values.
          }
        );

        expect(result).toEqual({
          data: {
            fieldWithEnumInput: "null"
          }
        });
      });

      test("errors on incorrect type", async () => {
        const result = await executeQuery(doc, { input: "foo bar" });

        expect(result).toMatchObject({
          errors: [
            {
              message:
                'Variable "$input" got invalid value "foo bar"; Expected type TestEnum.',
              locations: [{ line: 2, column: 16 }]
            }
          ]
        });
      });
    });
  });

  describe("Handles nullable scalars", () => {
    const doc = `
        query ($string: String, $id: ID, $int: Int, $float: Float, $boolean: Boolean) {
          fieldWithNullableStringInput(input: $string)
          fieldWithNullableIDInput(input: $id)
          fieldWithNullableIntInput(input: $int)
          fieldWithNullableFloatInput(input: $float)
          fieldWithNullableBooleanInput(input: $boolean)
        }
      `;
    test("allows nullable inputs to be omitted", async () => {
      const result = await executeQuery(`
        {
          fieldWithNullableStringInput
          fieldWithNullableIDInput
          fieldWithNullableIntInput
          fieldWithNullableFloatInput
          fieldWithNullableBooleanInput
        }
      `);

      expect(result).toEqual({
        data: {
          fieldWithNullableStringInput: null,
          fieldWithNullableIDInput: null,
          fieldWithNullableIntInput: null,
          fieldWithNullableFloatInput: null,
          fieldWithNullableBooleanInput: null
        }
      });
    });

    test("allows nullable inputs to be omitted in a variable", async () => {
      const result = await executeQuery(doc);

      expect(result).toEqual({
        data: {
          fieldWithNullableStringInput: null,
          fieldWithNullableIDInput: null,
          fieldWithNullableIntInput: null,
          fieldWithNullableFloatInput: null,
          fieldWithNullableBooleanInput: null
        }
      });
    });

    test("allows nullable inputs to be omitted in an unlisted variable", async () => {
      const result = await executeQuery(`
        query {
          fieldWithNullableStringInput(input: $value)
          fieldWithNullableIDInput(input: $id)
          fieldWithNullableIntInput(input: $int)
          fieldWithNullableFloatInput(input: $float)
          fieldWithNullableBooleanInput(input: $boolean)
        }
      `);

      expect(result).toEqual({
        data: {
          fieldWithNullableStringInput: null,
          fieldWithNullableIDInput: null,
          fieldWithNullableIntInput: null,
          fieldWithNullableFloatInput: null,
          fieldWithNullableBooleanInput: null
        }
      });
    });

    test("allows nullable inputs to be set to null in a variable", async () => {
      const result = await executeQuery(doc, {
        string: null,
        id: null,
        int: null,
        float: null,
        boolean: null
      });

      expect(result).toEqual({
        data: {
          fieldWithNullableStringInput: "null",
          fieldWithNullableIDInput: "null",
          fieldWithNullableIntInput: "null",
          fieldWithNullableFloatInput: "null",
          fieldWithNullableBooleanInput: "null"
        }
      });
    });

    test("allows nullable inputs to be set to a value in a variable", async () => {
      const result = await executeQuery(doc, {
        string: "a",
        id: "id",
        int: 1,
        float: 1.5,
        boolean: true
      });

      expect(result).toEqual({
        data: {
          fieldWithNullableStringInput: '"a"',
          fieldWithNullableIDInput: '"id"',
          fieldWithNullableIntInput: "1",
          fieldWithNullableFloatInput: "1.5",
          fieldWithNullableBooleanInput: "true"
        }
      });
    });

    test("does not reuse previous inputs", async () => {
      const spy = jest.fn().mockReturnValue("test");
      const schema = new GraphQLSchema({
        query: new GraphQLObjectType({
          name: "TestType",
          fields: {
            inputRecorder: {
              type: GraphQLString,
              args: { input: { type: GraphQLString } },
              resolve: spy
            }
          }
        })
      });

      const document = `
        query ($string: String) {
          inputRecorder(input: $string)
        }
      `;
      const compiled: any = compileQuery(schema, parse(document), "");
      compiled.query(undefined, undefined, { string: "id" });
      expect(spy).toHaveBeenCalledWith(
        undefined,
        { input: "id" },
        undefined,
        expect.any(Object)
      );
      compiled.query(undefined, undefined, {});
      expect(spy).toHaveBeenCalledWith(
        undefined,
        {},
        undefined,
        expect.any(Object)
      );
    });

    test("allows nullable inputs to be set to a value directly", async () => {
      const result = await executeQuery(`
        {
          fieldWithNullableStringInput(input: "a")
          fieldWithNullableIDInput(input: "id")
          fieldWithNullableIntInput(input: 1)
          fieldWithNullableFloatInput(input: 1.5)
          fieldWithNullableBooleanInput(input: true)
        }
      `);

      expect(result).toEqual({
        data: {
          fieldWithNullableStringInput: '"a"',
          fieldWithNullableIDInput: '"id"',
          fieldWithNullableIntInput: "1",
          fieldWithNullableFloatInput: "1.5",
          fieldWithNullableBooleanInput: "true"
        }
      });
    });

    test("does not allow 64bit integers to be set", async () => {
      const result = await executeQuery(
        `
         query ($int: Int) {
          fieldWithNullableIntInput(input: $int)
        }
      `,
        { int: Number.MAX_SAFE_INTEGER + 1 }
      );

      expect(result).toMatchObject({
        errors: [
          {
            locations: [
              {
                column: 17,
                line: 2
              }
            ],
            message:
              'Variable "$int" got invalid value 9007199254740992; Expected type Int; ' +
              "Int cannot represent non 32-bit signed integer value: 9007199254740992"
          }
        ]
      });
    });

    test("does not bad inputs to be set to a value in a variable", async () => {
      const result = await executeQuery(doc, {
        string: ["a"],
        id: ["id"],
        int: 1.5,
        float: NaN,
        boolean: "hello"
      });

      expect(result).toMatchObject({
        errors: [
          {
            locations: [
              {
                column: 16,
                line: 2
              }
            ],
            message:
              'Variable "$string" got invalid value ["a"]; Expected type String; ' +
              'String cannot represent a non string value: ["a"]'
          },
          {
            locations: [
              {
                column: 33,
                line: 2
              }
            ],
            message:
              'Variable "$id" got invalid value ["id"]; Expected type ID; ' +
              'ID cannot represent value: ["id"]'
          },
          {
            locations: [
              {
                column: 42,
                line: 2
              }
            ],
            message:
              'Variable "$int" got invalid value 1.5; Expected type Int; ' +
              "Int cannot represent non-integer value: 1.5"
          },
          {
            locations: [
              {
                column: 53,
                line: 2
              }
            ],
            message:
              'Variable "$float" got invalid value NaN; Expected type Float; ' +
              "Float cannot represent non numeric value: NaN"
          },
          {
            locations: [
              {
                column: 68,
                line: 2
              }
            ],
            message:
              'Variable "$boolean" got invalid value "hello"; Expected type Boolean; ' +
              'Boolean cannot represent a non boolean value: "hello"'
          }
        ]
      });
    });
  });

  describe("Handles non-nullable scalars", () => {
    const doc = `
        query ($string: String!, $id: ID!, $int: Int!, $float: Float!, $boolean: Boolean!) {
          fieldWithNonNullableStringInput(input: $string)
          fieldWithNonNullableIDInput(input: $id)
          fieldWithNonNullableIntInput(input: $int)
          fieldWithNonNullableFloatInput(input: $float)
          fieldWithNonNullableBooleanInput(input: $boolean)
        }
      `;
    test("allows non-nullable inputs to be omitted given a default", async () => {
      const result = await executeQuery(`
        query ($value: String = "default") {
          fieldWithNonNullableStringInput(input: $value)
        }
      `);

      expect(result).toEqual({
        data: {
          fieldWithNonNullableStringInput: '"default"'
        }
      });
    });

    test("does not allow non-nullable inputs to be omitted in a variable", async () => {
      const result = await executeQuery(doc);

      expect(result).toMatchObject({
        errors: [
          {
            locations: [{ line: 2, column: 16 }],
            message:
              'Variable "$string" of required type "String!" was not provided.'
          },
          {
            locations: [
              {
                column: 34,
                line: 2
              }
            ],
            message: 'Variable "$id" of required type "ID!" was not provided.'
          },
          {
            locations: [
              {
                column: 44,
                line: 2
              }
            ],
            message: 'Variable "$int" of required type "Int!" was not provided.'
          },
          {
            locations: [
              {
                column: 56,
                line: 2
              }
            ],
            message:
              'Variable "$float" of required type "Float!" was not provided.'
          },
          {
            locations: [
              {
                column: 72,
                line: 2
              }
            ],
            message:
              'Variable "$boolean" of required type "Boolean!" was not provided.'
          }
        ]
      });
    });

    test("does not allow non-nullable inputs to be set to null in a variable", async () => {
      const result = await executeQuery(doc, {
        string: null,
        id: null,
        int: null,
        float: null,
        boolean: null
      });

      expect(result).toMatchObject({
        errors: [
          {
            locations: [
              {
                column: 16,
                line: 2
              }
            ],
            message:
              'Variable "$string" of non-null type "String!" must not be null.'
          },
          {
            locations: [
              {
                column: 34,
                line: 2
              }
            ],
            message: 'Variable "$id" of non-null type "ID!" must not be null.'
          },
          {
            locations: [
              {
                column: 44,
                line: 2
              }
            ],
            message: 'Variable "$int" of non-null type "Int!" must not be null.'
          },
          {
            locations: [
              {
                column: 56,
                line: 2
              }
            ],
            message:
              'Variable "$float" of non-null type "Float!" must not be null.'
          },
          {
            locations: [
              {
                column: 72,
                line: 2
              }
            ],
            message:
              'Variable "$boolean" of non-null type "Boolean!" must not be null.'
          }
        ]
      });
    });

    test("allows non-nullable inputs to be set to a value in a variable", async () => {
      const result = await executeQuery(doc, {
        string: "a",
        id: 1234,
        int: 1,
        float: 1.5,
        boolean: true
      });

      expect(result).toEqual({
        data: {
          fieldWithNonNullableStringInput: '"a"',
          fieldWithNonNullableIDInput: '"1234"',
          fieldWithNonNullableIntInput: "1",
          fieldWithNonNullableFloatInput: "1.5",
          fieldWithNonNullableBooleanInput: "true"
        }
      });
    });

    test("allows non-nullable inputs to be set to a value directly", async () => {
      const result = await executeQuery(`
        {
          fieldWithNonNullableStringInput(input: "a")
          fieldWithNonNullableIDInput(input: "id")
          fieldWithNonNullableIntInput(input: 1)
          fieldWithNonNullableFloatInput(input: 1.5)
          fieldWithNonNullableBooleanInput(input: true)
        }
      `);

      expect(result).toEqual({
        data: {
          fieldWithNonNullableStringInput: '"a"',
          fieldWithNonNullableIDInput: '"id"',
          fieldWithNonNullableIntInput: "1",
          fieldWithNonNullableFloatInput: "1.5",
          fieldWithNonNullableBooleanInput: "true"
        }
      });
    });

    test("reports error for missing non-nullable inputs", async () => {
      const result = await executeQuery("{ fieldWithNonNullableStringInput }");

      expect(result).toMatchObject({
        errors: [
          {
            message:
              'Argument "input" of required type "String!" was not provided.',
            locations: [{ line: 1, column: 3 }]
          }
        ]
      });
    });

    test("reports error for array passed into string input", async () => {
      const doc = `
        query ($value: String!) {
          fieldWithNonNullableStringInput(input: $value)
        }
      `;
      const result = await executeQuery(doc, { value: [1, 2, 3] });

      expect(result).toMatchObject({
        errors: [
          {
            message:
              'Variable "$value" got invalid value [1, 2, 3]; ' +
              "Expected type String; String cannot represent a non string value: [1, 2, 3]",
            locations: [{ line: 2, column: 16 }]
          }
        ]
      });
    });

    it("reports error for non-provided variables for non-nullable inputs", async () => {
      // Note: this test would typically fail validation before encountering
      // this execution error, however for queries which previously validated
      // and are being run against a new schema which have introduced a breaking
      // change to make a formerly non-required argument required, this asserts
      // failure before allowing the underlying code to receive a non-null value.

      const result = await executeQuery(`
        {
          fieldWithNonNullableStringInput(input: $foo)
        }
      `);

      expect(result).toMatchObject({
        data: {
          fieldWithNonNullableStringInput: null
        },
        errors: [
          {
            message:
              versionInfo.major >= 17
                ? 'Argument "TestType.fieldWithNonNullableStringInput(input:)" has invalid value: Expected variable "$foo" provided to type "String!" to provide a runtime value.'
                : 'Argument "input" of required type "String!" was provided the ' +
                  'variable "$foo" which was not provided a runtime value.',
            locations: [{ line: 3, column: 50 }],
            path: ["fieldWithNonNullableStringInput"]
          }
        ]
      });
    });
  });

  describe("Handles lists and nullability", () => {
    test("allows lists to be null", async () => {
      const doc = `
        query ($input: [String]) {
          list(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: null });

      expect(result).toEqual({ data: { list: "null" } });
    });

    test("allows deep nested lists", async () => {
      const doc = `
        query ($input: [[[String]]]) {
          superNestedList(input: $input)
        }
      `;
      const result = await executeQuery(doc, {
        input: [[["A"]], [["B"], ["C"]]]
      });

      expect(result).toEqual({
        data: { superNestedList: '[[["A"]], [["B"], ["C"]]]' }
      });
    });

    test("allows lists to contain values", async () => {
      const doc = `
        query ($input: [String]) {
          list(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: ["A"] });

      expect(result).toEqual({ data: { list: '["A"]' } });
    });

    test("allows lists to contain null", async () => {
      const doc = `
        query ($input: [String]) {
          list(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: ["A", null, "B"] });

      expect(result).toEqual({ data: { list: '["A", null, "B"]' } });
    });

    test("does not allow lists to contain unrelated items", async () => {
      const doc = `
        {
          list(input: [false])
        }
      `;
      const result = await executeQuery(doc);

      expect(result).toMatchObject({
        errors: [
          {
            locations: [
              {
                column: 23,
                line: 3
              }
            ],
            message:
              'Argument "input" of type "[String]" has invalid value [false].'
          }
        ]
      });
    });
    test("does not allow lists to be converted from unrelated items", async () => {
      const doc = `
        {
          list(input: false)
        }
      `;
      const result = await executeQuery(doc);

      expect(result).toMatchObject({
        errors: [
          {
            locations: [
              {
                column: 23,
                line: 3
              }
            ],
            message:
              'Argument "input" of type "[String]" has invalid value false.'
          }
        ]
      });
    });

    test("does not allow non-null lists to be null", async () => {
      const doc = `
        query ($input: [String]!) {
          nnList(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: null });

      expect(result).toMatchObject({
        errors: [
          {
            message:
              'Variable "$input" of non-null type "[String]!" must not be null.',
            locations: [{ line: 2, column: 16 }]
          }
        ]
      });
    });

    test("allows non-null lists to contain values", async () => {
      const doc = `
        query ($input: [String]!) {
          nnList(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: ["A"] });

      expect(result).toEqual({ data: { nnList: '["A"]' } });
    });

    test("allows non-null lists to contain null", async () => {
      const doc = `
        query ($input: [String]!) {
          nnList(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: ["A", null, "B"] });

      expect(result).toEqual({ data: { nnList: '["A", null, "B"]' } });
    });

    test("allows lists of non-nulls to be null", async () => {
      const doc = `
        query ($input: [String!]) {
          listNN(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: null });

      expect(result).toEqual({ data: { listNN: "null" } });
    });

    test("allows lists of non-nulls to contain values", async () => {
      const doc = `
        query ($input: [String!]) {
          listNN(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: ["A"] });

      expect(result).toEqual({ data: { listNN: '["A"]' } });
    });

    test("does not allow lists of non-nulls to contain null", async () => {
      const doc = `
        query ($input: [String!]) {
          listNN(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: ["A", null, "B"] });

      expect(result).toMatchObject({
        errors: [
          {
            message:
              'Variable "$input" got invalid value ["A", null, "B"]; ' +
              "Expected non-nullable type String! not to be null at value[1].",
            locations: [{ line: 2, column: 16 }]
          }
        ]
      });
    });

    test("does not allow non-null lists of non-nulls to be null", async () => {
      const doc = `
        query ($input: [String!]!) {
          nnListNN(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: null });

      expect(result).toMatchObject({
        errors: [
          {
            message:
              'Variable "$input" of non-null type "[String!]!" must not be null.',
            locations: [{ line: 2, column: 16 }]
          }
        ]
      });
    });

    test("allows non-null lists of non-nulls to contain values", async () => {
      const doc = `
        query ($input: [String!]!) {
          nnListNN(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: ["A"] });

      expect(result).toEqual({ data: { nnListNN: '["A"]' } });
    });

    test("does not allow non-null lists of non-nulls to contain null", async () => {
      const doc = `
        query ($input: [String!]!) {
          nnListNN(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: ["A", null, "B"] });

      expect(result).toMatchObject({
        errors: [
          {
            message:
              'Variable "$input" got invalid value ["A", null, "B"]; ' +
              "Expected non-nullable type String! not to be null at value[1].",
            locations: [{ line: 2, column: 16 }]
          }
        ]
      });
    });

    test("does not allow invalid types to be used as values", async () => {
      const doc = `
        query ($input: TestType!) {
          fieldWithObjectInput(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: { list: ["A", "B"] } });

      expect(result).toMatchObject({
        errors: [
          {
            message:
              'Variable "$input" expected value of type "TestType!" which ' +
              "cannot be used as an input type.",
            locations: [{ line: 2, column: 24 }]
          }
        ]
      });
    });

    test("does not allow unknown types to be used as values", async () => {
      const doc = `
        query ($input: UnknownType!) {
          fieldWithObjectInput(input: $input)
        }
      `;
      const result = await executeQuery(doc, { input: "whoknows" });

      expect(result).toMatchObject({
        errors: [
          {
            message:
              'Variable "$input" expected value of type "UnknownType!" which ' +
              "cannot be used as an input type.",
            locations: [{ line: 2, column: 24 }]
          }
        ]
      });
    });
  });

  describe("Handles default values", () => {
    test("allows inputs with default values to be omitted", async () => {
      const result = await executeQuery(`
        query {
          fieldWithDefaultInputValue(input: { a: "test" })
        }
      `);

      expect(result).toEqual({
        data: {
          fieldWithDefaultInputValue: '{ a: "test", b: "default" }'
        }
      });
    });

    test("allows inputs with default values to be ommited from variable", async () => {
      const result = await executeQuery(
        `
        query ($value: TestInputObjectWithDefaultValue!) {
          fieldWithDefaultInputValue(input: $value)
        }
      `,
        { value: { a: "test" } }
      );

      expect(result).toEqual({
        data: {
          fieldWithDefaultInputValue: '{ a: "test", b: "default" }'
        }
      });
    });
  });

  describe("Execute: Uses argument default values", () => {
    test("when no argument provided", async () => {
      const result = await executeQuery("{ fieldWithDefaultArgumentValue }");

      expect(result).toEqual({
        data: {
          fieldWithDefaultArgumentValue: '"Hello World"'
        }
      });
    });

    test("when omitted variable provided", async () => {
      const result = await executeQuery(`
        query ($optional: String) {
          fieldWithDefaultArgumentValue(input: $optional)
        }
      `);

      expect(result).toEqual({
        data: {
          fieldWithDefaultArgumentValue: '"Hello World"'
        }
      });
    });

    test("not when argument cannot be coerced", async () => {
      const result = await executeQuery(`
        {
          fieldWithDefaultArgumentValue(input: WRONG_TYPE)
        }
      `);

      expect(result).toMatchObject({
        errors: [
          {
            message:
              'Argument "input" of type "String" has invalid value WRONG_TYPE.',
            locations: [{ line: 3, column: 48 }]
          }
        ]
      });
    });

    test("when no runtime value is provided to a non-null argument", async () => {
      const result = await executeQuery(`
        query optionalVariable($optional: String) {
          fieldWithNonNullableStringInputAndDefaultArgumentValue(input: $optional)
        }
      `);

      expect(result).toEqual({
        data: {
          fieldWithNonNullableStringInputAndDefaultArgumentValue:
            '"Hello World"'
        }
      });
    });
    test("when null is provided to a non-null argument with default argument", async () => {
      const result = await executeQuery(
        `
        query optionalVariable($optional: String) {
          fieldWithNonNullableStringInputAndDefaultArgumentValue(input: $optional)
        }
      `,
        { optional: null }
      );

      expect(result).toMatchObject({
        data: {
          fieldWithNonNullableStringInputAndDefaultArgumentValue: null
        },
        errors: [
          {
            message:
              versionInfo.major >= 17
                ? 'Argument "TestType.fieldWithNonNullableStringInputAndDefaultArgumentValue(input:)" has invalid value: Expected variable "$optional" provided to non-null type "String!" not to be null.'
                : 'Argument "input" of non-null type "String!" must not be null.',
            locations: [{ line: 3, column: 73 }],
            path: ["fieldWithNonNullableStringInputAndDefaultArgumentValue"]
          }
        ]
      });
    });
  });
});

describe("Execute: Applies SDL-defined default values (#295)", () => {
  const sdlSchema = buildSchema(`
    input In {
      x: Int = 5
    }
    type Query {
      echo(a: Int = 3, input: In): String
    }
  `);
  sdlSchema.getQueryType()!.getFields().echo.resolve = (_source, args) =>
    JSON.stringify(args);

  test("applies defaults for an inline literal argument", async () => {
    const result = await executeQuery(
      `{ echo(input: {}) }`,
      undefined,
      sdlSchema
    );

    expect(result).toEqual({
      data: { echo: JSON.stringify({ a: 3, input: { x: 5 } }) }
    });
  });

  test("applies defaults when the argument comes from a variable", async () => {
    const result = await executeQuery(
      `query ($input: In) { echo(input: $input) }`,
      { input: {} },
      sdlSchema
    );

    expect(result).toEqual({
      data: { echo: JSON.stringify({ a: 3, input: { x: 5 } }) }
    });
  });
});

describe("Execute: non-null inputs with default values", () => {
  const sdlSchema = buildSchema(`
    input In {
      n: String! = "nd"
      b: String
    }
    type Query {
      echo(input: In, s: String! = "arg"): String
    }
  `);
  sdlSchema.getQueryType()!.getFields().echo.resolve = (_source, args) =>
    JSON.stringify({ s: args.s, input: args.input });

  test.each([
    [
      "omitted input object field",
      `query ($v: In) { echo(input: $v) }`,
      {
        v: { b: "q" }
      }
    ],
    [
      "omitted variable with default",
      `query ($v: String! = "vd") { echo(s: $v) }`,
      {}
    ],
    [
      "provided variable with default",
      `query ($v: String! = "vd") { echo(s: $v) }`,
      {
        v: "given"
      }
    ]
  ])("%s matches GraphQL.js", async (_name, query, variableValues) => {
    const reference = await execute({
      schema: sdlSchema,
      document: parse(query),
      variableValues
    });
    expect(reference.errors).toBeUndefined();
    expect(await executeQuery(query, variableValues, sdlSchema)).toEqual(
      reference
    );
  });

  test.each([
    [
      "input object field",
      `query ($v: In) { echo(input: $v) }`,
      {
        v: { n: null }
      }
    ],
    ["variable", `query ($v: String! = "vd") { echo(s: $v) }`, { v: null }]
  ])("rejects an explicit null %s", async (_name, query, variableValues) => {
    const reference = await execute({
      schema: sdlSchema,
      document: parse(query),
      variableValues
    });
    expect(reference.errors).toHaveLength(1);
    const result: any = await executeQuery(query, variableValues, sdlSchema);
    expect(result.errors).toHaveLength(1);
    expect(result.data).toBeUndefined();
  });
});

describe("Execute: variables combined with SDL-defined defaults (#313)", () => {
  const sdlSchema = buildSchema(`
    input P { a: Int, b: String = "dflt" }
    type Query {
      f(p: P! = {}): String
      g(p: [P]): String
      h(x: Int! = 5): String
    }
  `);
  const fields = sdlSchema.getQueryType()!.getFields();
  for (const name of ["f", "g", "h"]) {
    fields[name].resolve = (_source, args) => JSON.stringify(args);
  }

  test.each([
    [
      "omitted variable for a scalar argument default",
      "query ($v: Int) { h(x: $v) }"
    ],
    [
      "omitted variable for an input object argument default",
      "query ($v: P) { f(p: $v) }"
    ],
    ["empty object variable default", "query ($v: P = {}) { f(p: $v) }"],
    ["object variable default", "query ($v: P = {a: 1}) { f(p: $v) }"],
    ["list variable default", "query ($v: [P] = [{a: 1}]) { g(p: $v) }"]
  ])("%s matches GraphQL.js", async (_name, query) => {
    const reference = await execute({
      schema: sdlSchema,
      document: parse(query),
      variableValues: {}
    });
    expect(reference.errors).toBeUndefined();
    expect(await executeQuery(query, {}, sdlSchema)).toEqual(reference);
  });
});

describe("Execute: opaque default values in variable coercion", () => {
  const Big = new GraphQLScalarType({
    name: "Big",
    serialize: (value) => String(value),
    parseValue: (value) => BigInt(value as string)
  });
  const Stamp = new GraphQLScalarType({
    name: "Stamp",
    serialize: (value) => String((value as Date).getTime()),
    parseValue: (value) => new Date(value as number)
  });
  const OpaqueInput = new GraphQLInputObjectType({
    name: "OpaqueInput",
    fields: {
      big: { type: Big, defaultValue: 42n },
      requiredBig: { type: new GraphQLNonNull(Big), defaultValue: 7n },
      at: { type: Stamp, defaultValue: new Date(1000) },
      bigs: { type: new GraphQLList(Big), defaultValue: [1n, 2n] },
      label: { type: GraphQLString }
    }
  });
  const opaqueSchema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "Query",
      fields: {
        echo: {
          type: GraphQLString,
          args: { input: { type: OpaqueInput } },
          resolve: (_source, { input }) =>
            JSON.stringify({
              big: [typeof input.big, String(input.big)],
              requiredBig: [
                typeof input.requiredBig,
                String(input.requiredBig)
              ],
              at: [input.at instanceof Date, String(input.at?.getTime())],
              bigs: input.bigs.map((big: unknown) => [typeof big, String(big)])
            })
        }
      }
    })
  });
  const query = "query ($v: OpaqueInput) { echo(input: $v) }";

  test.each([
    ["omitted fields use their defaults", { v: {} }],
    ["provided fields override defaults", { v: { big: "5", requiredBig: "6" } }]
  ])("%s", async (_name, variableValues) => {
    const reference = await execute({
      schema: opaqueSchema,
      document: parse(query),
      variableValues
    });
    expect(reference.errors).toBeUndefined();
    expect(await executeQuery(query, variableValues, opaqueSchema)).toEqual(
      reference
    );
  });

  test("keeps bigint and Date defaults as their internal values", async () => {
    const result: any = await executeQuery(query, { v: {} }, opaqueSchema);
    expect(JSON.parse(result.data.echo)).toEqual({
      big: ["bigint", "42"],
      requiredBig: ["bigint", "7"],
      at: [true, "1000"],
      bigs: [
        ["bigint", "1"],
        ["bigint", "2"]
      ]
    });
  });

  test("gives each execution its own list", async () => {
    const lists: unknown[] = [];
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          echo: {
            type: GraphQLString,
            args: { input: { type: OpaqueInput } },
            resolve: (_source, { input }) => {
              lists.push(input.bigs);
              input.bigs.push(3n);
              return String(input.bigs.length);
            }
          }
        }
      })
    });
    const first = await executeQuery(query, { v: {} }, schema);
    const second = await executeQuery(query, { v: {} }, schema);
    expect(first).toEqual({ data: { echo: "3" } });
    expect(second).toEqual({ data: { echo: "3" } });
    expect(lists[0]).not.toBe(lists[1]);
  });
});

describe("Execute: variable values that GraphQL.js coerces differently", () => {
  const valuesSchema = buildSchema(`
    input Range {
      min: Int
      max: Int
    }
    input Filter {
      term: String!
      sort: String! = "ASC"
      label: String = "dflt"
      note: String
      range: Range
    }
    type Query {
      range(r: Range): String
      ranges(r: [Range]): String
      ints(i: [Int]): String
      strings(s: [String]): String
      filter(f: Filter): String
      echo(s: String): String
      id(id: ID!): String
    }
  `);
  const fields = (valuesSchema.getQueryType() as GraphQLObjectType).getFields();
  for (const name of Object.keys(fields)) {
    fields[name].resolve = (_source, args) => JSON.stringify(args);
  }

  async function executeBoth(query: string, variableValues: unknown) {
    const reference = await execute({
      schema: valuesSchema,
      document: parse(query),
      variableValues: variableValues as any
    });
    const result: any = await executeQuery(query, variableValues, valuesSchema);
    return { reference, result };
  }

  test.each([
    ["an input object", "query ($r: Range) { range(r: $r) }", { r: [] }],
    [
      "an item of a list of input objects",
      "query ($r: [Range]) { ranges(r: $r) }",
      { r: [{ min: 1 }, []] }
    ],
    [
      "an input object field",
      "query ($f: Filter) { filter(f: $f) }",
      { f: { term: "a", range: [] } }
    ]
  ])("rejects a list given for %s", async (_name, query, variableValues) => {
    const { reference, result } = await executeBoth(query, variableValues);
    // GraphQL.js 15 still coerces lists as input objects
    if (versionInfo.major >= 16) {
      expect(reference.errors).toHaveLength(1);
    }
    expect(result.data).toBeUndefined();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].message).toMatch(
      /; Expected type Range to be an object\.$/
    );
  });

  test("ignores inherited variables", async () => {
    const required = await executeBoth(
      "query ($id: ID!) { id(id: $id) }",
      Object.create({ id: "1" })
    );
    expect(required.reference.errors).toHaveLength(1);
    expect(required.result).toEqual({
      errors: [
        expect.objectContaining({
          message: 'Variable "$id" of required type "ID!" was not provided.'
        })
      ]
    });

    const query =
      "query ($a: String, $s: String) { a: echo(s: $a) s: echo(s: $s) }";
    const optional = await executeBoth(
      query,
      Object.assign(Object.create({ s: "inherited" }), { a: "own" })
    );
    expect(optional.reference).toEqual({
      data: { a: '{"s":"own"}', s: "{}" }
    });
    expect(optional.result).toEqual(optional.reference);

    const nullPrototype = await executeBoth(
      query,
      Object.assign(Object.create(null), { s: "own" })
    );
    expect(nullPrototype.reference).toEqual({
      data: { a: "{}", s: '{"s":"own"}' }
    });
    expect(nullPrototype.result).toEqual(nullPrototype.reference);
  });

  test.each([
    [
      "omits input object fields set to undefined",
      { f: { term: "a", sort: undefined, label: undefined, note: undefined } }
    ],
    [
      "reads inherited input object fields",
      {
        f: Object.assign(Object.create({ label: null, note: "n" }), {
          term: "a"
        })
      }
    ]
  ])("%s", async (_name, variableValues) => {
    const { reference, result } = await executeBoth(
      "query ($f: Filter) { filter(f: $f) }",
      variableValues
    );
    expect(reference.errors).toBeUndefined();
    expect(result).toEqual(reference);
  });

  test("rejects an inherited null for a non-null input object field", async () => {
    const { reference, result } = await executeBoth(
      "query ($f: Filter) { filter(f: $f) }",
      { f: Object.assign(Object.create({ sort: null }), { term: "a" }) }
    );
    expect(reference.errors).toHaveLength(1);
    expect(result.data).toBeUndefined();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].message).toMatch(
      /Expected non-nullable type String! not to be null at value\.sort\.$/
    );
  });

  test.each([
    ["a Set", "query ($i: [Int]) { ints(i: $i) }", { i: new Set([1, 2]) }],
    [
      "an iterable object",
      "query ($i: [Int]) { ints(i: $i) }",
      {
        i: {
          *[Symbol.iterator]() {
            yield 1;
            yield 2;
          }
        }
      }
    ],
    [
      "a Set of input objects",
      "query ($r: [Range]) { ranges(r: $r) }",
      { r: new Set([{ min: 1 }, { max: 2 }]) }
    ],
    ["a string", "query ($s: [String]) { strings(s: $s) }", { s: "ab" }]
  ])("coerces %s given for a list", async (_name, query, variableValues) => {
    const { reference, result } = await executeBoth(query, variableValues);
    expect(reference.errors).toBeUndefined();
    expect(result).toEqual(reference);
  });

  test("rejects invalid items of a Set given for a list", async () => {
    const { reference, result } = await executeBoth(
      "query ($r: [Range]) { ranges(r: $r) }",
      { r: new Set([{ min: 1 }, 1]) }
    );
    expect(reference.errors).toHaveLength(1);
    expect(result.data).toBeUndefined();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].message).toMatch(
      /; Expected type Range to be an object\.$/
    );
  });

  test("reads variables given as an empty string like any other string", async () => {
    const query = "query ($length: String) { echo(s: $length) }";
    for (const variableValues of ["", "abc"]) {
      // GraphQL.js 15 and 16 refuse variables that are not an object
      if (versionInfo.major >= 17) {
        const { reference } = await executeBoth(query, variableValues);
        expect(reference.errors).toHaveLength(1);
      }
      const result: any = await executeQuery(
        query,
        variableValues,
        valuesSchema
      );
      expect(result.data).toBeUndefined();
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].message).toMatch(
        /^Variable "\$length" got invalid value \d; Expected type String;/
      );
    }
  });
});
