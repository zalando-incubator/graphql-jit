import type { SourceLocation } from "graphql";

import type { InputExpr, TypeName } from "./plan.js";

type Location = SourceLocation[];

export type CoercerProgram = {
  variables: VarPlan[];
  parsers: InputObjectParser[];
  dependencyCount: number;
};

export type VarPlan = {
  name: string;
  location: Location;
  ownKeyOnly: boolean;
  plan: InputPlan;
};

export type InputPlan = {
  nonNull: boolean;
  typeString: string;
  default?: DefaultPlan;
  value:
    | { kind: "builtin"; scalar: "ID" | "String" | "Boolean" | "Int" | "Float" }
    | { kind: "custom"; scalar: TypeName; parse: number }
    | { kind: "enum"; enum: TypeName; getValue: number }
    | { kind: "list"; item: InputPlan }
    | { kind: "object"; parser: number };
};

export type DefaultPlan =
  | { kind: "const"; value: InputExpr<number> }
  | { kind: "recoerce"; dep: number; message: string };

export type InputObjectParser = {
  type: TypeName;
  oneOf: boolean;
  fields: { name: string; plan: InputPlan }[];
};
