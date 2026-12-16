import { readFileSync } from "node:fs";
import { join } from "node:path";
import { wasmBytes, wasmHint, wasmKey } from "../ir/wasm-bytes.inline.js";

test("the inlined bytes are the built compiler.wasm", () => {
  const built = readFileSync(join(__dirname, "../../dist/compiler.wasm"));
  expect(Buffer.compare(wasmBytes(), built)).toBe(0);
  expect(wasmKey()).toBe("inline");
  expect(wasmHint).toBe("");
});

test("compilation works when #wasm-bytes resolves to the inlined bytes", () => {
  jest.isolateModules(() => {
    jest.doMock("#wasm-bytes", () =>
      jest.requireActual("../ir/wasm-bytes.inline")
    );
    /* eslint-disable @typescript-eslint/no-require-imports */
    // isolateModules reloads graphql too, so build the schema from its copy.
    const { buildSchema, parse } = require("graphql");
    const { compileQuery, isCompiledQuery } = require("../index.js");
    /* eslint-enable @typescript-eslint/no-require-imports */
    const compiled = compileQuery(
      buildSchema("type Query { value: Int }"),
      parse("{ value }")
    );
    expect(isCompiledQuery(compiled)).toBe(true);
    expect(compiled.query({ value: 3 }, undefined, {})).toEqual({
      data: { value: 3 }
    });
  });
});
