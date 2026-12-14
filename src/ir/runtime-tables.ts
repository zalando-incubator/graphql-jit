import type { FieldId, Loc } from "./plan.js";
import type { ResponseKey, TypeName } from "./plan.js";

export type ErrorDest = "errors" | "nullErrors";

/** Error destination, message data and relative response path for a completion. */
export type Site = {
  dest: ErrorDest;
  locations: Loc[];
  path: (ResponseKey | number)[];
  base?: true;
  field: string;
  type?: TypeName;
  message?: string;
};

type Binding =
  | { table: "resolvers"; key: string; field: FieldId }
  | { table: "resolveInfos"; key: string; field: FieldId }
  | { table: "literals"; key: string; field: FieldId; index: number }
  | { table: "literals"; key: "nullsResponse" }
  | {
      table: "serializers" | "typeResolvers" | "isTypeOfs";
      key: string;
      type: TypeName;
    };

/** Bindings are an ordered write log, resolved against the planner environment. */
export type RuntimeTables = { sites: Site[]; bindings: Binding[] };
