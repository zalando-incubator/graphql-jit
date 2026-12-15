const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
require("@swc-node/register");
const { encodeCoercer, encodeOperation } = require("../src/ir/wasm-wire.ts");

function writeFixture(name, bytes) {
  writeFileSync(
    join(__dirname, "../crates/codegen/fixtures", `${name}.bin`),
    bytes
  );
}

const leaf = (type, flags = {}) => ({ kind: "leaf", type, ...flags });
const object = (type, fields, flags = {}) => ({
  kind: "object",
  type,
  fields,
  ...flags
});
const list = (item, flags = {}) => ({ kind: "list", item, ...flags });
const variable = (name) => ({ kind: "variable", name });

function fixture(name, operation, root, selection) {
  const nodes = [];
  const conditions = [];
  const procedures = [];
  const node = (name) => {
    const id = nodes.length;
    nodes.push({ name, line: id + 2, column: 3 });
    return id;
  };
  let fieldCount = 0;
  const field = (name, value, options = {}) => ({
    id: fieldCount++,
    key: name,
    name,
    nodes: [node(name)],
    value,
    ...options
  });
  const resolved = (name, value, options = {}) =>
    field(name, value, { resolver: {}, ...options });
  const fields = selection({ field, resolved, node, conditions, procedures });
  const bytes = encodeOperation({
    operation,
    root,
    nodes,
    conditions,
    procedures,
    fields
  });
  writeFixture(name, bytes);
}

fixture("leaf", "query", "Query", ({ resolved }) => [
  resolved("greeting", leaf("String"))
]);

fixture("nullability", "query", "Query", ({ field, resolved }) => [
  resolved(
    "user",
    object("User", [
      field("nickname", leaf("String", { raw: true })),
      field("id", leaf("ID", { raw: true, nonNull: true }))
    ])
  )
]);

fixture("lists", "query", "Query", ({ resolved }) => [
  resolved("matrix", list(list(leaf("Int", { nonNull: true }))))
]);

fixture(
  "abstract_type",
  "query",
  "Query",
  ({ field, resolved, procedures }) => {
    const photo = object("Photo", [field("width", leaf("Int"))]);
    const result = resolved("search", {
      kind: "abstract",
      type: "SearchResult",
      cases: [
        object("User", [field("__typename", { kind: "typename" })]),
        { kind: "call", type: "Photo", proc: 0 }
      ]
    });
    procedures.push({ type: "Photo", nodes: result.nodes, value: photo });
    return [result];
  }
);

fixture("arguments", "query", "Query", ({ resolved }) => [
  resolved("lookup", leaf("String"), {
    resolver: {
      literals: 1,
      values: [
        {
          name: "filter",
          value: {
            kind: "object",
            nullProto: false,
            entries: [
              {
                key: "__proto__",
                value: { kind: "string", value: "x\ud800🌍" }
              },
              { key: "limit", value: { kind: "number", value: -0 } }
            ]
          }
        },
        {
          name: "date",
          value: { kind: "bound", ref: { kind: "parsed", index: 0 } }
        }
      ],
      parsed: [
        {
          parse: 0,
          arg: "date",
          type: "Date",
          printed: '"today"',
          at: [{ line: 2, column: 12 }]
        }
      ],
      variables: [
        {
          variable: "max",
          path: ["filter", "limit"],
          nonNull: {
            nullMessage:
              'Argument "Query.lookup(filter:)" has invalid value at .limit: Expected variable "$max" provided to non-null type "Int!" not to be null.',
            at: [{ line: 2, column: 43 }]
          }
        }
      ]
    }
  })
]);

fixture("directives", "query", "Query", ({ resolved, conditions }) => {
  conditions.push({
    kind: "or",
    parts: [
      {
        kind: "directive",
        skip: variable("hidden"),
        include: variable("show")
      },
      { kind: "directive", include: variable("override") }
    ]
  });
  return [
    resolved("name", leaf("String"), { include: { kind: "shared", id: 0 } })
  ];
});

fixture("error_sites", "query", "Query", ({ resolved, field, node }) => {
  const account = resolved(
    "account",
    object(
      "Account",
      [field("id", leaf("ID", { nonNull: true }), { key: "identifier" })],
      { isTypeOf: true, nonNull: true }
    ),
    { key: "me" }
  );
  account.nodes.push(node("account"));
  return [account];
});

fixture("mutation", "mutation", "Mutation", ({ resolved }) => [
  resolved("create", leaf("ID", { nonNull: true })),
  resolved("publish", leaf("Boolean"))
]);

fixture("subscription", "subscription", "Subscription", ({ resolved }) => [
  resolved("changed", leaf("ID"))
]);

const builtin = (scalar, nonNull = false) => ({
  typeString: scalar + (nonNull ? "!" : ""),
  nonNull,
  value: { kind: "builtin", scalar }
});
const listInput = (item, nonNull = false) => ({
  typeString: `[${item.typeString}]${nonNull ? "!" : ""}`,
  nonNull,
  value: { kind: "list", item }
});
const objectInput = (typeString, parser) => ({
  typeString,
  nonNull: false,
  value: { kind: "object", parser }
});
const varDef = (name, plan) => ({
  name,
  ownKeyOnly: name in Object.prototype,
  location: [{ line: 2, column: 3 }],
  plan
});
function coercer(name, variables, parsers = [], dependencyCount = 0) {
  writeFixture(
    `coercer_${name}`,
    encodeCoercer({ variables, parsers, dependencyCount })
  );
}

coercer(
  "scalar",
  [
    varDef("__proto__", builtin("ID")),
    varDef("boolean", builtin("Boolean")),
    varDef("string", builtin("String")),
    varDef("float", builtin("Float")),
    varDef("custom", {
      typeString: "Custom",
      nonNull: false,
      value: { kind: "custom", scalar: "Custom", parse: 0 }
    })
  ],
  [],
  1
);
coercer(
  "enum",
  [
    varDef("color", {
      typeString: "Color",
      nonNull: false,
      value: { kind: "enum", enum: "Color", getValue: 0 }
    })
  ],
  [],
  1
);
coercer(
  "object",
  [varDef("choice", objectInput("Choice", 0))],
  [
    {
      type: "Choice",
      oneOf: true,
      fields: [
        { name: "count", plan: builtin("Int") },
        { name: "constructor", plan: builtin("String") }
      ]
    }
  ]
);
coercer("nested_list", [
  varDef("matrix", listInput(listInput(builtin("Int", true))))
]);
coercer("non_null", [varDef("required", builtin("Int", true))]);
coercer(
  "default",
  [
    varDef("texts", {
      ...listInput(builtin("String")),
      default: {
        kind: "const",
        value: {
          kind: "list",
          items: [
            { kind: "string", value: "x\ud800🌍" },
            null,
            { kind: "bound", ref: 0 }
          ]
        }
      }
    }),
    varDef("custom", {
      typeString: "Custom!",
      nonNull: true,
      value: { kind: "custom", scalar: "Custom", parse: 1 },
      default: {
        kind: "recoerce",
        dep: 2,
        message: " has invalid default value true."
      }
    })
  ],
  [],
  3
);
coercer(
  "circular",
  [varDef("node", objectInput("Node", 0))],
  [
    {
      type: "Node",
      oneOf: false,
      fields: [
        { name: "label", plan: builtin("String", true) },
        { name: "branches", plan: listInput(objectInput("Branch", 1)) }
      ]
    },
    {
      type: "Branch",
      oneOf: false,
      fields: [{ name: "node", plan: objectInput("Node", 0) }]
    }
  ]
);
