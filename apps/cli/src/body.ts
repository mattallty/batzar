// The body of a write given whole with `--json-body`: its schema, which `--json-body-schema` prints,
// and the check that a file fits it before any request, so that a wrong file fails as a usage error.
import { InvalidValueError } from "./args.ts";
import { schemas } from "./generated/operations.ts";
import type { Schema } from "./operation.ts";
import { messageOf, parseJson } from "./output.ts";
import type { Json, JsonObject } from "./output.ts";

const COMPONENT = "#/components/schemas/";
const DEFINITION = "#/definitions/";

/** A schema, or a part of one, as JSON, its references made to its `definitions`; the components
 * named are added to `reached`. */
function rewrite(value: unknown, reached: Set<string>): Json {
  if (Array.isArray(value)) {
    return value.map((each: unknown) => rewrite(each, reached));
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (typeof value !== "object") {
    return null;
  }
  const copy: JsonObject = {};
  for (const [key, inner] of Object.entries(value)) {
    if (key === "$ref" && typeof inner === "string" && inner.startsWith(COMPONENT)) {
      const name = inner.slice(COMPONENT.length);
      reached.add(name);
      copy.$ref = DEFINITION + name;
    } else if (key !== "example") {
      copy[key] = rewrite(inner, reached);
    }
  }
  return copy;
}

/** The JSON schema of the component `name`, standing alone: the components it reaches are its
 * `definitions`. */
export function schemaOf(name: string): JsonObject {
  const root = schemas[name];
  if (root === undefined) {
    throw new Error(`no schema named ${name}`);
  }
  const reached = new Set<string>();
  const rewritten = rewrite(root, reached);
  const definitions = new Map<string, Json>();
  const queue = [...reached];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (definitions.has(next)) {
      continue;
    }
    const before = new Set(reached);
    definitions.set(next, rewrite(schemas[next] ?? {}, reached));
    for (const added of reached) {
      if (!before.has(added)) {
        queue.push(added);
      }
    }
  }
  const schema: JsonObject = {};
  schema.$schema = "http://json-schema.org/draft-07/schema#";
  schema.title = name;
  if (typeof rewritten === "object" && rewritten !== null && !Array.isArray(rewritten)) {
    Object.assign(schema, rewritten);
  }
  if (definitions.size > 0) {
    schema.definitions = Object.fromEntries(
      [...definitions.keys()].sort().map((key) => [key, definitions.get(key) ?? null]),
    );
  }
  return schema;
}

/** What a JSON value is, as serde names it in an error. */
function unexpected(value: Json): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean") {
    return `boolean \`${value}\``;
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? `integer \`${value}\`` : `floating point \`${value}\``;
  }
  if (typeof value === "string") {
    return `string ${JSON.stringify(value)}`;
  }
  if (Array.isArray(value)) {
    return "sequence";
  }
  return "map";
}

function expected(schema: Schema): string {
  switch (schema.type) {
    case "string":
      return "a string";
    case "boolean":
      return "a boolean";
    case "integer":
      return "an integer";
    case "number":
      return "a number";
    case "array":
      return "a sequence";
    case "object":
      return "a map";
    default:
      return "a value";
  }
}

/** Why `value` does not fit `schema`, as serde would say it, or `undefined` when it fits. */
function misfit(value: Json, schema: Schema): string | undefined {
  const name = schema.$ref?.startsWith(COMPONENT) ? schema.$ref.slice(COMPONENT.length) : undefined;
  if (name !== undefined) {
    const target = schemas[name];
    return target === undefined ? undefined : misfit(value, target);
  }
  if (value === null && schema.nullable === true) {
    return undefined;
  }
  if (schema.oneOf !== undefined) {
    return schema.oneOf.some((each) => misfit(value, each) === undefined)
      ? undefined
      : "data did not match any variant of untagged enum";
  }
  if (schema.allOf !== undefined) {
    for (const each of schema.allOf) {
      const found = misfit(value, each);
      if (found !== undefined) {
        return found;
      }
    }
  }
  if (schema.enum !== undefined) {
    if (typeof value === "string" && !schema.enum.includes(value)) {
      const values = schema.enum.map((each) => `\`${String(each)}\``);
      return `unknown variant \`${value}\`, expected ${values.length === 1 ? values[0] : `one of ${values.join(", ")}`}`;
    }
    if (typeof value !== "string") {
      return `invalid type: ${unexpected(value)}, expected a string`;
    }
    return undefined;
  }
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") {
        return `invalid type: ${unexpected(value)}, expected a string`;
      }
      const length = Array.from(value).length;
      if (schema.minLength !== undefined && length < schema.minLength) {
        return `shorter than ${schema.minLength} characters`;
      }
      if (schema.maxLength !== undefined && length > schema.maxLength) {
        return `longer than ${schema.maxLength} characters`;
      }
      if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) {
        return `doesn't match pattern "${schema.pattern}"`;
      }
      return undefined;
    }
    case "boolean":
      return typeof value === "boolean"
        ? undefined
        : `invalid type: ${unexpected(value)}, expected a boolean`;
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
        ? undefined
        : `invalid type: ${unexpected(value)}, expected ${expected(schema)}`;
    case "number":
      return typeof value === "number"
        ? undefined
        : `invalid type: ${unexpected(value)}, expected a number`;
    case "array": {
      if (!Array.isArray(value)) {
        return `invalid type: ${unexpected(value)}, expected a sequence`;
      }
      for (const item of value) {
        const found = schema.items === undefined ? undefined : misfit(item, schema.items);
        if (found !== undefined) {
          return found;
        }
      }
      return undefined;
    }
    case "object": {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return `invalid type: ${unexpected(value)}, expected struct`;
      }
      for (const [key, property] of Object.entries(schema.properties ?? {})) {
        const field = value[key];
        if (field === undefined) {
          continue;
        }
        if (field === null && !(schema.required ?? []).includes(key)) {
          continue;
        }
        const found = misfit(field, property);
        if (found !== undefined) {
          return found;
        }
      }
      for (const required of schema.required ?? []) {
        if (!(required in value)) {
          return `missing field \`${required}\``;
        }
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** Reads `text` as the body `name`: the value, or the reason it does not fit. */
export function readBody(
  text: string,
  name: string,
): { readonly body: Json } | { readonly reason: string } {
  let value: Json;
  try {
    value = parseJson(text);
  } catch (error) {
    return { reason: messageOf(error) };
  }
  const reason = misfit(value, { $ref: COMPONENT + name });
  return reason === undefined ? { body: value } : { reason };
}

/** Why a value given to a flag does not fit its constraints, as the generated types said it. */
export function checkString(
  value: string,
  kind: { minLength?: number; maxLength?: number; pattern?: string },
): string {
  const length = Array.from(value).length;
  if (kind.minLength !== undefined && length < kind.minLength) {
    throw new InvalidValueError(`shorter than ${kind.minLength} characters`);
  }
  if (kind.maxLength !== undefined && length > kind.maxLength) {
    throw new InvalidValueError(`longer than ${kind.maxLength} characters`);
  }
  if (kind.pattern !== undefined && !new RegExp(kind.pattern, "u").test(value)) {
    throw new InvalidValueError(`doesn't match pattern "${kind.pattern}"`);
  }
  return value;
}
