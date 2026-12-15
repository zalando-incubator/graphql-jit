import { type ExecutionContext } from "./execution.js";
import type { Site } from "./ir/runtime-tables.js";

type Serializer = (
  c: ExecutionContext,
  v: any,
  onError: any,
  ...idx: number[]
) => any;

type ReportError = typeof completionError;

function resolvePromise(
  ctx: ExecutionContext,
  promise: Promise<unknown>,
  onSuccess: (result: unknown) => void,
  onError: (err: unknown, report: ReportError) => void
): void {
  // Normalize foreign thenables so their callbacks cannot run inline or twice.
  const pending =
    promise instanceof Promise && promise.then === Promise.prototype.then
      ? promise
      : new Promise((resolve) => resolve(promise));
  pending.then(
    (result) => {
      try {
        onSuccess(result);
      } catch (err) {
        onError(err, completionError);
      } finally {
        settlePromise(ctx);
      }
    },
    (err) => {
      try {
        onError(err, fieldError);
      } finally {
        settlePromise(ctx);
      }
    }
  );
  ++ctx.promiseCounter;
}

function settlePromise(ctx: ExecutionContext): void {
  --ctx.promiseCounter;
  if (ctx.promiseCounter === 0) ctx.resolve!(ctx);
}

type Path = { key: string | number; prev?: Path } | undefined;

function pathToArray(path: Path): (string | number)[] {
  const out: (string | number)[] = [];
  let curr = path;
  while (curr !== undefined) {
    out.push(curr.key);
    curr = curr.prev;
  }
  out.reverse();
  return out;
}

// ---------------------------------------------------------------------------
// Execution errors. Generated code refers to an error site by its index in
// `ctx.sites` (from the executor compiler) and passes the values its path needs: the
// procedure's `path` (when the site has `base`), then the list indexes
// `i0`, `i1`, ... in scope. Paths and messages are built only on error.
// ---------------------------------------------------------------------------

function sitePath(site: Site, scope: readonly unknown[]): (string | number)[] {
  let offset = 0;
  const out = site.base ? pathToArray(scope[offset++] as Path) : [];
  for (const seg of site.path) {
    out.push(typeof seg === "number" ? (scope[offset + seg] as number) : seg);
  }
  return out;
}

function raise(
  ctx: ExecutionContext,
  site: number,
  message: unknown,
  original: unknown,
  scope: readonly unknown[]
): null {
  const entry = ctx.sites[site];
  const GQLError = ctx.GraphQLError as any;
  ctx[entry.dest].push(
    new GQLError(
      message,
      entry.locations.map(({ line, column }) => ({ line, column })),
      sitePath(entry, scope),
      original,
      ctx.skipStack
    )
  );
  return null;
}

/** A resolver error or an Error value: its message, or "" when absent. */
function fieldError(
  ctx: ExecutionContext,
  err: any,
  site: number,
  ...scope: unknown[]
): null {
  return err
    ? raise(ctx, site, err.message != null ? err.message : err, err, scope)
    : raise(ctx, site, "", undefined, scope);
}

function completionError(
  ctx: ExecutionContext,
  err: unknown,
  site: number,
  ...scope: unknown[]
): null {
  const original =
    err instanceof Error
      ? err
      : new Error(`Unexpected error value: ${ctx.inspect(err)}`);
  return raise(ctx, site, original.message, original, scope);
}

function nullError(
  ctx: ExecutionContext,
  site: number,
  ...scope: unknown[]
): null {
  return raise(
    ctx,
    site,
    `Cannot return null for non-nullable field ${ctx.sites[site].field}.`,
    undefined,
    scope
  );
}

/** onError of a serializer: `site` and the scope follow the message. */
function serializerError(
  ctx: ExecutionContext,
  message: string,
  original: unknown,
  site: number,
  ...scope: unknown[]
): void {
  raise(ctx, site, message, original, scope);
}

function isPromise(value: unknown): boolean {
  return (
    value != null &&
    typeof value === "object" &&
    typeof (value as any).then === "function"
  );
}

