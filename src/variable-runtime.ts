import type { GraphQLError, SourceLocation } from "graphql";
import { GraphQLError as JitError } from "./error.js";
import createInspect from "./inspect.js";

type InputPath =
  | { prev: undefined; key: string }
  | { prev: InputPath; key: string | number };

const inspect = createInspect();
const GraphQLJITError = JitError as unknown as new (
  message: string,
  locations?: SourceLocation[],
  path?: undefined,
  original?: Error
) => GraphQLError;

function inputLocation(path: InputPath): [name: string, suffix: string] {
  let suffix = "";
  while (path.prev !== undefined) {
    suffix =
      (typeof path.key === "number" ? `[${path.key}]` : "." + path.key) +
      suffix;
    path = path.prev;
  }
  return [path.key, suffix];
}

export const coercionRuntime = {
  // Keep formatting on the error path so generated coercers stay small.
  invalidDefault(
    errors: GraphQLError[],
    locations: SourceLocation[],
    path: InputPath,
    message: string
  ) {
    report(errors, locations, `Variable "$${path.key}"${message}`);
  },
  required(
    errors: GraphQLError[],
    locations: SourceLocation[],
    path: InputPath,
    type: string,
    present: boolean
  ) {
    const message = present
      ? `of non-null type "${type}" must not be null.`
      : `of required type "${type}" was not provided.`;
    report(errors, locations, `Variable "$${path.key}" ${message}`);
  },
  requiredNested(
    errors: GraphQLError[],
    locations: SourceLocation[],
    path: InputPath,
    value: unknown,
    type: string,
    present: boolean
  ) {
    const [name, suffix] = inputLocation(path);
    const printed = "value" + suffix;
    const message = present
      ? `Expected non-nullable type ${type} not to be null at ${printed}.`
      : `Field ${printed} of required type ${type} was not provided.`;
    report(errors, locations, invalidPrefix(name, value) + message);
  },
  invalid(
    errors: GraphQLError[],
    locations: SourceLocation[],
    path: InputPath,
    value: unknown,
    message: string,
    original?: Error
  ) {
    report(errors, locations, invalidAt(path, value) + message, original);
  },
  invalidID: builtinError("Expected type ID; ID cannot represent value: "),
  invalidString: builtinError(
    "Expected type String; String cannot represent a non string value: "
  ),
  invalidBoolean: builtinError(
    "Expected type Boolean; Boolean cannot represent a non boolean value: "
  ),
  invalidInt: builtinError(
    "Expected type Int; Int cannot represent non-integer value: "
  ),
  invalidIntRange: builtinError(
    "Expected type Int; Int cannot represent non 32-bit signed integer value: "
  ),
  invalidFloat: builtinError(
    "Expected type Float; Float cannot represent non numeric value: "
  ),
  undefinedField(
    errors: GraphQLError[],
    locations: SourceLocation[],
    path: InputPath,
    value: unknown,
    key: string,
    type: string
  ) {
    report(
      errors,
      locations,
      invalidAt(path, value) + `Field "${key}" is not defined by type ${type}.`
    );
  },
  // Preserve GraphQL errors from coercion hooks and wrap other exceptions.
  caught(error: Error) {
    return {
      errors: [
        error instanceof GraphQLJITError
          ? error
          : new GraphQLJITError(
              (error as Error).message,
              undefined,
              undefined,
              error
            )
      ],
      coerced: undefined
    };
  },
  // Accept object iterables as list inputs, without splitting strings.
  iterableToArray(value: unknown) {
    if (
      typeof value === "object" &&
      typeof (value as Iterable<unknown>)[Symbol.iterator] === "function"
    ) {
      return Array.from(value as Iterable<unknown>);
    }
    return undefined;
  },
  // Only own enumerable input keys participate in validation.
  unknownKey(
    value: object,
    known: Record<string, true>,
    hasOwn: typeof Object.prototype.hasOwnProperty
  ) {
    for (const key in value) {
      if (!known[key] && hasOwn.call(value, key)) return key;
    }
    return undefined;
  },
  // The sole non-null result must come from an explicit input key.
  validOneOf(value: Record<string, unknown>, coerced: Record<string, unknown>) {
    const keys = Object.keys(coerced);
    return (
      keys.length === 1 &&
      coerced[keys[0]] != null &&
      Object.prototype.propertyIsEnumerable.call(value, keys[0])
    );
  },
  // Treat __proto__ as an input key without invoking the prototype setter.
  defineKey(result: object, key: string, value: unknown) {
    Object.defineProperty(result, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true
    });
  }
};

function builtinError(message: string) {
  return (
    errors: GraphQLError[],
    locations: SourceLocation[],
    path: InputPath,
    value: unknown
  ) =>
    report(
      errors,
      locations,
      invalidAt(path, value) + message + inspect(value)
    );
}

function invalidAt(path: InputPath, value: unknown): string {
  const [name, suffix] = inputLocation(path);
  return invalidPrefix(name, value, suffix);
}

function invalidPrefix(name: string, value: unknown, suffix = ""): string {
  const at = suffix ? ` at "${name}${suffix}"` : "";
  return `Variable "$${name}" got invalid value ${inspect(value)}${at}; `;
}

function report(
  errors: GraphQLError[],
  locations: SourceLocation[],
  message: string,
  original?: Error
) {
  errors.push(new GraphQLJITError(message, locations, undefined, original));
}
