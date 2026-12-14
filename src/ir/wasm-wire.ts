import type {
  ArgRef,
  Args,
  BoolValue,
  Case,
  Cond,
  FieldPlan,
  InputExpr,
  Loc,
  OperationPlan,
  Value
} from "./plan.js";
import type { CoercerProgram, InputPlan } from "./coercer-plan.js";

const WIRE_VERSION = 1;
const utf8 = new TextEncoder();
const escapeMarker = "\u{f0000}";
const needsEscape = /[\ud800-\udfff\u{f0000}]/u;
const escapedUnits = /[\ud800-\udfff\u{f0000}]/gu;

function escapeUnit(unit: string) {
  return (
    escapeMarker +
    (unit === escapeMarker ? unit : unit.charCodeAt(0).toString(16))
  );
}

class Writer {
  bytes = new Uint8Array(1024);
  private view = new DataView(this.bytes.buffer);
  length = 0;
  readonly strings = new Map<string, number>();

  constructor(kind: number) {
    this.bytes.set([0x47, 0x4a, 0x49, 0x54, WIRE_VERSION]);
    this.length = 9;
    this.byte(kind);
  }

  reserve(size: number) {
    if (size <= this.bytes.length - this.length) return;
    const bytes = new Uint8Array(
      Math.max(this.length + size, this.bytes.length * 2)
    );
    bytes.set(this.bytes);
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer);
  }

  byte(value: number) {
    this.reserve(1);
    this.bytes[this.length++] = value;
  }

  uint(value: number) {
    this.reserve(5);
    while (value >= 128) {
      this.bytes[this.length++] = (value & 127) | 128;
      value >>>= 7;
    }
    this.bytes[this.length++] = value;
  }

  number(value: number) {
    this.reserve(8);
    this.view.setFloat64(this.length, value, true);
    this.length += 8;
  }

  string(value: string) {
    let id = this.strings.get(value);
    if (id === undefined) {
      id = this.strings.size;
      this.strings.set(value, id);
    }
    this.uint(id);
  }

  finish(): Uint8Array<ArrayBuffer> {
    this.view.setUint32(5, this.length, true);
    this.uint(this.strings.size);
    for (const original of this.strings.keys()) {
      // In Unicode mode the surrogate class matches only isolated code units.
      const value = needsEscape.test(original)
        ? original.replace(escapedUnits, escapeUnit)
        : original;
      const capacity = value.length * 3;
      this.reserve(4 + capacity);
      const { written } = utf8.encodeInto(
        value,
        this.bytes.subarray(this.length + 4, this.length + 4 + capacity)
      );
      this.view.setUint32(this.length, written, true);
      this.length += 4 + written;
    }
    return this.bytes.subarray(0, this.length);
  }
}

function locations(w: Writer, list: Loc[]) {
  w.uint(list.length);
  for (const { line, column } of list) {
    w.uint(line);
    w.uint(column);
  }
}

function nodes(w: Writer, list: number[]) {
  w.uint(list.length);
  for (const id of list) w.uint(id);
}

function boolValue(w: Writer, value: BoolValue | undefined) {
  if (value === undefined) w.byte(0);
  else if (value.kind === "literal") w.byte(value.value ? 2 : 1);
  else {
    w.byte(3);
    w.string(value.name);
  }
}

function cond(w: Writer, root: Cond | undefined) {
  const pending = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    switch (value?.kind) {
      case undefined:
        w.byte(0);
        break;
      case "directive":
        w.byte(1);
        boolValue(w, value.skip);
        boolValue(w, value.include);
        break;
      case "and":
      case "or":
        w.byte(value.kind === "and" ? 2 : 3);
        w.uint(value.parts.length);
        for (let i = value.parts.length - 1; i >= 0; i--)
          pending.push(value.parts[i]);
        break;
      case "shared":
        w.byte(4);
        w.uint(value.id);
        break;
    }
  }
}

function input<Ref>(
  w: Writer,
  root: InputExpr<Ref>,
  binding: (w: Writer, ref: Ref, call: boolean) => void
) {
  const pending: (
    | InputExpr<Ref>
    | null
    | { key: string; value: InputExpr<Ref> }
  )[] = [root];
  while (pending.length > 0) {
    let expr = pending.pop();
    if (expr && "key" in expr) {
      w.string(expr.key);
      expr = expr.value;
    }
    switch (expr?.kind) {
      case undefined:
        w.byte(0);
        break;
      case "null":
        w.byte(1);
        break;
      case "undefined":
        w.byte(2);
        break;
      case "bool":
        w.byte(expr.value ? 4 : 3);
        break;
      case "number":
      case "date":
        w.byte(expr.kind === "number" ? 5 : 6);
        w.number(expr.kind === "number" ? expr.value : expr.time);
        break;
      case "string":
        w.byte(7);
        w.string(expr.value);
        break;
      case "list":
        w.byte(8);
        w.uint(expr.items.length);
        for (let i = expr.items.length - 1; i >= 0; i--)
          pending.push(expr.items[i]);
        break;
      case "object":
        w.byte(9);
        w.byte(+expr.nullProto);
        w.uint(expr.entries.length);
        for (let i = expr.entries.length - 1; i >= 0; i--)
          pending.push(expr.entries[i]);
        break;
      case "bound":
      case "boundCall":
        binding(w, expr.ref, expr.kind === "boundCall");
        break;
    }
  }
}

function argumentBinding(w: Writer, ref: ArgRef, call: boolean) {
  w.byte(10 + +(ref.kind === "parsed") + (call ? 2 : 0));
  w.uint(ref.index);
}