type ItemHandler = (
  ctx: ExecutionContext,
  result: unknown[],
  item: unknown,
  ...scope: unknown[]
) => void;

const emptyScope: readonly unknown[] = [];

/** handler(ctx, result, item, ...scope, index) without a spread call. */
function callItemHandler(
  handler: ItemHandler,
  ctx: ExecutionContext,
  result: unknown[],
  item: unknown,
  scope: readonly unknown[],
  index: number
): void {
  switch (scope.length) {
    case 0:
      handler(ctx, result, item, index);
      break;
    case 1:
      handler(ctx, result, item, scope[0], index);
      break;
    case 2:
      handler(ctx, result, item, scope[0], scope[1], index);
      break;
    default:
      handler(ctx, result, item, ...scope, index);
  }
}

function listItemPromise(
  ctx: ExecutionContext,
  promise: Promise<unknown>,
  result: unknown[],
  index: number,
  itemSite: number,
  handler: ItemHandler,
  scope = emptyScope
): void {
  resolvePromise(
    ctx,
    promise,
    (value) => callItemHandler(handler, ctx, result, value, scope, index),
    (err) => {
      result[index] = completionError(ctx, err, itemSite, ...scope, index);
    }
  );
}

/** Validate a list before either iteration path reads its iterator. */
function listReady(
  ctx: ExecutionContext,
  value: any,
  site: number,
  scope = emptyScope
): boolean {
  if (value == null) {
    if (ctx.sites[site].dest === "nullErrors") nullError(ctx, site, ...scope);
  } else if (value instanceof Error) {
    fieldError(ctx, value, site, ...scope);
  } else if (
    typeof value === "string" ||
    typeof value[Symbol.iterator] !== "function"
  ) {
    raise(
      ctx,
      site,
      `Expected Iterable, but did not find one for field ${ctx.sites[site].field}.`,
      undefined,
      scope
    );
  } else {
    return true;
  }
  return false;
}

function completeList(
  ctx: ExecutionContext,
  value: unknown,
  site: number,
  itemSite: number,
  handler: ItemHandler,
  scope: unknown[]
): unknown[] | null {
  if (!listReady(ctx, value, site, scope)) return null;
  const result: unknown[] = [];
  let index = 0;
  for (const item of value as Iterable<unknown>) {
    if (isPromise(item)) {
      listItemPromise(
        ctx,
        item as Promise<unknown>,
        result,
        index,
        itemSite,
        handler,
        scope
      );
    } else {
      try {
        callItemHandler(handler, ctx, result, item, scope, index);
      } catch (err) {
        result[index] = completionError(ctx, err, itemSite, ...scope, index);
      }
    }
    ++index;
  }
  return result;
}

