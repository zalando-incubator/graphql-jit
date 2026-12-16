const { spawnSync } = require("node:child_process");
const { existsSync, readdirSync, statSync } = require("node:fs");
const { join, resolve } = require("node:path");

const root = resolve(__dirname, "..");
const wasm = join(root, "dist/compiler.wasm");

function newer(path, builtAt) {
  const stat = statSync(path);
  return stat.isDirectory()
    ? readdirSync(path).some((name) => newer(join(path, name), builtAt))
    : stat.mtimeMs > builtAt;
}

function run(args, env = process.env) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: "inherit",
    env
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const override = process.env.GRAPHQL_JIT_WASM;
if (!override) {
  const builtAt = statSync(wasm, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const inputs = [
    "Cargo.toml",
    "Cargo.lock",
    "crates",
    "scripts/build-wasm.js",
    "yarn.lock"
  ];
  if (
    !builtAt ||
    !existsSync(join(root, "wasm-bytes.data.cjs")) ||
    inputs.some((path) => newer(join(root, path), builtAt))
  ) {
    run([join(__dirname, "build-wasm.js")]);
  }
}
run([require.resolve("jest/bin/jest"), ...process.argv.slice(2)], {
  ...process.env,
  GRAPHQL_JIT_WASM: override || wasm
});