function args(w: Writer, value: Args) {
  w.uint(value.literals ?? 0);
  w.uint(value.values?.length ?? 0);
  for (const entry of value.values ?? []) {
    w.string(entry.name);
    input(w, entry.value, argumentBinding);
  }
  w.uint(value.parsed?.length ?? 0);
  for (const entry of value.parsed ?? []) {
    w.uint(entry.parse);
    w.string(entry.arg);
    w.string(entry.type);
    w.string(entry.printed);
    locations(w, entry.at);
  }
  w.uint(value.variables?.length ?? 0);
  for (const entry of value.variables ?? []) {
    w.string(entry.variable);
    w.uint(entry.path.length);
    for (const key of entry.path) w.string(key);
    const { nonNull } = entry;
    w.byte(
      nonNull === undefined ? 0 : nonNull.missingMessage === undefined ? 1 : 2
    );
    if (nonNull !== undefined) {
      w.string(nonNull.nullMessage);
      if (nonNull.missingMessage !== undefined)
        w.string(nonNull.missingMessage);
      locations(w, nonNull.at);
    }
  }
}

function tree(w: Writer, roots: readonly (FieldPlan | Value)[]) {
  const pending: (FieldPlan | Value | Case)[] = [];
  const push = (list: readonly (FieldPlan | Value | Case)[]) => {
    for (let i = list.length - 1; i >= 0; i--) pending.push(list[i]);
  };
  push(roots);
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    if ("id" in entry) {
      w.uint(entry.id);
      w.string(entry.key);
      w.string(entry.name);
      nodes(w, entry.nodes);
      cond(w, entry.include);
      w.byte(+(entry.resolver !== undefined));
      if (entry.resolver !== undefined) args(w, entry.resolver);
      pending.push(entry.value);
      continue;
    }
    switch (entry.kind) {
      case "typename":
        w.byte(0);
        break;
      case "leaf":
      case "object":
        w.byte(entry.kind === "leaf" ? 1 : 2);
        w.byte(
          +!!entry.nonNull |
            (+(entry.kind === "leaf" ? !!entry.raw : !!entry.isTypeOf) << 1)
        );
        w.string(entry.type);
        if (entry.kind === "object") {
          w.uint(entry.fields.length);
          push(entry.fields);
        }
        break;
      case "list":
        w.byte(3);
        w.byte(+!!entry.nonNull);
        pending.push(entry.item);
        break;
      case "abstract":
        w.byte(4);
        w.byte(+!!entry.nonNull | (+!!entry.sync << 1));
        w.string(entry.type);
        w.uint(entry.cases.length);
        push(entry.cases);
        break;
      case "call":
        w.byte(5);
        w.string(entry.type);
        w.uint(entry.proc);
        break;
    }
  }
}

const operationTags = { query: 0, mutation: 1, subscription: 2 } as const;

export function encodeOperation(plan: OperationPlan): Uint8Array<ArrayBuffer> {
  const w = new Writer(0);
  w.byte(operationTags[plan.operation]);
  w.string(plan.root);
  w.uint(plan.nodes.length);
  for (const node of plan.nodes) {
    w.string(node.name);
    w.uint(node.line ?? 0);
    w.uint(node.column ?? 0);
  }
  w.uint(plan.conditions.length);
  for (const condition of plan.conditions) cond(w, condition);
  w.uint(plan.procedures.length);
  for (const proc of plan.procedures) {
    w.string(proc.type);
    nodes(w, proc.nodes);
    tree(w, [proc.value]);
  }
  w.uint(plan.fields.length);
  tree(w, plan.fields);
  return w.finish();
}

const scalarTags = { ID: 1, String: 2, Boolean: 3, Int: 4, Float: 5 } as const;

function defaultBinding(w: Writer, ref: number, call: boolean) {
  w.byte(call ? 12 : 10);
  w.uint(ref);
}

function coercionInput(w: Writer, plan: InputPlan) {
  const defaultValue = plan.default;
  if (defaultValue === undefined) {
    w.byte(0);
  } else if (defaultValue.kind === "const") {
    w.byte(1);
    input(w, defaultValue.value, defaultBinding);
  } else {
    w.byte(2);
    w.uint(defaultValue.dep);
    w.string(defaultValue.message);
  }
  for (;;) {
    w.byte(+plan.nonNull);
    w.string(plan.typeString);
    const { value } = plan;
    switch (value.kind) {
      case "list":
        w.byte(0);
        plan = value.item;
        continue;
      case "builtin":
        w.byte(scalarTags[value.scalar]);
        break;
      case "custom":
        w.byte(6);
        w.string(value.scalar);
        w.uint(value.parse);
        break;
      case "enum":
        w.byte(7);
        w.string(value.enum);
        w.uint(value.getValue);
        break;
      case "object":
        w.byte(8);
        w.uint(value.parser);
        break;
    }
    break;
  }
}

export function encodeCoercer(plan: CoercerProgram): Uint8Array<ArrayBuffer> {
  const w = new Writer(1);
  w.uint(plan.dependencyCount);
  w.uint(plan.variables.length);
  for (const variable of plan.variables) {
    w.string(variable.name);
    w.byte(+variable.ownKeyOnly);
    locations(w, variable.location);
    coercionInput(w, variable.plan);
  }
  w.uint(plan.parsers.length);
  for (const parser of plan.parsers) {
    w.string(parser.type);
    w.byte(+parser.oneOf);
    w.uint(parser.fields.length);
    for (const field of parser.fields) {
      w.string(field.name);
      coercionInput(w, field.plan);
    }
  }
  return w.finish();
}
