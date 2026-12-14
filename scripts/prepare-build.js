const { cpSync, mkdirSync, rmSync } = require("node:fs");

if (process.argv[2] === "esm") {
  cpSync("build-assets/esm/wasm-location.js", "dist/esm/ir/wasm-location.js");
} else {
  rmSync("dist", { recursive: true, force: true });

  for (const [source, destination] of [
    ["build-assets/cjs/package.json", "dist/cjs/package.json"],
    ["build-assets/esm/package.json", "dist/esm/package.json"]
  ]) {
    mkdirSync(destination.slice(0, destination.lastIndexOf("/")), {
      recursive: true
    });
    cpSync(source, destination);
  }
}
