/**
 * Based on https://github.com/graphql/graphql-js/blob/master/src/execution/__tests__/abstract-test.js
 */

import {
  buildSchema,
  execute,
  GraphQLBoolean,
  GraphQLID,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLResolveInfo,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
  parse,
  responsePathAsArray
} from "graphql";
import { compileQuery, isCompiledQuery } from "../index";
import {
  fieldExpansionEnricher,
  type ResolveInfoEnricherInput
} from "../resolve-info";

describe.each(["interface", "union"])("owning field info for a %s", (kind) => {
  const custom = ({
    parentType,
    fieldName,
    returnType
  }: ResolveInfoEnricherInput) => ({
    coordinate: `${parentType.name}.${fieldName}: ${returnType}`
  });

  test.each([
    ["plain", undefined],
    ["field expansion", fieldExpansionEnricher],
    ["custom enrichment", custom]
  ] as const)("matches GraphQL.js with %s info", async (_mode, enricher) => {
    const schema = buildSchema(`
      ${
        kind === "interface"
          ? "interface Animal { name: String }"
          : "union Animal = Cat | Dog"
      }
      type Cat ${
        kind === "interface" ? "implements Animal" : ""
      } { name: String, child: Animal }
      type Dog ${
        kind === "interface" ? "implements Animal" : ""
      } { name: String }
      type Box { pet: Animal!, pets: [Animal!]!, cat: Cat! }
      type Query { pet: Animal!, first: Box!, second: Box! }
    `);
    const animal = schema.getType("Animal") as
      | GraphQLInterfaceType
      | GraphQLUnionType;
    const document = parse(`
      query ($show: Boolean!) {
        alias: pet { __typename ... on Cat { name @include(if: $show) } }
        first { ...BoxFields }
        second { ...BoxFields }
      }
      fragment BoxFields on Box {
        inside: pet { __typename ... on Cat { childAlias: child { __typename } } }
        pack: pets { __typename }
        concrete: cat { name }
      }
    `);
    const parent = { name: "parent", child: { name: "child" } };
    const box = {
      pet: parent,
      pets: [{ name: "one" }, Promise.resolve({ name: "two" })],
      cat: parent
    };
    const rootValue = { pet: parent, first: box, second: box };
    const variableValues = { show: true };
    const contextValue = {};
    let jit = false;
    const calls: Record<string, unknown>[] = [];
    const fields = new Map<string, GraphQLResolveInfo>();
    function observe(hook: string, ctx: unknown, info?: GraphQLResolveInfo) {
      if (!info) {
        calls.push({ hook });
        return;
      }
      const path = responsePathAsArray(info.path);
      const key = JSON.stringify(path);
      // GraphQL.js 17 exposes the coerced map inside VariableValues.
      const values = info.variableValues;
      calls.push({
        hook,
        context: ctx === contextValue,
        path,
        fieldName: info.fieldName,
        returnType: info.returnType,
        parentType: info.parentType,
        fieldNodes: info.fieldNodes,
        variableValues: values.coerced ?? values
      });
      if (hook === "field") fields.set(key, info);
      if (jit && enricher) {
        const fieldInfo = fields.get(key);
        if (enricher === custom) {
          const coordinate = Reflect.get(info, "coordinate");
          expect(coordinate).toBe(
            `${info.parentType.name}.${info.fieldName}: ${info.returnType}`
          );
          if (fieldInfo)
            expect(coordinate).toBe(Reflect.get(fieldInfo, "coordinate"));
        } else {
          const expansion = Reflect.get(info, "fieldExpansion");
          expect(Object.keys(expansion)).toContain("Cat");
          if (fieldInfo)
            expect(expansion).toEqual(Reflect.get(fieldInfo, "fieldExpansion"));
        }
      }
    }
    const query = schema.getType("Query") as GraphQLObjectType;
    query.getFields().pet.resolve = (root, _, ctx, info) => {
      observe("field", ctx, info);
      return root.pet;
    };
    animal.resolveType = (value, ctx, info, abstractType) => {
      observe(`resolveType(${value.name}, ${abstractType?.name})`, ctx, info);
      return info.fieldName === "Animal" ? "Dog" : "Cat";
    };
    (schema.getType("Cat") as GraphQLObjectType).isTypeOf = (
      value,
      ctx,
      info
    ) => {
      observe(`isTypeOf(${value.name})`, ctx, info);
      return true;
    };

    const expected = await execute({
      schema,
      document,
      rootValue,
      contextValue,
      variableValues
    });
    expect(expected.errors).toBeUndefined();
    const expectedCalls = calls.splice(0);
    jit = true;
    fields.clear();
    const compiled = compileQuery(schema, document, undefined, {
      resolverInfoEnricher: enricher,
      debug: { enabled: true }
    });
    if (!isCompiledQuery(compiled)) throw compiled;
    const source = Reflect.get(
      compiled,
      "__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_compilation"
    ) as string;
    expect(source.match(/function p\d+\(/g)).toHaveLength(4);
    expect(
      await compiled.query(rootValue, contextValue, variableValues)
    ).toEqual(expected);
    expect(calls).toHaveLength(expectedCalls.length);
    expect(calls).toEqual(expect.arrayContaining(expectedCalls));
  });
});

describe.each(["interface", "union"])("isTypeOf on an abstract %s", (kind) => {
  function schemaForItem() {
    const schema = buildSchema(`
      ${
        kind === "interface"
          ? "interface Item { name: String }"
          : "union Item = Concrete"
      }
      type Concrete ${kind === "interface" ? "implements Item" : ""} {
        name: String
        child: Item
      }
      type Query { nullable: Item, required: Item!, list: [Item!] }
    `);
    (
      schema.getType("Item") as GraphQLInterfaceType | GraphQLUnionType
    ).resolveType = () => "Concrete";
    (schema.getType("Concrete") as GraphQLObjectType).isTypeOf = (value) =>
      value.name === "accepted";
    return schema;
  }

  test.each([
    ["inline", "__typename"],
    ["procedure", "__typename ... on Concrete { child { __typename } }"]
  ])("bubbles failures through the %s path", async (_path, selection) => {
    const schema = schemaForItem();
    const rootValue = {
      nullable: { name: "rejected" },
      required: { name: "rejected" },
      list: [{ name: "accepted" }, { name: "rejected" }]
    };
    for (const field of ["nullable", "required", "list"]) {
      const document = parse(`{ alias: ${field} { ${selection} } }`);
      const compiled = compileQuery(schema, document, undefined, {
        debug: { enabled: true }
      });
      if (!isCompiledQuery(compiled)) throw compiled;
      const source = Reflect.get(
        compiled,
        "__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_compilation"
      );
      expect(/function p\d+\(/.test(source)).toBe(_path === "procedure");
      const expected = await execute({ schema, document, rootValue });
      const result = await compiled.query(rootValue, undefined, {});
      expect(JSON.parse(JSON.stringify(result))).toEqual(
        JSON.parse(JSON.stringify(expected))
      );
    }
  });
});

test.each([false, true])(
  "shares procedures across repeated fragment nodes (isTypeOf: %s)",
  (hasHook) => {
    const schema = buildSchema(`
    interface Container { item: Item }
    type Optional implements Container { item: Item }
    type Required implements Container { item: Item! }
    union Item = Concrete
    type Concrete { child: Item }
    type Query { first: Optional, second: Optional, third: Required }
  `);
    (schema.getType("Item") as GraphQLUnionType).resolveType = () => "Concrete";
    if (hasHook)
      (schema.getType("Concrete") as GraphQLObjectType).isTypeOf = () => true;
    const compiled = compileQuery(
      schema,
      parse(`
    { first { ...Shared } second { ...Shared } third { ...Shared } }
    fragment Shared on Container { item { __typename ... on Concrete { child { __typename } } } }
  `),
      undefined,
      { debug: { enabled: true } }
    );
    if (!isCompiledQuery(compiled)) throw compiled;
    const source = Reflect.get(
      compiled,
      "__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_compilation"
    ) as string;
    // One nested procedure, plus one or two for the shared item selection.
    expect(source.match(/function p\d+\(/g)).toHaveLength(hasHook ? 3 : 2);
    const container = { item: { child: {} } };
    const item = { __typename: "Concrete", child: { __typename: "Concrete" } };
    expect(
      compiled.query(
        { first: container, second: container, third: container },
        undefined,
        {}
      )
    ).toEqual({
      data: { first: { item }, second: { item }, third: { item } }
    });
  }
);

function graphql(schema: GraphQLSchema, query: string) {
  const document = parse(query);
  const prepared = compileQuery(schema, document, "");
  if (!isCompiledQuery(prepared)) {
    return prepared;
  }
  return prepared.query(undefined, undefined, undefined);
}

class Dog {
  constructor(
    public name: string,
    public woofs: boolean,
    public other?: any
  ) {}
}

class Cat {
  constructor(
    public name: string,
    public meows: boolean
  ) {}
}

class Human {
  constructor(
    public name: string,
    public pets?: any
  ) {}
}

describe("Execute: Handles execution of abstract types", () => {
  test("isTypeOf used to resolve runtime type for Interface", () => {
    const PetType = new GraphQLInterfaceType({
      name: "Pet",
      fields: {
        name: { type: GraphQLString }
      }
    });

    const DogType = new GraphQLObjectType({
      name: "Dog",
      interfaces: [PetType],
      isTypeOf: (obj) => obj instanceof Dog,
      fields: {
        name: { type: GraphQLString },
        woofs: { type: GraphQLBoolean }
      }
    });

    const CatType = new GraphQLObjectType({
      name: "Cat",
      interfaces: [PetType],
      isTypeOf: (obj) => obj instanceof Cat,
      fields: {
        name: { type: GraphQLString },
        meows: { type: GraphQLBoolean }
      }
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          pets: {
            type: new GraphQLList(PetType),
            resolve() {
              return [new Dog("Odie", true), new Cat("Garfield", false)];
            }
          }
        }
      }),
      types: [CatType, DogType]
    });

    const query = `{
      pets {
        name
        ... on Dog {
          woofs
        }
        ... on Cat {
          meows
        }
      }
    }`;

    const result = graphql(schema, query);

    expect(result).toEqual({
      data: {
        pets: [
          {
            name: "Odie",
            woofs: true
          },
          {
            name: "Garfield",
            meows: false
          }
        ]
      }
    });
  });

  test("isTypeOf used to resolve runtime type for Union", () => {
    const DogType = new GraphQLObjectType({
      name: "Dog",
      isTypeOf: (obj) => obj instanceof Dog,
      fields: {
        name: { type: GraphQLString },
        woofs: { type: GraphQLBoolean }
      }
    });

    const CatType = new GraphQLObjectType({
      name: "Cat",
      isTypeOf: (obj) => obj instanceof Cat,
      fields: {
        name: { type: GraphQLString },
        meows: { type: GraphQLBoolean }
      }
    });

    const PetType = new GraphQLUnionType({
      name: "Pet",
      types: [DogType, CatType]
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          pets: {
            type: new GraphQLList(PetType),
            resolve() {
              return [new Dog("Odie", true), new Cat("Garfield", false)];
            }
          }
        }
      })
    });

    const query = `{
      pets {
        ... on Dog {
          name
          woofs
        }
        ... on Cat {
          name
          meows
        }
      }
    }`;

    const result = graphql(schema, query);

    expect(result).toEqual({
      data: {
        pets: [
          {
            name: "Odie",
            woofs: true
          },
          {
            name: "Garfield",
            meows: false
          }
        ]
      }
    });
  });

  test("resolveType on Interface yields useful error", () => {
    const PetType: GraphQLInterfaceType = new GraphQLInterfaceType({
      name: "Pet",
      resolveType(obj) {
        return obj instanceof Dog
          ? DogType.toString()
          : obj instanceof Cat
            ? CatType.toString()
            : obj instanceof Human
              ? HumanType.toString()
              : undefined;
      },
      fields: {
        name: { type: GraphQLString }
      }
    });

    const HumanType = new GraphQLObjectType({
      name: "Human",
      fields: {
        name: { type: GraphQLString }
      }
    });

    const DogType = new GraphQLObjectType({
      name: "Dog",
      interfaces: [PetType],
      fields: {
        name: { type: GraphQLString },
        woofs: { type: GraphQLBoolean }
      }
    });

    const CatType = new GraphQLObjectType({
      name: "Cat",
      interfaces: [PetType],
      fields: {
        name: { type: GraphQLString },
        meows: { type: GraphQLBoolean }
      }
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          pets: {
            type: new GraphQLList(PetType),
            resolve() {
              return [
                new Dog("Odie", true),
                new Cat("Garfield", false),
                new Human("Jon")
              ];
            }
          }
        }
      }),
      types: [CatType, DogType]
    });

    const query = `{
      pets {
        name
        ... on Dog {
          woofs
        }
        ... on Cat {
          meows
        }
      }
    }`;

    const result = graphql(schema, query);

    expect(result).toMatchObject({
      data: {
        pets: [
          {
            name: "Odie",
            woofs: true
          },
          {
            name: "Garfield",
            meows: false
          },
          null
        ]
      },
      errors: [
        {
          message:
            'Runtime Object type "Human" is not a possible type for "Pet".',
          locations: [{ line: 2, column: 7 }],
          path: ["pets", 2]
        }
      ]
    });
  });

  test("resolveType on Union yields useful error", () => {
    const HumanType = new GraphQLObjectType({
      name: "Human",
      fields: {
        name: { type: GraphQLString }
      }
    });

    const DogType = new GraphQLObjectType({
      name: "Dog",
      fields: {
        name: { type: GraphQLString },
        woofs: { type: GraphQLBoolean }
      }
    });

    const CatType = new GraphQLObjectType({
      name: "Cat",
      fields: {
        name: { type: GraphQLString },
        meows: { type: GraphQLBoolean }
      }
    });

    const PetType = new GraphQLUnionType({
      name: "Pet",
      resolveType(obj) {
        return obj instanceof Dog
          ? DogType.toString()
          : obj instanceof Cat
            ? CatType.toString()
            : obj instanceof Human
              ? HumanType.toString()
              : undefined;
      },
      types: [DogType, CatType]
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          pets: {
            type: new GraphQLList(PetType),
            resolve() {
              return [
                new Dog("Odie", true),
                new Cat("Garfield", false),
                new Human("Jon")
              ];
            }
          }
        }
      })
    });

    const query = `{
      pets {
        ... on Dog {
          name
          woofs
        }
        ... on Cat {
          name
          meows
        }
      }
    }`;

    const result = graphql(schema, query);

    expect(result).toMatchObject({
      data: {
        pets: [
          {
            name: "Odie",
            woofs: true
          },
          {
            name: "Garfield",
            meows: false
          },
          null
        ]
      },
      errors: [
        {
          message:
            'Runtime Object type "Human" is not a possible type for "Pet".',
          locations: [{ line: 2, column: 7 }],
          path: ["pets", 2]
        }
      ]
    });
  });

  test("returning invalid value from resolveType yields useful error", () => {
    const fooInterface = new GraphQLInterfaceType({
      name: "FooInterface",
      fields: { bar: { type: GraphQLString } },
      resolveType: () => []
    } as any);

    const fooObject = new GraphQLObjectType({
      name: "FooObject",
      fields: { bar: { type: GraphQLString } },
      interfaces: [fooInterface]
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          foo: {
            type: fooInterface,
            resolve: () => "dummy"
          }
        }
      }),
      types: [fooObject]
    });

    const result = graphql(schema, "{ foo { bar } }");

    expect(result).toMatchObject({
      data: { foo: null },
      errors: [
        {
          message:
            "Abstract type FooInterface must resolve to an Object type at " +
            "runtime for field Query.foo. " +
            'Either the FooInterface type should provide a "resolveType" ' +
            'function or each possible types should provide an "isTypeOf" function.',
          locations: [{ line: 1, column: 3 }],
          path: ["foo"]
        }
      ]
    });
  });

  test("resolveType allows resolving with type name", () => {
    const PetType = new GraphQLInterfaceType({
      name: "Pet",
      resolveType(obj) {
        return obj instanceof Dog
          ? "Dog"
          : obj instanceof Cat
            ? "Cat"
            : undefined;
      },
      fields: {
        name: { type: GraphQLString }
      }
    });

    const DogType = new GraphQLObjectType({
      name: "Dog",
      interfaces: [PetType],
      fields: {
        name: { type: GraphQLString },
        woofs: { type: GraphQLBoolean }
      }
    });

    const CatType = new GraphQLObjectType({
      name: "Cat",
      interfaces: [PetType],
      fields: {
        name: { type: GraphQLString },
        meows: { type: GraphQLBoolean }
      }
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          pets: {
            type: new GraphQLList(PetType),
            resolve() {
              return [new Dog("Odie", true), new Cat("Garfield", false)];
            }
          }
        }
      }),
      types: [CatType, DogType]
    });

    const query = `{
      pets {
        name
        ... on Dog {
          woofs
        }
        ... on Cat {
          meows
        }
      }
    }`;

    const result = graphql(schema, query);

    expect(result).toEqual({
      data: {
        pets: [
          {
            name: "Odie",
            woofs: true
          },
          {
            name: "Garfield",
            meows: false
          }
        ]
      }
    });
  });

  test("complex schema with abstract types", async () => {
    let nestedInfo: GraphQLResolveInfo | undefined;
    const CatType = new GraphQLObjectType({
      name: "Cat",
      fields: {
        name: { type: GraphQLString },
        meows: {
          type: GraphQLBoolean,
          resolve: (obj, _, _1, info) => {
            nestedInfo = info;
            return Promise.resolve(obj.meows);
          }
        }
      }
    });

    const DogType: GraphQLObjectType = new GraphQLObjectType({
      name: "Dog",
      fields: {
        name: { type: GraphQLString },
        woofs: { type: GraphQLBoolean },
        other: {
          type: new GraphQLObjectType({
            name: "Other",
            fields: {
              nested: {
                type: new GraphQLObjectType({
                  name: "Nested",
                  fields: {
                    friend: {
                      type: new GraphQLUnionType({
                        name: "DogFriend",
                        resolveType(obj) {
                          return obj instanceof Dog
                            ? DogType.toString()
                            : obj instanceof Cat
                              ? CatType.toString()
                              : obj instanceof Human
                                ? HumanType.toString()
                                : undefined;
                        },
                        types: [CatType]
                      })
                    }
                  }
                })
              }
            }
          })
        }
      }
    });

    const PetType = new GraphQLUnionType({
      name: "Pet",
      resolveType(obj) {
        return obj instanceof Dog
          ? DogType.toString()
          : obj instanceof Cat
            ? CatType.toString()
            : obj instanceof Human
              ? HumanType.toString()
              : undefined;
      },
      types: [DogType, CatType]
    });

    const HumanType: GraphQLObjectType = new GraphQLObjectType({
      name: "Human",
      fields: {
        name: { type: GraphQLString },
        pets: {
          type: new GraphQLList(PetType)
        }
      }
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          owner: {
            type: HumanType,
            resolve: () =>
              Promise.resolve(
                new Human("Jon", [
                  new Dog("Odie", true, {
                    nested: {
                      friend: new Cat("Garfield", false)
                    }
                  }),
                  new Cat("Garfield", false),
                  new Human("Jon")
                ])
              )
          }
        }
      })
    });

    const query = `{
      owner {
        pets {
          ... on Dog {
            name
            woofs
            other {
              nested {
                friend {
                  ... on Cat {
                    name
                    meows
                  }
                }
              }
            }
          }
        }
      }
    }`;

    const result = await graphql(schema, query);

    expect(result).toMatchObject({
      data: {
        owner: {
          pets: [
            {
              name: "Odie",
              woofs: true,
              other: {
                nested: {
                  friend: { name: "Garfield", meows: false }
                }
              }
            },
            {},
            null
          ]
        }
      },
      errors: [
        {
          message:
            'Runtime Object type "Human" is not a possible type for "Pet".',
          locations: [{ line: 3, column: 9 }],
          path: ["owner", "pets", 2]
        }
      ]
    });
    expect(nestedInfo).toBeDefined();
    if (nestedInfo) {
      expect(nestedInfo.path).toEqual({
        key: "meows",
        prev: {
          key: "friend",
          prev: {
            key: "nested",
            prev: {
              key: "other",
              prev: {
                key: 0,
                prev: {
                  key: "pets",
                  prev: {
                    key: "owner",
                    prev: undefined
                  }
                }
              }
            }
          }
        }
      });
    }
  });
});

