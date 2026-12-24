import fastJson from "fast-json-stringify";
import {
  GraphQLBoolean,
  GraphQLError,
  GraphQLID,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  parse,
  GraphQLInt,
  validate
} from "graphql";
import { compileQuery, isCompiledQuery } from "../index";
import { queryToJSONSchema } from "../json";
import { buildCompilationContext } from "../execution";
import { makeExecutableSchema } from "@graphql-tools/schema";
import { formatError } from "../compat";

describe("json schema creator", () => {
  const BlogAuthor = new GraphQLObjectType({
    name: "Author",
    fields: () => ({
      id: { type: new GraphQLNonNull(GraphQLID) },
      name: { type: GraphQLString },
      pic: {
        type: new GraphQLObjectType({
          name: "Pic",
          fields: {
            width: { type: GraphQLInt },
            height: { type: GraphQLInt },
            url: { type: GraphQLString }
          }
        })
      },
      recentArticle: {
        type: BlogArticle
      }
    })
  });

  const BlogArticle: GraphQLObjectType = new GraphQLObjectType({
    name: "Article",
    fields: {
      id: { type: new GraphQLNonNull(GraphQLID) },
      isPublished: { type: GraphQLBoolean },
      author: { type: new GraphQLNonNull(BlogAuthor) },
      title: { type: GraphQLString },
      body: { type: GraphQLString }
    }
  });

  const BlogQuery = new GraphQLObjectType({
    name: "Query",
    fields: {
      article: {
        type: BlogArticle,
        args: { id: { type: GraphQLID } },
        resolve: (_, { id }) => article(id)
      },
      feed: {
        type: new GraphQLList(BlogArticle),
        resolve: () => [
          article(1),
          article(2),
          article(3),
          article(4),
          article(5),
          article(6),
          article(7),
          article(8),
          article(9),
          article(10)
        ]
      }
    }
  });

  function article(id: number): any {
    return {
      id,
      isPublished: true,
      author: {
        id: 123,
        name: "John Smith"
      },
      title: "My Article " + id,
      body: "This is a post",
      hidden: "This data is not exposed in the schema"
    };
  }

  const blogSchema = new GraphQLSchema({
    query: BlogQuery
  });

  const document = parse(/* GraphQL */ `
    {
      feed {
        id
        title
      }
      article(id: "1") {
        ...articleFields
        author {
          id
          name
          pic(width: 640, height: 480) {
            url
            width
            height
          }
          recentArticle {
            ...articleFields
            keywords
          }
        }
      }
    }

    fragment articleFields on Article {
      id
      isPublished
      title
      body
      hidden
      notdefined
    }
  `);

  const context = buildCompilationContext(blogSchema, document, {
    customJSONSerializer: false,
    disableLeafSerialization: false,
    disablingCapturingStackErrors: false,
    customSerializers: {}
  });
  const jsonSchema = queryToJSONSchema(context);
  test("json schema creation", () => {
    expect(jsonSchema).toMatchSnapshot();
  });

  describe("fast json stringify", () => {
    test("valid json schema", () => {
      expect(typeof fastJson(jsonSchema) === "function").toBeTruthy();
    });
    test("valid response serialization", async () => {
      const prepared: any = compileQuery(blogSchema, document, "", {
        customJSONSerializer: true
      });
      const response = await prepared.query(undefined, undefined, {});
      expect(prepared.stringify).not.toBe(JSON.stringify);
      expect(prepared.stringify(response)).toEqual(JSON.stringify(response));
    });
    test("valid response serialization 2", async () => {
      const prepared: any = compileQuery(blogSchema, document, "", {
        customJSONSerializer: false
      });
      expect(prepared.stringify).toBe(JSON.stringify);
    });
    test("error response serialization", async () => {
      const stringify = fastJson(jsonSchema);
      const response = {
        errors: [formatError(new GraphQLError("test"))]
      };
      expect(stringify(response)).toEqual(JSON.stringify(response));
    });
  });
});

