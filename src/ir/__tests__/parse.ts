import { parse } from "acorn";

export function parseScript(source: string) {
  return parse(source, {
    ecmaVersion: "latest",
    sourceType: "script",
    // Generated sources can be Function constructor bodies.
    allowReturnOutsideFunction: true
  });
}

export function strip(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(strip);
  }
  if (node === null || typeof node !== "object" || !("type" in node)) {
    return node;
  }
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => !["start", "end", "loc", "range", "raw"].includes(key))
      .map(([key, value]) => [key, strip(value)])
  );
}