describe("Abstract type dispatch", () => {
  test("each trivial union member returns its own __typename", async () => {
    const typeNames = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"];
    const memberTypes = typeNames.map(
      (name) =>
        new GraphQLObjectType({
          name,
          fields: { id: { type: GraphQLID } }
        })
    );

    const SearchResult = new GraphQLUnionType({
      name: "SearchResult",
      types: memberTypes,
      resolveType: (obj) => obj.__type
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          search: {
            type: new GraphQLList(SearchResult),
            resolve: () =>
              typeNames.map((name) => ({ __type: name, id: `id-${name}` }))
          }
        }
      })
    });

    const document = parse(`{ search { __typename } }`);
    const compiled = compileQuery(schema, document, "");
    if (!isCompiledQuery(compiled)) throw new Error("compile failed");

    const result = await compiled.query(undefined, undefined, undefined);
    expect(result.errors).toBeUndefined();
    expect(result.data!.search).toEqual(
      typeNames.map((name) => ({ __typename: name }))
    );
  });

  test("non-trivial union member with async resolver returning typed object with __typename", async () => {
    const Product = new GraphQLObjectType({
      name: "Product",
      fields: {
        __typename: { type: GraphQLString },
        name: { type: GraphQLString }
      }
    });

    const TrivialA = new GraphQLObjectType({
      name: "TrivialA",
      fields: { id: { type: GraphQLID } }
    });

    const NonTrivial = new GraphQLObjectType({
      name: "NonTrivial",
      fields: {
        id: { type: GraphQLID },
        product: {
          type: Product,
          resolve: (obj) => Promise.resolve({ name: obj.productName })
        }
      }
    });

    const Feed = new GraphQLUnionType({
      name: "Feed",
      types: [TrivialA, NonTrivial],
      resolveType: (obj) => obj.__type
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          feed: {
            type: new GraphQLList(Feed),
            resolve: () => [
              { __type: "TrivialA", id: "1" },
              { __type: "NonTrivial", id: "2", productName: "Widget" }
            ]
          }
        }
      })
    });

    const document = parse(`{
      feed {
        __typename
        ... on NonTrivial {
          id
          product { __typename name }
        }
      }
    }`);
    const compiled = compileQuery(schema, document, "");
    if (!isCompiledQuery(compiled)) throw new Error("compile failed");

    const result = await compiled.query(undefined, undefined, undefined);
    expect(result.errors).toBeUndefined();
    expect(result.data!.feed).toEqual([
      { __typename: "TrivialA" },
      {
        __typename: "NonTrivial",
        id: "2",
        product: { __typename: "Product", name: "Widget" }
      }
    ]);
  });

  // A union where some members are trivial (__typename only, grouped into a
  // shared case) and some are non-trivial (have resolver-backed fields, get
  // individual cases). Both paths must execute correctly in the same query.
  test("mixed trivial and non-trivial union members both work correctly", async () => {
    const TrivialA = new GraphQLObjectType({
      name: "TrivialA",
      fields: { id: { type: GraphQLID } }
    });
    const TrivialB = new GraphQLObjectType({
      name: "TrivialB",
      fields: { id: { type: GraphQLID } }
    });
    const Rich = new GraphQLObjectType({
      name: "Rich",
      fields: {
        id: { type: GraphQLID },
        label: {
          type: new GraphQLNonNull(GraphQLString),
          resolve: (obj) => obj.label
        }
      }
    });

    const Item = new GraphQLUnionType({
      name: "Item",
      types: [TrivialA, TrivialB, Rich],
      resolveType: (obj) => obj.__type
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          items: {
            type: new GraphQLList(Item),
            resolve: () => [
              { __type: "TrivialA", id: "1" },
              { __type: "Rich", id: "2", label: "hello" },
              { __type: "TrivialB", id: "3" }
            ]
          }
        }
      })
    });

    const document = parse(`{
      items {
        __typename
        ... on Rich { label }
      }
    }`);
    const compiled = compileQuery(schema, document, "");
    if (!isCompiledQuery(compiled)) throw new Error("compile failed");

    const result = await compiled.query(undefined, undefined, undefined);
    expect(result.errors).toBeUndefined();
    expect(result.data!.items).toEqual([
      { __typename: "TrivialA" },
      { __typename: "Rich", label: "hello" },
      { __typename: "TrivialB" }
    ]);
  });
});
