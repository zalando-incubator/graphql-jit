import {
  assertObjectType,
  DocumentNode,
  execute,
  GraphQLSchema,
  parse,
  validate
} from "graphql";
import { makeExecutableSchema } from "@graphql-tools/schema";
import { compileQuery, isCompiledQuery } from "../execution";
import { fieldExpansionEnricher } from "../resolve-info";

test.each([
  ["direct", "child { a } child { b }"],
  ["direct reversed", "child { b } child { a }"],
  ["aliased", "left: child { a } right: child { b }"],
  ["mixed", "...Children ... on Node { child { c } } child { b }"],
  ["mixed reversed", "child { b } ... on Node { child { c } } ...Children"],
  ["deep", "child { child { child { a } } } child { child { child { b } } }"],
  ["abstract", "child { a } child { ... on Node { b } ... on Other { c } }"],
  [
    "disjoint abstract fragment",
    "child { a ... on NodeOnly { c } } child { b }"
  ]
])("merges %s expansion by schema field name", async (mode, selections) => {
  const abstract = mode === "abstract" || mode === "disjoint abstract fragment";
  function node(typename: string, depth: number): any {
    return {
      __typename: typename,
      a: 1,
      b: 2,
      c: 3,
      child: depth === 0 ? null : node(typename, depth - 1)
    };
  }
  const schema = makeExecutableSchema({
    typeDefs: `
      type Query { root: Node sibling: Node }
      interface Child { a: Int b: Int c: Int }
      interface NodeOnly { c: Int }
      type Node implements Child & NodeOnly { child: ${
        abstract ? "Child" : "Node"
      } a: Int b: Int c: Int }
      type Other implements Child { a: Int b: Int c: Int }
    `
  });
  const mixed = mode.startsWith("mixed");
  const document = parse(`
    query Main { root { ${selections} } ${
      mixed ? "sibling { ...Children }" : ""
    } }
    ${
      mixed
        ? "query Other { sibling { ...Children } } fragment Children on Node { child { a } }"
        : ""
    }
  `);
  expect(validate(schema, document)).toEqual([]);
  const expansions: Record<string, any> = {};
  const { root, sibling } = assertObjectType(schema.getQueryType()).getFields();
  root.resolve = sibling.resolve = (_root, _args, typename, info) => {
    expansions[info.fieldName] = (info as any).fieldExpansion;
    const value = node("Node", 3);
    if (abstract) value.child.__typename = typename;
    return value;
  };
  const compiled = compileQuery(schema, document, "Main", {
    resolverInfoEnricher: fieldExpansionEnricher
  });
  if (!isCompiledQuery(compiled)) throw compiled;

  // GraphQL.js has already applied fragment conditions and collected response
  // keys. Fold the two aliased child responses back under their schema name.
  for (const type of abstract ? ["Node", "Other"] : ["Node"]) {
    const reference = await execute({
      schema,
      document,
      operationName: "Main",
      contextValue: type
    });
    expect(reference.errors).toBeUndefined();
    const data = reference.data as any;
    const expected =
      mode === "aliased"
        ? { child: { ...data.root.left, ...data.root.right } }
        : data.root;
    function checkFields(expansion: any, result: any, childType: string) {
      expect(Object.keys(expansion).sort()).toEqual(Object.keys(result).sort());
      if (result.child)
        checkFields(expansion.child[childType], result.child, "Node");
    }
    for (let request = 0; request < 2; request++) {
      await compiled.query(undefined, type, {});
      checkFields(expansions.root.Node, expected, type);
      if (mixed) checkFields(expansions.sibling.Node, data.sibling, "Node");
    }
    if (mixed) {
      expansions.root.Node.child.Node.extra = {};
      await compiled.query(undefined, type, {});
      checkFields(expansions.sibling.Node, data.sibling, "Node");
      const other = compileQuery(schema, document, "Other", {
        resolverInfoEnricher: fieldExpansionEnricher
      });
      if (!isCompiledQuery(other)) throw other;
      await other.query(undefined, type, {});
      checkFields(expansions.sibling.Node, data.sibling, "Node");
    }
  }
});

