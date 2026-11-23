import { buildSchema, execute, isObjectType, parse } from "graphql";
import { compileQuery, isCompiledQuery } from "../index";

describe("nested abstract types", () => {
  test("compiles deeply nested interfaces in linear size", () => {
    const k = 5;
    const d = 20;
    const impls = Array.from(
      { length: k },
      (_, i) => `type Impl${i} implements Node { id: ID! child: Node }`
    );
    const schema = buildSchema(`
      interface Node { id: ID! child: Node }
      ${impls.join("\n")}
      type Query { root: Node }
    `);
    let inner = "id";
    for (let i = 0; i < d; i++) {
      inner = `child { ${inner} }`;
    }
    const document = parse(`query { root { ${inner} } }`);

    for (const customJSONSerializer of [false, true]) {
      const OrigFunction = globalThis.Function;
      let maxSourceChars = 0;
      let fnCount = 0;
      const record = (args: unknown[]) => {
        if (args.length > 0) {
          maxSourceChars = Math.max(
            maxSourceChars,
            String(args[args.length - 1]).length
          );
          fnCount++;
        }
      };
      globalThis.Function = new Proxy(OrigFunction, {
        construct(target, args, newTarget) {
          record(args);
          return Reflect.construct(target, args, newTarget);
        },
        apply(target, thisArg, args) {
          record(args);
          return Reflect.apply(target, thisArg, args);
        }
      });

      const start = Date.now();
      let compiled;
      try {
        compiled = compileQuery(schema, document, undefined, {
          customJSONSerializer
        });
      } finally {
        globalThis.Function = OrigFunction;
      }
      const elapsedMs = Date.now() - start;

      expect(isCompiledQuery(compiled)).toBe(true);
      expect(elapsedMs).toBeLessThan(100);
      expect(maxSourceChars).toBeLessThan(500000);
      expect(fnCount).toBeLessThan(200);
    }
  });

  test("reuses a named fragment with different @include conditions under an abstract type", async () => {
    const schema = buildSchema(`
      interface Node {
        id: ID!
        label: String
        child: Node
      }
      type Alpha implements Node {
        id: ID!
        label: String
        child: Node
        alphaOnly: String
      }
      type Beta implements Node {
        id: ID!
        label: String
        child: Node
        betaOnly: Int
      }
      type Query {
        root: Node
      }
    `);

    const document = parse(`
      query ($incA: Boolean!, $incB: Boolean!) {
        root {
          id
          ... on Alpha {
            child {
              ...NodeFields @include(if: $incA)
            }
          }
          ... on Beta {
            child {
              ...NodeFields @include(if: $incB)
            }
          }
          second: child {
            ...NodeFields @include(if: $incB)
          }
        }
      }
      fragment NodeFields on Node {
        __typename
        id
        label
        ... on Alpha { alphaOnly }
        ... on Beta { betaOnly }
        child { id label }
      }
    `);

    const compiled = compileQuery(schema, document);
    if (!isCompiledQuery(compiled)) {
      throw new Error("Expected compiled query");
    }

    const roots = [
      {
        root: {
          __typename: "Alpha",
          id: "a1",
          label: "root-a",
          alphaOnly: "ao1",
          child: {
            __typename: "Beta",
            id: "b1",
            label: "child-b",
            betaOnly: 7,
            child: { __typename: "Alpha", id: "a2", label: "leaf-a" }
          }
        }
      },
      {
        root: {
          __typename: "Beta",
          id: "b0",
          label: "root-b",
          betaOnly: 3,
          child: {
            __typename: "Alpha",
            id: "a1",
            label: "child-a",
            alphaOnly: "ao2",
            child: { __typename: "Beta", id: "b2", label: "leaf-b" }
          }
        }
      }
    ];

    for (const rootValue of roots) {
      for (const incA of [true, false]) {
        for (const incB of [true, false]) {
          const variableValues = { incA, incB };
          const jitResult = await compiled.query(rootValue, {}, variableValues);
          const refResult = await execute({
            schema,
            document,
            rootValue,
            variableValues
          });
          expect(jitResult).toEqual(refResult);
        }
      }
    }
  });

  test("reports error paths inside lists of interface items", async () => {
    const schema = buildSchema(`
      interface Node {
        id: ID!
        score: Int
        reqLabel: String!
        children: [Node]
      }
      type Alpha implements Node {
        id: ID!
        score: Int
        reqLabel: String!
        children: [Node]
      }
      type Beta implements Node {
        id: ID!
        score: Int
        reqLabel: String!
        children: [Node]
      }
      type Query {
        nodes: [Node]
      }
    `);

    for (const typeName of ["Alpha", "Beta"]) {
      const objType = schema.getType(typeName);
      if (isObjectType(objType)) {
        const fields = objType.getFields();
        fields.score.resolve = (src: any) => {
          if (src.throwScore) {
            throw new Error(`score-err-${src.id}`);
          }
          return src.score;
        };
      }
    }

    const document = parse(`
      query {
        nodes {
          id
          score
          reqLabel
          children {
            id
            score
            reqLabel
          }
        }
      }
    `);

    const compiled = compileQuery(schema, document);
    if (!isCompiledQuery(compiled)) {
      throw new Error("Expected compiled query");
    }

    const rootValue = {
      nodes: [
        {
          __typename: "Alpha",
          id: "n0",
          score: 10,
          reqLabel: "ok0",
          children: [
            {
              __typename: "Beta",
              id: "c0",
              score: "not-an-int",
              reqLabel: "ok"
            },
            { __typename: "Alpha", id: "c1", throwScore: true, reqLabel: "ok" }
          ]
        },
        {
          __typename: "Beta",
          id: "n1",
          score: 20,
          reqLabel: "ok1",
          children: [
            { __typename: "Alpha", id: "c2", score: 5, reqLabel: null }
          ]
        }
      ]
    };

    const jitResult = await compiled.query(rootValue, {}, {});
    const refResult = await execute({ schema, document, rootValue });

    expect(jitResult.data).toEqual(refResult.data);
    expect(
      jitResult.errors?.map((e) => ({
        message: e.message,
        path: e.path,
        locations: e.locations
      }))
    ).toEqual(
      refResult.errors?.map((e) => ({
        message: e.message,
        path: e.path,
        locations: e.locations
      }))
    );
  });

  test("keeps concrete types apart when one type name is a prefix of another", async () => {
    const schema = buildSchema(`
      interface Item { id: ID child: Item }
      type ItemA implements Item { id: ID child: Item }
      type ItemA1 implements Item { id: ID child: Item }
      type Query { a: Item b: Item }
    `);
    const document = parse(`
      {
        a { child { id __typename } }
        b { id child { __typename id child { __typename id } } }
      }
    `);
    const rootValue = {
      a: { __typename: "ItemA", child: { __typename: "ItemA", id: "1" } },
      b: {
        __typename: "ItemA1",
        id: "x",
        child: {
          __typename: "ItemA",
          id: "2",
          child: { __typename: "ItemA", id: "3" }
        }
      }
    };
    const compiled = compileQuery(schema, document);
    if (!isCompiledQuery(compiled)) {
      throw new Error("Expected compiled query");
    }
    expect(await compiled.query(rootValue, {}, {})).toEqual(
      await execute({ schema, document, rootValue })
    );
  });

  test("compiles aliased fragments reused at every level quickly", () => {
    const schema = buildSchema(`
      interface Node { id: ID child: Node }
      type A implements Node { id: ID child: Node }
      type B implements Node { id: ID child: Node }
      type Query { root: Node }
    `);
    const depth = 20;
    let fragments = `fragment F${depth} on Node { id }`;
    for (let i = 0; i < depth; i++) {
      fragments += `
        fragment F${i} on Node { id x: child { ...F${i + 1} } y: child { ...F${
          i + 1
        } } }`;
    }
    const document = parse(`{ root { ...F0 } } ${fragments}`);
    const start = Date.now();
    expect(isCompiledQuery(compileQuery(schema, document))).toBe(true);
    expect(Date.now() - start).toBeLessThan(200);
  });
});