export const jitRuntime = {
  fieldError,
  completionError,
  nullError,
  listReady,
  listItemPromise,
  isListItemPromise: isPromise,

  /** Reports the site's fixed message. */
  siteError(ctx: ExecutionContext, site: number, ...scope: unknown[]): null {
    return raise(ctx, site, ctx.sites[site].message, undefined, scope);
  },

  /** A leaf value of a nullable field, serialized. */
  leaf(
    ctx: ExecutionContext,
    value: unknown,
    site: number,
    serialize: Serializer,
    ...scope: any[]
  ): any {
    if (value == null) return null;
    if (value instanceof Error) return fieldError(ctx, value, site, ...scope);
    return serialize(ctx, value, serializerError, site, ...scope);
  },

  /** A leaf value of a non-null field, serialized. */
  nonNullLeaf(
    ctx: ExecutionContext,
    value: unknown,
    site: number,
    serialize: Serializer,
    ...scope: any[]
  ): any {
    if (value == null) return nullError(ctx, site, ...scope);
    if (value instanceof Error) return fieldError(ctx, value, site, ...scope);
    return serialize(ctx, value, serializerError, site, ...scope);
  },

  /** Read and validate an inline object field with no type hook. */
  objectField(
    ctx: ExecutionContext,
    parent: Record<string, unknown>,
    key: string,
    site: number,
    ...scope: unknown[]
  ): unknown {
    try {
      const value = parent[key];
      if (value == null) {
        if (ctx.sites[site].dest === "nullErrors")
          nullError(ctx, site, ...scope);
        return null;
      }
      if (value instanceof Error) return fieldError(ctx, value, site, ...scope);
      return value;
    } catch (err) {
      return completionError(ctx, err, site, ...scope);
    }
  },

  /**
   * A list value: null / Error / not iterable checks, then each item is
   * completed by `handler` (awaited first when it is a promise).
   */
  list(
    ctx: ExecutionContext,
    value: any,
    site: number,
    itemSite: number,
    handler: ItemHandler,
    ...scope: any[]
  ): unknown[] | null {
    return completeList(ctx, value, site, itemSite, handler, scope);
  },

  completeType(
    ctx: ExecutionContext,
    result: unknown,
    complete: (result: unknown) => unknown,
    write: (value: unknown) => void,
    site: number,
    ...scope: unknown[]
  ): unknown {
    if (!isPromise(result)) return complete(result);
    resolvePromise(
      ctx,
      result as Promise<unknown>,
      (value) => write(complete(value)),
      (err) => write(completionError(ctx, err, site, ...scope))
    );
    return null;
  },

  /** A value rejected by its type's isTypeOf. */
  typeOfError(
    ctx: ExecutionContext,
    value: unknown,
    site: number,
    ...scope: unknown[]
  ): null {
    return raise(
      ctx,
      site,
      `Expected value of type "${ctx.sites[site].type}" but got: ${ctx.inspect(
        value
      )}.`,
      undefined,
      scope
    );
  },

  /**
   * The name of the concrete type a type resolver returned; null (after
   * reporting) when there is none.
   */
  typeName(
    ctx: ExecutionContext,
    nodeType: any,
    site: number,
    ...scope: unknown[]
  ): string | null {
    const { type, field } = ctx.sites[site];
    if (nodeType == null) {
      return raise(
        ctx,
        site,
        `Abstract type "${type}" must resolve to an Object type at runtime for field "${field}". Either the "${type}" type should provide a "resolveType" function or each possible type should provide an "isTypeOf" function.`,
        undefined,
        scope
      );
    }
    const concreteName =
      typeof nodeType === "string" ? nodeType : nodeType.name;
    if (!concreteName) {
      return raise(
        ctx,
        site,
        `Abstract type ${type} must resolve to an Object type at runtime for field ${field}. Either the ${type} type should provide a "resolveType" function or each possible types should provide an "isTypeOf" function.`,
        undefined,
        scope
      );
    }
    return concreteName;
  },

  /** A resolved type that is not a possible type of the abstract value. */
  typeError(
    ctx: ExecutionContext,
    nodeType: unknown,
    site: number,
    ...scope: unknown[]
  ): null {
    return raise(
      ctx,
      site,
      `Runtime Object type "${nodeType}" is not a possible type for "${ctx.sites[site].type}".`,
      undefined,
      scope
    );
  },

  callResolver(
    ctx: ExecutionContext,
    call: () => unknown,
    onSuccess: (result: unknown) => void,
    onError: (err: unknown, report: ReportError) => void
  ): void {
    let completing: true | undefined;
    try {
      const value = call();
      // Check resolver results here so they have separate type feedback from list items.
      if (
        value != null &&
        typeof value === "object" &&
        typeof (value as Promise<unknown>).then === "function"
      ) {
        resolvePromise(ctx, value as Promise<unknown>, onSuccess, onError);
        return;
      }
      completing = true;
      onSuccess(value);
    } catch (err) {
      onError(err, completing ? completionError : fieldError);
    }
  },

  finalizeResult(ctx: ExecutionContext): Promise<unknown> | undefined {
    if (ctx.promiseCounter > 0) {
      return new Promise((resolve) => {
        ctx.resolve = resolve;
      });
    }
    return undefined;
  }
};

export type JitRuntime = typeof jitRuntime;
