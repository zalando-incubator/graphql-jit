import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buildSchema, parse } from "graphql";
import { compileQuery, isCompiledQuery, preloadWasm } from "../index.js";
import type { loadWasm } from "../ir/wasm-backend.js";

test("compile and preload explain how to deploy a missing module", () => {
  const missing = join(__dirname, "missing-compiler.wasm");
  const previous = jest.replaceProperty(process, "env", {
    ...process.env,
    GRAPHQL_JIT_WASM: missing
  });
  try {
    const schema = buildSchema("type Query { value: Int }");
    const message = `Could not load the WASM compiler at ${missing}`;
    expect(() => compileQuery(schema, parse("{ value }"))).toThrow(message);
    expect(preloadWasm).toThrow(message);
    expect(preloadWasm).toThrow(
      /Keep compiler\.wasm.*mark graphql-jit external/
    );
  } finally {
    previous.restore();
  }
});

test.each(["compile_query", "compile_coercer"] as const)(
  "compilation recovers after %s traps",
  (entry) => {
    const WebAssembly = Reflect.get(globalThis, "WebAssembly") as {
      Module: new (bytes: Uint8Array) => object;
      Instance: new (...args: unknown[]) => { exports: unknown };
    };
    const Instance = WebAssembly.Instance;
    // (module (func (export "trap") unreachable))
    const trapModule = new WebAssembly.Module(
      Buffer.from(
        "0061736d01000000" + // Header
          "010401600000" + // Type: () -> ()
          "03020100" + // One function of type 0
          "07080104747261700000" + // Export function 0 as "trap"
          "0a05010300000b", // Body: no locals, unreachable, end
        "hex"
      )
    );
    const { trap } = new Instance(trapModule).exports as { trap: () => never };
    const construct = jest
      .spyOn(WebAssembly, "Instance")
      .mockImplementation((...args) => new Instance(...args));
    construct.mockImplementationOnce((...args) => {
      const exports = new Instance(...args).exports as ReturnType<
        typeof loadWasm
      >;
      let trapped = false;
      return {
        exports: {
          ...exports,
          [entry]() {
            trapped = true;
            trap();
          },
          input_ptr(size: number) {
            if (trapped) trap();
            return exports.input_ptr(size);
          }
        }
      };
    });
    const wasm =
      process.env.GRAPHQL_JIT_WASM ||
      join(__dirname, "../../dist/compiler.wasm");
    // Use a fresh cache key for each case while loading the same built module.
    const env = jest.replaceProperty(process, "env", {
      ...process.env,
      GRAPHQL_JIT_WASM: `${dirname(wasm)}/${
        entry === "compile_query" ? "./" : "././"
      }${basename(wasm)}`
    });
    try {
      const schema = buildSchema("type Query { value: Int }");
      const document = parse("{ value }");
      expect(compileQuery(schema, document)).toMatchObject({
        errors: [
          { message: expect.stringMatching(/^WASM compiler trapped: .+/) }
        ]
      });
      const recovered = compileQuery(schema, document);
      if (!isCompiledQuery(recovered)) throw recovered;
      expect(recovered.query({ value: 42 }, undefined, {})).toEqual({
        data: { value: 42 }
      });
      expect(construct).toHaveBeenCalledTimes(2);
    } finally {
      construct.mockRestore();
      env.restore();
    }
  }
);

// (module (func (export "trap") unreachable))
const trapModuleBytes = Buffer.from(
  "0061736d01000000010401600000030201000708010474726170000" + "00a05010300000b",
  "hex"
);

function builtWasm() {
  return (
    process.env.GRAPHQL_JIT_WASM || join(__dirname, "../../dist/compiler.wasm")
  );
}

function withWasmPath<T>(path: string, run: () => T): T {
  const env = jest.replaceProperty(process, "env", {
    ...process.env,
    GRAPHQL_JIT_WASM: path
  });
  try {
    return run();
  } finally {
    env.restore();
  }
}

describe("broken compiler.wasm", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "graphql-jit-wasm-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test.each([
    [
      "is not WebAssembly",
      Buffer.from("not wasm"),
      /Could not load the WASM compiler at .*: .+\. Keep compiler\.wasm/
    ],
    [
      "lacks the compiler exports",
      trapModuleBytes,
      /Could not load the WASM compiler at .*: The WASM module does not provide the compiler exports\./
    ]
  ])("reports a module that %s", (name, bytes, message) => {
    const path = join(dir, `${name.replace(/\W+/g, "-")}.wasm`);
    writeFileSync(path, bytes);
    withWasmPath(path, () => {
      const schema = buildSchema("type Query { value: Int }");
      expect(() => compileQuery(schema, parse("{ value }"))).toThrow(message);
      expect(preloadWasm).toThrow(message);
    });
  });
});

test("reports a runtime without WebAssembly", () => {
  const wasm = builtWasm();
  const global = jest.replaceProperty(
    globalThis as { WebAssembly?: unknown },
    "WebAssembly",
    undefined
  );
  try {
    withWasmPath(`${dirname(wasm)}/./././${basename(wasm)}`, () => {
      expect(preloadWasm).toThrow(
        /Could not load the WASM compiler at .*: This runtime does not provide WebAssembly/
      );
    });
  } finally {
    global.restore();
  }
});

test("codegen errors keep the loaded module", () => {
  const WebAssembly = Reflect.get(globalThis, "WebAssembly") as {
    Instance: new (...args: unknown[]) => { exports: unknown };
  };
  const Instance = WebAssembly.Instance;
  const construct = jest
    .spyOn(WebAssembly, "Instance")
    .mockImplementation((...args) => new Instance(...args));
  construct.mockImplementationOnce((...args) => {
    const exports = new Instance(...args).exports as ReturnType<
      typeof loadWasm
    >;
    let failed = false;
    let error = { ptr: 0, len: 0 };
    return {
      exports: {
        ...exports,
        compile_query(debug: number) {
          if (failed) return exports.compile_query(debug);
          failed = true;
          const message = Buffer.from("unknown plan version");
          const ptr = exports.input_ptr(message.length);
          new Uint8Array(exports.memory.buffer, ptr, message.length).set(
            message
          );
          error = { ptr, len: message.length };
          return 0;
        },
        error_ptr: () => error.ptr,
        error_len: () => error.len
      }
    };
  });
  const wasm = builtWasm();
  try {
    withWasmPath(`${dirname(wasm)}/././././${basename(wasm)}`, () => {
      const schema = buildSchema("type Query { value: Int }");
      const document = parse("{ value }");
      expect(compileQuery(schema, document)).toMatchObject({
        errors: [{ message: "WASM codegen: unknown plan version" }]
      });
      const compiled = compileQuery(schema, document);
      if (!isCompiledQuery(compiled)) throw compiled;
      expect(compiled.query({ value: 7 }, undefined, {})).toEqual({
        data: { value: 7 }
      });
      expect(construct).toHaveBeenCalledTimes(1);
    });
  } finally {
    construct.mockRestore();
  }
});
