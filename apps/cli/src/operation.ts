// The shape of what `scripts/generate.ts` writes to `src/generated/operations.ts` from the OpenAPI
// document (ADR-0003): one entry per operation, with the flags its command takes.
import type { Json } from "./output.ts";

/** What a flag's value must be, as the OpenAPI document says it. */
export type ValueKind =
  | {
      readonly type: "string";
      readonly minLength?: number;
      readonly maxLength?: number;
      readonly pattern?: string;
    }
  | { readonly type: "boolean" }
  | { readonly type: "integer"; readonly minimum?: number }
  | { readonly type: "enum"; readonly values: ReadonlyArray<string> };

/** One flag of a generated command, from a parameter or a scalar property of the body. */
export interface GeneratedFlag {
  /** The flag, `--project-id`, without its dashes. */
  readonly flag: string;
  /** The name in the API: `project_id`. */
  readonly name: string;
  readonly in: "path" | "query" | "header" | "body";
  /** `true` always required, `"unless-json-body"` required unless the body comes from a file. */
  readonly required: boolean | "unless-json-body";
  readonly value: ValueKind;
  readonly help?: string;
}

/** One operation of the API, as its command needs it. */
export interface Operation {
  /** `resource_verb`: `task_close` becomes `batzar task close`. */
  readonly id: string;
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  /** The summary, a blank line and the description, as the OpenAPI document gives them. */
  readonly about: string;
  /** The flags, sorted by name. */
  readonly flags: ReadonlyArray<GeneratedFlag>;
  /** The names of the query parameters, in the order the query sends them. */
  readonly query: ReadonlyArray<string>;
  /** The component that describes the request body, if the operation takes one. */
  readonly body?: string;
  /** The component that describes the success response, if any. */
  readonly response?: string;
}

/** A JSON schema of the OpenAPI document, as the CLI reads it. */
export interface Schema {
  readonly $ref?: string;
  readonly type?: string;
  readonly enum?: ReadonlyArray<Json>;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: ReadonlyArray<string>;
  readonly items?: Schema;
  readonly oneOf?: ReadonlyArray<Schema>;
  readonly allOf?: ReadonlyArray<Schema>;
  readonly nullable?: boolean;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly format?: string;
  readonly description?: string;
  readonly default?: Json;
  readonly example?: Json;
  readonly additionalProperties?: boolean | Schema;
  readonly discriminator?: {
    readonly propertyName: string;
    readonly mapping?: Readonly<Record<string, string>>;
  };
}
