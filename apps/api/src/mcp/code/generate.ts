/**
 * The generated part of code mode (ADR-0017): the catalogue of the API's operations, made from the
 * committed OpenAPI document, which `search` reads and `execute` calls. `codeCatalogueSource`
 * writes it as a module, `scripts/emit-openapi.ts` commits it beside the document, and a test fails
 * when the two differ, as the CLI's check does for its own generated part (ADR-0003).
 *
 * Each operation becomes a function of the `batzar` object the code receives: it takes one object
 * of arguments, its path and query parameters by name, its request body as `body` and an
 * `idempotency_key` for a write, and resolves to the operation's answer.
 */

import { z } from "@hono/zod-openapi";

/** An operation of the API, as code mode calls it and `search` shows it. */
export interface CodeOperation {
  /** The operationId: the name of the function. */
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly summary: string;
  readonly description: string;
  readonly tags: ReadonlyArray<string>;
  readonly pathParams: ReadonlyArray<string>;
  readonly queryParams: ReadonlyArray<string>;
  readonly body: "required" | "optional" | "none";
  /** Whether the operation writes, and so takes an `idempotency_key`. */
  readonly write: boolean;
  /** Whether the operation acts in a Session: all but `session_open`. */
  readonly session: boolean;
  /** The TypeScript declaration of the function, with its documentation. */
  readonly signature: string;
  /** The types the signature names, and those they name, in order. */
  readonly types: ReadonlyArray<string>;
}

/** The catalogue: every operation an Agent may call, and the declaration of every named type. */
export interface CodeCatalogue {
  readonly operations: ReadonlyArray<CodeOperation>;
  readonly types: Readonly<Record<string, string>>;
}

/** A value of the OpenAPI document, parsed as JSON at its boundary. */
const Json = z.json();
type Json = z.infer<typeof Json>;
type JsonObject = { readonly [key: string]: Json };

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectAt(value: Json | undefined, key: string): JsonObject {
  const found = isObject(value) ? value[key] : undefined;
  return isObject(found) ? found : {};
}

function stringAt(value: Json | undefined, key: string): string | undefined {
  const found = isObject(value) ? value[key] : undefined;
  return typeof found === "string" ? found : undefined;
}

function arrayAt(value: Json | undefined, key: string): ReadonlyArray<Json> {
  const found = isObject(value) ? value[key] : undefined;
  return Array.isArray(found) ? found : [];
}

const componentRef = /^#\/components\/schemas\/(\w+)$/;

/** `text` as one line of a JSDoc comment. */
function oneLine(text: string): string {
  return text
    .replaceAll(/\s+/g, " ")
    .replaceAll("*/", String.raw`*\/`)
    .trim();
}

/** A property name as TypeScript writes it. */
function key(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
}

/** The TypeScript type of `schema`, indented by `indent`, with the names it refers to in `refs`. */
function typeOf(schema: Json | undefined, indent: string, refs: Set<string>): string {
  if (!isObject(schema)) {
    return "unknown";
  }
  const nullable = schema["nullable"] === true;
  const type = baseTypeOf(schema, indent, refs);
  return nullable && type !== "unknown" ? `${type} | null` : type;
}

function baseTypeOf(schema: JsonObject, indent: string, refs: Set<string>): string {
  const ref = stringAt(schema, "$ref");
  if (ref !== undefined) {
    const name = componentRef.exec(ref)?.[1];
    if (name === undefined) {
      return "unknown";
    }
    refs.add(name);
    return name;
  }
  for (const [combinator, joiner] of [
    ["allOf", " & "],
    ["oneOf", " | "],
    ["anyOf", " | "],
  ] as const) {
    const parts = arrayAt(schema, combinator);
    if (parts.length > 0) {
      const types = parts.map((part) => typeOf(part, indent, refs));
      return types.length === 1 ? (types[0] ?? "unknown") : `(${types.join(joiner)})`;
    }
  }
  const values = arrayAt(schema, "enum");
  if (values.length > 0) {
    return values.map((value) => JSON.stringify(value)).join(" | ");
  }
  switch (stringAt(schema, "type")) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "array":
      return `Array<${typeOf(schema["items"], indent, refs)}>`;
    case "object":
      return objectType(schema, indent, refs);
    default:
      return isObject(schema["properties"]) ? objectType(schema, indent, refs) : "unknown";
  }
}

function objectType(schema: JsonObject, indent: string, refs: Set<string>): string {
  const properties = objectAt(schema, "properties");
  const names = Object.keys(properties);
  if (names.length === 0) {
    const additional = schema["additionalProperties"];
    return isObject(additional)
      ? `Record<string, ${typeOf(additional, indent, refs)}>`
      : "Record<string, unknown>";
  }
  const required = new Set(arrayAt(schema, "required").filter((each) => typeof each === "string"));
  const inner = `${indent}  `;
  const lines = names.map((name) => {
    const property = properties[name];
    const description = stringAt(property, "description");
    const doc = description === undefined ? "" : `${inner}/** ${oneLine(description)} */\n`;
    const optional = required.has(name) ? "" : "?";
    return `${doc}${inner}${key(name)}${optional}: ${typeOf(property, inner, refs)};`;
  });
  return `{\n${lines.join("\n")}\n${indent}}`;
}

/** The declaration of the component `name`. */
function declaration(name: string, schema: Json | undefined, refs: Set<string>): string {
  const description = stringAt(schema, "description");
  const doc = description === undefined ? "" : `/** ${oneLine(description)} */\n`;
  return `${doc}type ${name} = ${typeOf(schema, "", refs)};`;
}