describe("resolver info", () => {
  let inf: any;
  const schema = makeExecutableSchema({
    typeDefs: `
        type Query {
          foo: Foo
        }
        type Foo {
          a: String
          b: Int
          c: Boolean!
          d: Bar
        }
        type Bar {
          e: String!
          f: Boolean!
        }
      `,
    resolvers: {
      Query: {
        foo(_: any, _1: any, _2: any, info: any) {
          inf = info;
        }
      }
    }
  });

  afterEach(() => {
    inf = undefined;
  });

  describe("Field info enricher", () => {
    const normalResolveInfoFields = [
      "fieldName",
      "fieldNodes",
      "returnType",
      "parentType",
      "schema",
      "fragments",
      "operation",
      "rootValue",
      "variableValues",
      "path"
    ].sort();

    test("no enricher provided", () => {
      const prepared = compileQuery(schema, parse(`query { foo { a } }`), "");
      if (!isCompiledQuery(prepared)) {
        throw prepared;
      }
      prepared.query(undefined, undefined, {});
      expect(Object.keys(inf).sort()).toEqual(normalResolveInfoFields);
    });
    test("null enricher provided", () => {
      const prepared = compileQuery(schema, parse(`query { foo { a } }`), "", {
        resolverInfoEnricher: null as any
      });
      if (!isCompiledQuery(prepared)) {
        throw prepared;
      }
      prepared.query(undefined, undefined, {});
      expect(Object.keys(inf).sort()).toEqual(normalResolveInfoFields);
    });
    test("enricher with wrong type provided", () => {
      expect(() =>
        compileQuery(schema, parse(`query { foo { a } }`), "", {
          resolverInfoEnricher: {} as any
        })
      ).toThrow();
    });

    test("enricher can overrule resolve info properties", () => {
      const prepared = compileQuery(schema, parse(`query { foo { a } }`), "", {
        resolverInfoEnricher: () => ({ schema: "hello" })
      });
      if (!isCompiledQuery(prepared)) {
        throw prepared;
      }
      prepared.query(undefined, undefined, {});
      expect(Object.keys(inf).sort()).toEqual(normalResolveInfoFields);
      expect(inf.schema).toBe("hello");
    });

    test("enricher can add properties", () => {
      const prepared = compileQuery(schema, parse(`query { foo { a } }`), "", {
        resolverInfoEnricher: () => ({ fancyNewField: "hello" })
      });
      if (!isCompiledQuery(prepared)) {
        throw prepared;
      }
      prepared.query(undefined, undefined, {});
      expect(Object.keys(inf).sort()).toEqual(
        normalResolveInfoFields.concat("fancyNewField").sort()
      );
      expect(inf.fancyNewField).toBe("hello");
    });

    // The type system covers for a lot of these cases but
    // not everyone is using Typescript.
    describe("enricher return types", () => {
      function testReturn(
        value: any,
        fields: string[] = normalResolveInfoFields
      ) {
        const prepared = compileQuery(
          schema,
          parse(`query { foo { a } }`),
          "",
          { resolverInfoEnricher: () => value }
        );
        if (!isCompiledQuery(prepared)) {
          throw prepared;
        }
        prepared.query(undefined, undefined, {});
        expect(Object.keys(inf).sort()).toEqual(fields.sort());
      }

      test("enricher that returns object", () => {
        testReturn({ test: "" }, normalResolveInfoFields.concat("test"));
        testReturn(
          { test: "", test1: null },
          normalResolveInfoFields.concat("test", "test1")
        );
        testReturn(
          { test: {}, test1: null },
          normalResolveInfoFields.concat("test", "test1")
        );
      });
      test("enricher that returns falsy value", () => {
        testReturn(null);
        testReturn(undefined);
        testReturn(false);
        testReturn(0);
      });
      test("enricher that returns a string", () => {
        testReturn("");
        testReturn("string");
      });
      test("enricher that returns arrays", () => {
        testReturn([]);
        testReturn(["string"]);
        testReturn([null]);
        testReturn([1]);
        testReturn([{ test: "" }]);
      });
      test("enricher that returns a number", () => {
        testReturn(1.2);
        testReturn(1);
      });
      test("enricher that returns a number", () => {
        testReturn(1.2);
        testReturn(1);
      });
    });
  });

  describe("Field Expansion", () => {
    function executeQuery(
      schema: GraphQLSchema,
      document: DocumentNode,
      rootValue?: any,
      contextValue?: any,
      variableValues?: any,
      operationName?: string
    ) {
      const prepared: any = compileQuery(
        schema,
        document as any,
        operationName || "",
        { resolverInfoEnricher: fieldExpansionEnricher }
      );
      if (!isCompiledQuery(prepared)) {
        return prepared;
      }
      return prepared.query(rootValue, contextValue, variableValues || {});
    }

    describe("simple types", () => {
      test("all selection fields of the current resolver", async () => {
        const result = await executeQuery(
          schema,
          parse(`query { foo { a d { e } } }`)
        );
        expect(result.errors).not.toBeDefined();
        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Foo": {
              "a": {
                Symbol(LeafFieldSymbol): true,
              },
              "d": {
                "Bar": {
                  "e": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
              },
            },
          }
        `);
      });

      test("with fragments", async () => {
        await executeQuery(
          schema,
          parse(
            `
          query {
            foo {
              ...fooFragment1
              a
              b
              ... on Foo {
                c
                d { f }
                ...fooFragment1
              }
            }
          }
          fragment fooFragment1 on Foo {
            a
            b
            d { e }
          }
          `
          )
        );

        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Foo": {
              "a": {
                Symbol(LeafFieldSymbol): true,
              },
              "b": {
                Symbol(LeafFieldSymbol): true,
              },
              "c": {
                Symbol(LeafFieldSymbol): true,
              },
              "d": {
                "Bar": {
                  "e": {
                    Symbol(LeafFieldSymbol): true,
                  },
                  "f": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
              },
            },
          }
        `);
      });

      test("inline fragments", async () => {
        await executeQuery(
          schema,
          parse(
            `
          query {
            foo {
              ... {
                ... {
                  d {
                    ... {
                      e
                    }
                  }
                }
              }
            }
          }
          `
          )
        );

        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Foo": {
              "d": {
                "Bar": {
                  "e": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
              },
            },
          }
        `);
      });

      test("aggregate multiple selections of the same field", async () => {
        await executeQuery(
          schema,
          parse(
            `
          query {
            foo {
              a
            }
            foo {
              b
            }
            foo {
              c
            }
          }
          `
          )
        );

        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Foo": {
              "a": {
                Symbol(LeafFieldSymbol): true,
              },
              "b": {
                Symbol(LeafFieldSymbol): true,
              },
              "c": {
                Symbol(LeafFieldSymbol): true,
              },
            },
          }
        `);
      });
    });

    describe("interfaces", () => {
      let inf: any;
      const schema = makeExecutableSchema({
        typeDefs: `
        type Query {
          iBar: IBar
        }
        interface IBar {
          id: ID!
          title: String
        }
        type Bar1 implements IBar {
          id: ID!
          title: String
          b1: Int!
        }
        type Bar2 implements IBar {
          id: ID!
          title: String
          b2: Boolean!
        }
      `,
        resolvers: {
          Query: {
            iBar(_: any, _1: any, _2: any, info: any) {
              inf = info;
            }
          },
          IBar: {
            __resolveType() {
              return "Bar1";
            }
          }
        }
      });

      afterEach(() => {
        inf = undefined;
      });

      test("compute interface field nodes", async () => {
        const result = await executeQuery(
          schema,
          parse(
            `
            query {
              iBar {
                id
                title
              }
            }
          `
          )
        );

        expect(result.errors).not.toBeDefined();

        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Bar1": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Bar2": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "IBar": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
          }
        `);
      });

      test("fields per type", async () => {
        const result = await executeQuery(
          schema,
          parse(
            `
            query {
              iBar {
                id
                title
                ... on Bar1 {
                  b1
                }
                ... on Bar2 {
                  b2
                }
              }
            }
          `
          )
        );
        expect(result.errors).not.toBeDefined();
        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Bar1": {
              "b1": {
                Symbol(LeafFieldSymbol): true,
              },
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Bar2": {
              "b2": {
                Symbol(LeafFieldSymbol): true,
              },
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "IBar": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
          }
        `);
      });

      test("fields per type - with fragments", async () => {
        const result = await executeQuery(
          schema,
          parse(
            `
            query {
              iBar {
                id
                title
                ... on Bar1 {
                  b1
                  ...bar1
                }
                ... on Bar2 {
                  b2
                }
                ...bar2
              }
            }
            fragment bar1 on Bar1 {
              id
              b1
            }
            fragment bar2 on Bar2 {
              title
              b2
            }
          `
          )
        );

        expect(result.errors).not.toBeDefined();
        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Bar1": {
              "b1": {
                Symbol(LeafFieldSymbol): true,
              },
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Bar2": {
              "b2": {
                Symbol(LeafFieldSymbol): true,
              },
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "IBar": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
          }
        `);
      });

      test("aggregate multiple selections of the same field", async () => {
        const result = await executeQuery(
          schema,
          parse(
            `
            query {
              iBar {
                id
              }
              iBar {
                title
              }
              iBar {
                ... on Bar1 {
                  b1
                }
              }
              iBar {
                ... on Bar2 {
                  b2
                }
              }
            }
          `
          )
        );

        expect(result.errors).not.toBeDefined();

        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Bar1": {
              "b1": {
                Symbol(LeafFieldSymbol): true,
              },
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Bar2": {
              "b2": {
                Symbol(LeafFieldSymbol): true,
              },
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "IBar": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "title": {
                Symbol(LeafFieldSymbol): true,
              },
            },
          }
        `);
      });
    });

    describe("unions", () => {
      let inf: any;
      const schema = makeExecutableSchema({
        typeDefs: `
        type Query {
          uBaz: Baz
        }
        union Baz = Foo | Bar
        type Foo {
          common: String
          foo: String
        }
        type Bar {
          common: String
          bar: Int
        }
      `,
        resolvers: {
          Query: {
            uBaz(_: any, _1: any, _2: any, info: any) {
              inf = info;
            }
          },
          Baz: {
            __resolveType() {
              return "Foo";
            }
          }
        }
      });

      afterEach(() => {
        inf = undefined;
      });

      test("union field nodes", async () => {
        const result = await executeQuery(
          schema,
          parse(
            `
            query {
              uBaz {
                ... on Foo {
                  foo
                }
                ... on Bar {
                  bar
                }
              }
            }
          `
          )
        );

        expect(result.errors).not.toBeDefined();
        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Bar": {
              "bar": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Foo": {
              "foo": {
                Symbol(LeafFieldSymbol): true,
              },
            },
          }
        `);
      });

      test("union field nodes - repeating names", async () => {
        const result = await executeQuery(
          schema,
          parse(
            `
            query {
              uBaz {
                ... on Foo {
                  foo
                  common
                }
                ... on Bar {
                  bar
                }
              }
            }
          `
          )
        );

        expect(result.errors).not.toBeDefined();
        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Bar": {
              "bar": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Foo": {
              "common": {
                Symbol(LeafFieldSymbol): true,
              },
              "foo": {
                Symbol(LeafFieldSymbol): true,
              },
            },
          }
        `);
      });

      test("__typename", async () => {
        const result = await executeQuery(
          schema,
          parse(`
          query {
            uBaz {
              __typename
              alias: __typename
            }
          }
        `)
        );
        expect(result.errors).not.toBeDefined();
        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Bar": {},
            "Foo": {},
          }
        `);
      });

      test("unions with fragments", async () => {
        const result = await executeQuery(
          schema,
          parse(
            `
            query {
              uBaz {
                ...foo
                ...bar
              }
            }
            fragment foo on Foo {
              foo
            }
            fragment bar on Bar {
              bar
            }
          `
          )
        );

        expect(result.errors).not.toBeDefined();
        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Bar": {
              "bar": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Foo": {
              "foo": {
                Symbol(LeafFieldSymbol): true,
              },
            },
          }
        `);
      });

      test("aggregate multiple selections of the same field", async () => {
        const result = await executeQuery(
          schema,
          parse(
            `
            query {
              uBaz {
                ...bar
              }
              ... {
                uBaz {
                  ...foo
                }
              }
            }
            fragment foo on Foo {
              foo
            }
            fragment bar on Bar {
              bar
            }
          `
          )
        );

        expect(result.errors).not.toBeDefined();
        expect(inf.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Bar": {
              "bar": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Foo": {
              "foo": {
                Symbol(LeafFieldSymbol): true,
              },
            },
          }
        `);
      });
    });

    describe("lists, inputs, unions and interfaces 2", () => {
      let infNode: any;
      let infElements: any;
      let infMedia: any;
      const schema = makeExecutableSchema({
        typeDefs: `
        type Query {
          node(id: ID!): Node!
          elements(like: String!): [DocumentElement!]!
          media(tags: [String!]!): [Media!]!
        }
        interface Node {
          id: ID!
        }
        interface Media {
          url: String!
          tags: [Tag!]
        }
        type Tag implements Node {
          id: ID!
          name: String!
        }
        union DocumentElement = Image | Video | Div
        type Div {
          children: [DocumentElement!]
        }
        type Image implements Node & Media {
          id: ID!
          url: String!
          tags: [Tag!]
          width: Int
        }
        type Video implements Node & Media {
          id: ID!
          url: String!
          tags: [Tag!]
          source: VideoSource
        }
        enum VideoSource {
          YOUTUBE
          VIMEO
        }
      `,
        resolvers: {
          Query: {
            node(_: any, { id }: any, _2: any, info: any) {
              infNode = info;
              return {
                id,
                url: "https://example.com",
                children: [],
                width: 50
              };
            },
            elements(_: any, _1: any, _2: any, info: any) {
              infElements = info;
              return [];
            },
            media(_: any, _1: any, _2: any, info: any) {
              infMedia = info;
              return [];
            }
          },
          Node: {
            __resolveType() {
              return "Image";
            }
          },
          Media: {
            __resolveType() {
              return "Video";
            }
          },
          DocumentElement: {
            __resolveType() {
              return "Div";
            }
          }
        }
      });

      afterEach(() => {
        infNode = undefined;
        infElements = undefined;
        infMedia = undefined;
      });

      test("node", async () => {
        const doc = parse(`
        query {
          node(id: "root") {
            id
            ... on Image {
              width
            }
            ... on DocumentElement {
              __typename
              ... on Image {
                url
                tags {
                  name
                }
              }
              ... on Media {
                tags {
                  id
                }
              }
            }
          }
        }
      `);
        const result = await executeQuery(schema, doc);
        const validationErrors = validate(schema, doc);
        if (validationErrors.length > 0) {
          console.error(validationErrors);
        }
        expect(validationErrors.length).toBe(0);
        expect(result.errors).not.toBeDefined();
        expect(infNode.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Image": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "tags": {
                "Tag": {
                  "id": {
                    Symbol(LeafFieldSymbol): true,
                  },
                  "name": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
              },
              "url": {
                Symbol(LeafFieldSymbol): true,
              },
              "width": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Media": {
              "tags": {
                "Tag": {
                  "id": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
              },
            },
            "Node": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Tag": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Video": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "tags": {
                "Tag": {
                  "id": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
              },
            },
          }
        `);
      });

      test("elements", async () => {
        const doc = parse(`
        query {
          elements(like: "div") {
            __typename
            ... on Node {
              id
            }
            ... on Media {
              url
            }
            ... on Div {
              children {
                ... on Node {
                  id
                }
                ...mediaContainer
              }
            }
          }
        }
        fragment mediaContainer on Div {
          children {
            ... on Media {
              url
            }
          }
        }
      `);
        const result = await executeQuery(schema, doc);
        const validationErrors = validate(schema, doc);
        if (validationErrors.length > 0) {
          console.error(validationErrors);
        }
        expect(validationErrors.length).toBe(0);

        expect(result.errors).not.toBeDefined();
        expect(infElements.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Div": {
              "children": {
                "Div": {
                  "children": {
                    "Div": {},
                    "Image": {
                      "url": {
                        Symbol(LeafFieldSymbol): true,
                      },
                    },
                    "Media": {
                      "url": {
                        Symbol(LeafFieldSymbol): true,
                      },
                    },
                    "Node": {},
                    "Video": {
                      "url": {
                        Symbol(LeafFieldSymbol): true,
                      },
                    },
                  },
                },
                "Image": {
                  "id": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
                "Media": {},
                "Node": {
                  "id": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
                "Video": {
                  "id": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
              },
            },
            "Image": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "url": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Media": {
              "url": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Node": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Video": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "url": {
                Symbol(LeafFieldSymbol): true,
              },
            },
          }
        `);
      });

      test("alias 1", async () => {
        const doc = parse(`
        query {
          node(id: "tag:1") {
            ... {
              otherId: id
            }
            ... on Tag {
              tagId: id,
              tagName: name
            }
          }
        }
      `);
        const result = await executeQuery(schema, doc);
        const validationErrors = validate(schema, doc);
        if (validationErrors.length > 0) {
          console.error(validationErrors);
        }
        expect(validationErrors.length).toBe(0);
        expect(result.errors).not.toBeDefined();
        expect(infNode.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Image": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Media": {},
            "Node": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Tag": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "name": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Video": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
            },
          }
        `);
      });

      test("aliases and __typename should not be included in resolveInfo", async () => {
        const doc = parse(`
        query {
          node(id: "tag:1") {
            __typename
            ... {
              __typename
              otherId: id
            }
            ... on Tag {
              tagId: id,
              tagName: name
            }
            ... on DocumentElement {
              __typename
            }
            ... on Media {
              __typename
              mediaTags: tags {
                __typename
                mediaTagName: name
              }
            }
          }
        }
      `);
        const result = await executeQuery(schema, doc);
        const validationErrors = validate(schema, doc);
        if (validationErrors.length > 0) {
          console.error(validationErrors);
        }
        expect(validationErrors.length).toBe(0);
        expect(result.errors).not.toBeDefined();
        expect(infNode.fieldExpansion).toMatchInlineSnapshot(`
          {
            "Image": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "tags": {
                "Tag": {
                  "name": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
              },
            },
            "Media": {
              "tags": {
                "Tag": {
                  "name": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
              },
            },
            "Node": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Tag": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "name": {
                Symbol(LeafFieldSymbol): true,
              },
            },
            "Video": {
              "id": {
                Symbol(LeafFieldSymbol): true,
              },
              "tags": {
                "Tag": {
                  "name": {
                    Symbol(LeafFieldSymbol): true,
                  },
                },
              },
            },
          }
        `);
      });
    });
  });
});
