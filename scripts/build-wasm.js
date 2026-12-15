const { spawnSync } = require("node:child_process");
const { mkdirSync, renameSync, rmSync } = require("node:fs");
const { join, resolve } = require("node:path");

const root = resolve(__dirname, "..");
const target = join(root, "target/npm");
const dist = join(root, "dist");
const source = join(
  target,
  "wasm32-unknown-unknown/release/graphql_jit_wasm.wasm"
);
const destination = join(dist, "compiler.wasm");
let optimizer;
try {
  optimizer = require.resolve("binaryen/bin/wasm-opt");
} catch (error) {
  throw new Error(
    "Building compiler.wasm requires the Binaryen dev dependency; run yarn install.",
    { cause: error }
  );
}

function check(command, result) {
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} exited with ${result.signal ?? result.status}`);
}

check(
  "cargo",
  spawnSync(
    "cargo",
    [
      "build",
      "--locked",
      "--release",
      "--target",
      "wasm32-unknown-unknown",
      "-p",
      "graphql-jit-wasm",
      "--target-dir",
      target
    ],
    { cwd: root, stdio: "inherit" }
  )
);
mkdirSync(dist, { recursive: true });
const temporary = `${destination}.${process.pid}.tmp`;
try {
  check(
    "wasm-opt",
    spawnSync(
      process.execPath,
      [
        optimizer,
        "-Oz",
        "--enable-bulk-memory-opt",
        "--enable-nontrapping-float-to-int",
        source,
        "-o",
        temporary
      ],
      { cwd: root, stdio: "inherit" }
    )
  );
  renameSync(temporary, destination);
} finally {
  rmSync(temporary, { force: true });
}