describe("JSON schema creation with abstract types", () => {
  let inf: any;
  const schema = makeExecutableSchema({
    typeDefs: `
        type Query {
          foo: Foo
          u: U
        }
        union U = Foo | Bar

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
        },
        u(_: any, _1: any, _2: any, info: any) {
          inf = info;
        }
      }
    }
  });
  const document = parse(/* GraphQL */ `
    {
      u
    }
  `);
  const context = buildCompilationContext(schema, document, {
    customJSONSerializer: false,
    disableLeafSerialization: false,
    disablingCapturingStackErrors: false,
    customSerializers: {}
  });

  const jsonSchema = queryToJSONSchema(context);
  test("json schema creation", () => {
    expect(jsonSchema).toMatchSnapshot();
  });
});

describe("serialization of abstract types with a selection per type", () => {
  const schema = makeExecutableSchema({
    typeDefs: `
        type Query {
          pets: [Pet!]!
        }
        interface Pet {
          name: String
          owner: Person
        }
        type Dog implements Pet {
          name: String
          owner: Person
          friends: [Pet!]
          tag: Int
        }
        type Cat implements Pet {
          name: String
          owner: Person
          friends: [Pet!]
          lives: Int
        }
        type Person {
          name: String
          age: Int
          pet: Pet
        }
      `,
    resolvers: { Query: { pets: () => pets } }
  });
  const pets = [
    {
      __typename: "Dog",
      name: "Rex",
      owner: { name: "Ann", age: 30, pet: { __typename: "Cat", name: "Kit" } },
      friends: [{ __typename: "Cat", name: "Tom", lives: 9 }],
      tag: 1
    },
    {
      __typename: "Cat",
      name: "Tom",
      owner: { name: "Bob", age: 40, pet: { __typename: "Dog", name: "Rex" } },
      friends: [{ __typename: "Dog", name: "Rex", tag: 2 }],
      lives: 7
    }
  ];

  function compile(source: string) {
    const document = parse(source);
    expect(validate(schema, document)).toEqual([]);
    const compiled = compileQuery(schema, document, "", {
      customJSONSerializer: true
    });
    if (!isCompiledQuery(compiled)) {
      throw new Error("Expected compiled query");
    }
    return compiled;
  }

  test.each([
    [
      "different subfields",
      "{ pets { ... on Dog { owner { name } } ... on Cat { owner { age } } } }"
    ],
    [
      "additional subfields for one type",
      "{ pets { owner { age } ... on Dog { owner { name } } } }"
    ],
    [
      "lists",
      `{ pets {
        ... on Dog { friends { name } }
        ... on Cat { friends { ... on Dog { tag } } }
      } }`
    ],
    [
      "nested abstract types",
      "{ pets { ... on Dog { x: owner { age } } ... on Cat { x: owner { pet { name } } } } }"
    ],
    [
      "same subfield alias with different selections",
      `{ pets {
        ... on Dog { owner { x: pet { name } } }
        ... on Cat { owner { x: pet { owner { name } ... on Dog { tag } } } }
      } }`
    ]
  ])("%s", (_, source) => {
    const compiled = compile(source);
    const response: any = compiled.query(undefined, undefined, {});
    expect(response.errors).toBeUndefined();
    expect(compiled.stringify(response)).toBe(JSON.stringify(response));
  });

  test("keeps the schemas of shared fragments shared", () => {
    const depth = 12;
    const fragments = (type: string, leaf: string) =>
      Array.from(
        { length: depth },
        (_, i) => `fragment ${type}${i} on Person {
          a: pet { owner { ...${type}${i + 1} } }
          b: pet { owner { ...${type}${i + 1} } }
        }`
      ).join("\n") + `fragment ${type}${depth} on Person { ${leaf} }`;
    const document = parse(`
      {
        pets {
          ... on Dog { owner { ...D0 } }
          ... on Cat { owner { ...C0 } }
        }
      }
      ${fragments("D", "name")}
      ${fragments("C", "age")}
    `);
    const context = buildCompilationContext(schema, document, {
      customJSONSerializer: true,
      disableLeafSerialization: false,
      disablingCapturingStackErrors: false,
      customSerializers: {}
    });

    const seen = new Set<object>();
    const visit = (node: any) => {
      if (seen.has(node)) return;
      seen.add(node);
      Object.values(node.properties ?? {}).forEach(visit);
      if (node.items) visit(node.items);
    };
    visit(queryToJSONSchema(context));
    // More than 2 ** depth when the merged schemas are not shared.
    expect(seen.size).toBeLessThan(200);
  });
});
