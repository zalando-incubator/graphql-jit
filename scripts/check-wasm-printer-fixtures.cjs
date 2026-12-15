const assert = require("node:assert/strict");
const { readFileSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
require("@swc-node/register");
const { encodeOperation } = require("../src/ir/wasm-wire.ts");
const wasm = new WebAssembly.Instance(
  new WebAssembly.Module(
    readFileSync(join(__dirname, "../dist/compiler.wasm"))
  ),
  {}
).exports;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function output(kind) {
  return utf8.decode(
    new Uint8Array(
      wasm.memory.buffer,
      wasm[`${kind}_ptr`](),
      wasm[`${kind}_len`]()
    )
  );
}

function compile(bytes, debug = false, coercer = false) {
  const input = wasm.input_ptr(bytes.length);
  new Uint8Array(wasm.memory.buffer, input, bytes.length).set(bytes);
  const ok = coercer
    ? wasm.compile_coercer(+debug)
    : wasm.compile_query(+debug);
  return {
    ok,
    source: output("source"),
    tables: output("tables"),
    error: output("error")
  };
}

function compileFixture(bytes, debug, coercer) {
  const result = compile(bytes, debug, coercer);
  assert.ok(result.ok, result.error);
  assert.equal(result.error, "");
  return result;
}

// Rust tests cover printer spellings independently. These values go through
// the JS wire encoder, packaged WASM and V8 together.
const text =
  "'\"\\\0\n\r\t\u001f\u2028\u2029\ud800x\udc00\u{f0000}d800🙂🌍</script>${";
const literals = [
  { kind: "string", value: text },
  ...[-0, NaN, Infinity, -Infinity, 1e21, 5e-324].map((value) => ({
    kind: "number",
    value
  }))
];
const raw = { kind: "leaf", type: "String", raw: true };
const input = { kind: "list", items: literals };
const directive = (name) => ({
  kind: "directive",
  include: { kind: "variable", name }
});
const include = {
  kind: "and",
  parts: [
    directive("guard"),
    { kind: "or", parts: [directive("left"), directive("right")] }
  ]
};
const plan = {
  operation: "query",
  root: "Query",
  conditions: [],
  procedures: [],
  nodes: [{ name: "constructor" }, { name: "__proto__\ud800" }],
  fields: [
    {
      id: 0,
      key: "__proto__",
      name: "constructor",
      nodes: [0],
      value: raw,
      resolver: { values: [{ name: "__proto__", value: input }] }
    },
    {
      id: 1,
      key: "constructor",
      name: "__proto__\ud800",
      nodes: [1],
      value: raw,
      include,
      resolver: {}
    }
  ]
};

for (const coercer of [false, true]) {
  const { ok, error, source, tables } = compile(
    new Uint8Array(),
    false,
    coercer
  );
  assert.equal(ok, 0);
  assert.notEqual(error, "");
  assert.equal(source, "");
  assert.equal(tables, "");
}

const { source } = compileFixture(encodeOperation(plan));
const run = new Function(source)();
for (const [variables, selected] of [
  [{ guard: false, left: false, right: true }, false],
  [{ guard: true, left: false, right: true }, true]
]) {
  const context = {
    variables,
    resolvers: {
      Query$constructor$Resolver: (_root, args) => {
        assert.equal(Object.getPrototypeOf(args), Object.prototype);
        assert.ok(Object.hasOwn(args, "__proto__"));
        return args.__proto__;
      },
      "Query$__proto__\ud800$Resolver": () => "selected"
    },
    resolveInfos: { info0() {}, info1() {} },
    rt: {
      callResolver(_context, call, success) {
        success(call());
      },
      finalizeResult() {}
    }
  };
  run(context);
  assert.deepEqual(
    context.data.__proto__,
    literals.map(({ value }) => value)
  );
  assert.equal(Object.getPrototypeOf(context.data), null);
  assert.equal(context.data.constructor, selected ? "selected" : undefined);
}
console.log(
  "Printer literals, aliases, precedence and UTF-16 round trip checked"
);

const fixtureDir = join(__dirname, "../crates/codegen/fixtures");
for (const file of readdirSync(fixtureDir).filter((file) =>
  file.startsWith("coercer_")
)) {
  const bytes = readFileSync(join(fixtureDir, file));
  for (const debug of [false, true]) {
    const { source, tables } = compileFixture(bytes, debug, true);
    assert.equal(tables, "");
    assert.equal(
      typeof new Function(debug ? `return ${source}` : source)(),
      "function"
    );
  }
}
console.log("Coercer fixtures checked in compact and debug modes");

// Build and print trees deeper than WASM's call stack without asking V8 to
// parse the generated program.
{
  const selections = 600;
  const inputs = 16_000;
  let nested = {
    kind: "object",
    nullProto: true,
    entries: [{ key: "__proto__", value: { kind: "string", value: "deep" } }]
  };
  for (let i = 0; i < inputs; i++) nested = { kind: "list", items: [nested] };
  const leaf = plan.fields[1];
  let condition = leaf.include;
  for (let i = 0; i < inputs; i++) {
    condition = { kind: "and", parts: [condition, directive("guard")] };
  }
  let field = {
    ...leaf,
    include: condition,
    resolver: { values: [{ name: "value", value: nested }] }
  };
  for (let i = 0; i < selections; i++) {
    field = {
      id: i + 2,
      key: "child",
      name: "child",
      nodes: [0],
      value: { kind: "object", type: "Query", fields: [field] }
    };
  }
  const bytes = encodeOperation({ ...plan, fields: [field] });
  for (const debug of [false, true]) {
    const actual = compileFixture(bytes, debug);
    assert.ok(
      actual.source.includes(
        "[".repeat(inputs) +
          '{__proto__:null,["__proto__"]:"deep"}' +
          "]".repeat(inputs)
      )
    );
    assert.ok(
      JSON.parse(actual.tables).bindings.some(
        (binding) => binding.key === "Query$__proto__\ud800$Resolver"
      )
    );
  }
}
console.log(
  "WASM compiled 600-level selections and 16,000-level conditions and inputs"
);
