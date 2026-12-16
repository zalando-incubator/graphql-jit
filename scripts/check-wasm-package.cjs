const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");

const root = resolve(__dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "graphql-jit-package-"));
const env = { ...process.env };
delete env.GRAPHQL_JIT_WASM;

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${command} exited with ${result.signal ?? result.status}\n${
        result.stderr
      }`
    );
  return result.stdout;
}

function smoke(assert, graphql, jit, missing) {
  const schema = graphql.buildSchema("type Query { value(input: Int!): Int }");
  schema.getQueryType().getFields().value.resolve = (_root, args) => args.input;
  const document = graphql.parse(
    "query ($input: Int!) { value(input: $input) }"
  );
  function compile() {
    const result = jit.compileQuery(schema, document);
    assert.ok(jit.isCompiledQuery(result));
    assert.deepStrictEqual(result.query({}, {}, { input: 4 }), {
      data: { value: 4 }
    });
  }
  if (!missing) {
    jit.preloadWasm();
    compile();
    compile();
  } else {
    const message =
      /Could not load the WASM compiler at .*compiler\.wasm:.*ENOENT.*Keep compiler\.wasm.*mark graphql-jit external/;
    assert.throws(compile, message);
    assert.throws(jit.preloadWasm, message);
  }
}

try {
  const [tarball] = JSON.parse(
    run("npm", ["pack", "--json", "--pack-destination", scratch], root)
  );
  assert.deepStrictEqual(
    tarball.files
      .map((file) => file.path)
      .filter((path) =>
        /^(?:Cargo\.(?:toml|lock)$|(?:crates|target)\/)/.test(path)
      ),
    []
  );
  assert.deepStrictEqual(
    tarball.files
      .filter((file) => file.path.endsWith(".wasm"))
      .map((file) => file.path),
    ["dist/compiler.wasm"]
  );
  run(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      join(scratch, tarball.filename),
      "graphql@17.0.1"
    ],
    scratch
  );
  const work = join(scratch, "work");
  mkdirSync(work);
  const imports = {
    commonjs: `const assert = require('node:assert/strict'); const graphql = require('graphql');
      const jit = require('graphql-jit');`,
    module: `import assert from 'node:assert/strict'; import * as graphql from 'graphql';
      import * as jit from 'graphql-jit';`
  };
  const asset = join(scratch, "node_modules/graphql-jit/dist/compiler.wasm");
  console.log(
    `Packed ${tarball.size} bytes with one ${
      statSync(asset).size
    }-byte WASM file`
  );
  for (const missing of [false, true]) {
    if (missing) unlinkSync(asset);
    for (const [type, load] of Object.entries(imports)) {
      run(
        process.execPath,
        [
          `--input-type=${type}`,
          "-e",
          `${load}\n(${smoke})(assert, graphql, jit, ${missing})`
        ],
        work
      );
    }
  }
  console.log("CJS and ESM: synchronous WASM and missing-file error passed");

  // Runtimes without the "node" condition resolve #wasm-bytes to the inlined
  // module, so compilation must work with compiler.wasm gone from disk.
  for (const format of ["cjs", "esm"]) {
    const file = join(
      scratch,
      "node_modules/graphql-jit/dist",
      format,
      "package.json"
    );
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    delete manifest.imports["#wasm-bytes"].node;
    writeFileSync(file, JSON.stringify(manifest));
  }
  for (const [type, load] of Object.entries(imports)) {
    run(
      process.execPath,
      [
        `--input-type=${type}`,
        "-e",
        `${load}\n(${smoke})(assert, graphql, jit, false)`
      ],
      work
    );
  }
  console.log("CJS and ESM: inlined WASM works without compiler.wasm");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
