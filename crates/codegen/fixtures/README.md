# Wire fixtures

These small operation and variable coercion plans are encoded by the production TypeScript encoder in `src/ir/wasm-wire.ts`. The native Rust tests consume the checked-in bytes without Node or WASM. To regenerate them after editing the plans or the encoder, run from the repository root with Yarn dependencies installed:

```sh
node scripts/generate-rust-fixtures.cjs
```

To update the lowering and wire dump snapshots, run `INSTA_UPDATE=always cargo test --locked -p graphql-jit-codegen` and review the changes under `crates/codegen/src/snapshots/`.
