#!/usr/bin/env node -r @swc-node/register

import Benchmark from "benchmark";
import {
  DocumentNode,
  execute,
  getIntrospectionQuery,
  GraphQLSchema,
  parse
} from "graphql";
import { compileQuery, isCompiledQuery, isPromise } from "../execution";
import {
  queries as argumentLiteralQueries,
  schema as argumentLiteralSchema
} from "./schema-argument-literals";
import {
  query as fewResolversQuery,
  schema as fewResolversSchema
} from "./schema-few-resolvers";
import {
  query as manyResolverQuery,
  schema as manyResolverSchema
} from "./schema-many-resolvers";
import {
  query as nestedArrayQuery,
  schema as nestedArraySchema
} from "./schema-nested-array";
import {
  query as productCardQuery,
  schema as productCardSchema
} from "./schema-product-card";
import {
  query as sharedAbstractFramesQuery,
  schema as sharedAbstractFramesSchema
} from "./schema-shared-abstract-frames";

interface BenchmarkMaterial {
  query: DocumentNode;
  schema: GraphQLSchema;
  variables?: any;
}

const benchmarks: { [key: string]: BenchmarkMaterial } = {
  introspection: {
    schema: nestedArraySchema(),
    query: parse(getIntrospectionQuery({ descriptions: true }))
  },
  fewResolvers: {
    schema: fewResolversSchema(),
    query: fewResolversQuery,
    variables: { id: "2", width: 300, height: 500 }
  },
  manyResolvers: {
    schema: manyResolverSchema(),
    query: manyResolverQuery,
    variables: { id: "2", width: 300, height: 500 }
  },
  nestedArrays: {
    schema: nestedArraySchema(),
    query: nestedArrayQuery,
    variables: { id: "2", width: 300, height: 500 }
  },
  productCard: {
    schema: productCardSchema(),
    query: productCardQuery
  },
  sharedAbstractFrames: {
    schema: sharedAbstractFramesSchema(),
    query: sharedAbstractFramesQuery
  },
  ...Object.fromEntries(
    Object.entries(argumentLiteralQueries).map(([name, material]) => [
      name,
      { schema: argumentLiteralSchema(), ...material }
    ])
  )
};

async function runBenchmarks() {
  const skipJS = process.argv[2] === "skip-js";
  const skipJSON = process.argv[2] === "skip-json";
  // e.g. BENCHMARK_FILTER=argument yarn benchmark
  const filter = process.env.BENCHMARK_FILTER;
  const benchs = await Promise.all(
    Object.entries(benchmarks)
      .filter(([bench]) => !filter || new RegExp(filter).test(bench))
      .map(async ([bench, { query, schema, variables }]) => {
        const compiledQuery = compileQuery(schema, query, undefined, {
          debug: { enabled: true }
        });
        if (!isCompiledQuery(compiledQuery)) {
          console.error(`${bench} failed to compile`);
          return null;
        }

        console.log(
          `size of function for ${bench}: ${
            (compiledQuery as any)
              .__DO_NOT_USE_THIS_OR_YOU_WILL_BE_FIRED_compilation.length
          }`
        );
        const graphqlJsResult = await execute({
          schema,
          document: query,
          variableValues: variables || {}
        });
        const graphqlJitResult = await compiledQuery.query(
          undefined,
          undefined,
          variables || {}
        );
        if (
          JSON.stringify(graphqlJitResult) !== JSON.stringify(graphqlJsResult)
        ) {
          console.error(
            JSON.stringify(graphqlJitResult),
            "is different of",
            JSON.stringify(graphqlJsResult)
          );
          return null;
        }
        const suite = new Benchmark.Suite(bench);
        if (!skipJS) {
          suite.add("graphql-js", {
            minSamples: 150,
            defer: true,
            fn(deferred: any) {
              const result = execute({
                schema,
                document: query,
                variableValues: variables || {}
              });
              if (isPromise(result)) {
                return result.then((res) =>
                  deferred.resolve(skipJSON ? res : JSON.stringify(res))
                );
              }
              return deferred.resolve(
                skipJSON ? result : JSON.stringify(result)
              );
            }
          });
        }
        suite
          .add("graphql-jit", {
            minSamples: 150,
            defer: true,
            fn(deferred: any) {
              const result = compiledQuery.query(
                undefined,
                undefined,
                variables || {}
              );
              if (isPromise(result)) {
                return result.then((res) =>
                  deferred.resolve(
                    skipJSON ? res : compiledQuery.stringify(res)
                  )
                );
              }
              return deferred.resolve(
                skipJSON ? result : compiledQuery.stringify(result)
              );
            }
          })
          // add listeners
          .on("cycle", (event: any) => {
            console.log(String(event.target));
          })
          .on("start", () => {
            console.log("Starting", bench);
          });
        return suite;
      })
  );

  const benchsToRun = benchs.filter(isNotNull);
  let benchRunning = 1;
  benchsToRun.forEach((bench) =>
    bench.on("complete", () => {
      if (benchRunning < benchsToRun.length) {
        benchsToRun[benchRunning++].run();
      }
    })
  );
  if (benchsToRun.length > 0) {
    benchsToRun[0].run();
  } else {
    console.log("No benchmarks to run");
  }
}

runBenchmarks().catch(console.error);

function isNotNull<T>(a: T | null | undefined): a is T {
  return a != null;
}