/** A parameter, its `$ref` followed. */
function parameterOf(parameter: Json, components: JsonObject): JsonObject {
  const ref = stringAt(parameter, "$ref");
  if (ref === undefined) {
    return isObject(parameter) ? parameter : {};
  }
  const name = /^#\/components\/parameters\/(\w+)$/.exec(ref)?.[1] ?? "";
  return objectAt(objectAt(components, "parameters"), name);
}

const idempotencyDoc =
  "A key of your choice, unique to this write: sent again with the same key and arguments, the write is done once.";

/** Whether an operation requires a bearer token: those an Agent calls. */
function forAgents(operation: JsonObject): boolean {
  return arrayAt(operation, "security").some((each) => isObject(each) && "bearer" in each);
}

function actsInSession(operation: JsonObject): boolean {
  return arrayAt(operation, "security").some((each) => isObject(each) && "session" in each);
}

function answerSchema(operation: JsonObject): Json | undefined {
  const responses = objectAt(operation, "responses");
  const success = Object.keys(responses).find((status) => /^2\d\d$/.test(status));
  if (success === undefined) {
    return undefined;
  }
  return objectAt(objectAt(objectAt(responses, success), "content"), "application/json")["schema"];
}

/** The catalogue of `document`, an OpenAPI 3.0 document of the API. */
export function codeCatalogue(input: unknown): CodeCatalogue {
  const document = Json.parse(input);
  const components = objectAt(document, "components");
  const schemas = objectAt(components, "schemas");
  const operations: Array<CodeOperation> = [];
  const named = new Set<string>();
  for (const [path, item] of Object.entries(objectAt(document, "paths"))) {
    for (const [method, value] of Object.entries(isObject(item) ? item : {})) {
      if (!isObject(value) || !forAgents(value)) {
        continue;
      }
      const id = stringAt(value, "operationId");
      if (id === undefined || !/^[a-z][a-z0-9_]*$/.test(id)) {
        throw new Error(
          `${method.toUpperCase()} ${path} has no operationId that names a function.`,
        );
      }
      const refs = new Set<string>();
      const parameters = arrayAt(value, "parameters").map((each) => parameterOf(each, components));
      const pathParams: Array<string> = [];
      const queryParams: Array<string> = [];
      const lines: Array<string> = [];
      for (const parameter of parameters) {
        const name = stringAt(parameter, "name") ?? "";
        const where = stringAt(parameter, "in");
        if (where !== "path" && where !== "query") {
          continue;
        }
        (where === "path" ? pathParams : queryParams).push(name);
        const description =
          stringAt(parameter, "description") ?? stringAt(parameter["schema"], "description");
        if (description !== undefined) {
          lines.push(`  /** ${oneLine(description)} */`);
        }
        const optional = parameter["required"] === true ? "" : "?";
        lines.push(`  ${key(name)}${optional}: ${typeOf(parameter["schema"], "  ", refs)};`);
      }
      const requestBody = objectAt(value, "requestBody");
      const bodySchema = objectAt(objectAt(requestBody, "content"), "application/json")["schema"];
      const body =
        bodySchema === undefined
          ? "none"
          : requestBody["required"] === true
            ? "required"
            : "optional";
      if (body !== "none") {
        lines.push(`  body${body === "required" ? "" : "?"}: ${typeOf(bodySchema, "  ", refs)};`);
      }
      const write = method !== "get";
      if (write) {
        lines.push(`  /** ${idempotencyDoc} */`, "  idempotency_key?: string;");
      }
      const summary = stringAt(value, "summary") ?? id;
      const description = stringAt(value, "description") ?? "";
      const answer = answerSchema(value);
      const result = answer === undefined ? "null" : typeOf(answer, "", refs);
      const required = pathParams.length > 0 || body === "required";
      const args =
        lines.length === 0 ? "" : `args${required ? "" : "?"}: {\n${lines.join("\n")}\n}`;
      const doc =
        description === "" ? oneLine(summary) : `${oneLine(summary)}: ${oneLine(description)}`;
      const signature = `/** ${doc} */\n${id}(${args}): Promise<${result}>;`;
      const types = closure(refs, schemas);
      for (const each of types) {
        named.add(each);
      }
      operations.push({
        id,
        method: method.toUpperCase(),
        path,
        summary,
        description,
        tags: arrayAt(value, "tags").filter((tag) => typeof tag === "string"),
        pathParams,
        queryParams,
        body,
        write,
        session: actsInSession(value),
        signature,
        types,
      });
    }
  }
  const types: Record<string, string> = {};
  for (const name of [...named].sort()) {
    types[name] = declaration(name, schemas[name] ?? {}, new Set());
  }
  return { operations, types };
}

/** `refs`, and every component they name, in the order they are first met. */
function closure(refs: ReadonlySet<string>, schemas: JsonObject): ReadonlyArray<string> {
  const seen: Array<string> = [];
  const queue = [...refs];
  while (queue.length > 0) {
    const name = queue.shift() ?? "";
    if (seen.includes(name)) {
      continue;
    }
    seen.push(name);
    const inner = new Set<string>();
    typeOf(schemas[name], "", inner);
    queue.push(...inner);
  }
  return seen;
}

/** The module that holds the catalogue of `document`, as committed. */
export function codeCatalogueSource(document: unknown): string {
  const catalogue = codeCatalogue(document);
  return [
    "// Generated from packages/openapi/openapi.json by `pnpm --filter @batzar/api openapi`. Do not edit:",
    "// a test fails when this file differs from what the document generates (ADR-0017).",
    'import type { CodeCatalogue } from "./generate.ts";',
    "",
    `export const catalogue: CodeCatalogue = ${JSON.stringify(catalogue, null, 2)};`,
    "",
  ].join("\n");
}
