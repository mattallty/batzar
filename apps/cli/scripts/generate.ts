// Writes `src/generated/operations.ts` from the committed OpenAPI document (ADR-0003): one entry per
// operation, with the flags of its command, and the schemas of the request bodies.
//
//   node scripts/generate.ts           regenerates the file
//   node scripts/generate.ts --check   fails when the file differs from what the document generates
//
// A flag comes from each parameter of the path, the query and the `idempotency-key` header, and from
// each scalar property of the body: a string, a boolean, an integer or an enum. A list or an object of
// the body is left to `--json-body`; `--to` and `--link` are written by hand (src/addressing.ts).
//
// Responses are not described here: the CLI prints the body the API sent, so a value newer than
// this CLI, such as a new type of Message, shows as it was sent.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { GeneratedFlag, Operation, Schema, ValueKind } from "../src/operation.ts";

const documentPath = fileURLToPath(
  new URL("../../../packages/openapi/openapi.json", import.meta.url),
);
const outputPath = fileURLToPath(new URL("../src/generated/operations.ts", import.meta.url));
const skillPath = fileURLToPath(new URL("../skills/batzar/SKILL.md", import.meta.url));
const skillOutputPath = fileURLToPath(new URL("../src/generated/skill.ts", import.meta.url));

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
type Method = (typeof METHODS)[number];

/** Each method as an operation names it. */
const METHOD_NAMES = {
  get: "GET",
  post: "POST",
  put: "PUT",
  patch: "PATCH",
  delete: "DELETE",
} as const satisfies Record<Method, Operation["method"]>;

const LOCATIONS: ReadonlySet<string> = new Set(["path", "query", "header", "body"]);
const COMPONENT = "#/components/schemas/";

interface Parameter {
  readonly name: string;
  readonly in: string;
  readonly required?: boolean;
  readonly description?: string;
  readonly schema: Schema;
}

interface OperationObject {
  readonly operationId?: string;
  readonly summary?: string;
  readonly description?: string;
  readonly parameters?: ReadonlyArray<Parameter>;
  readonly requestBody?: { readonly content?: Record<string, { readonly schema?: Schema }> };
  readonly responses?: Record<
    string,
    { readonly content?: Record<string, { readonly schema?: Schema }> }
  >;
}

interface Document {
  readonly paths: Record<string, Record<string, OperationObject>>;
  readonly components: { readonly schemas: Record<string, Schema> };
}

/** Whether a parameter is in a place a flag can fill. */
function isLocation(location: string): location is GeneratedFlag["in"] {
  return LOCATIONS.has(location);
}

/** Whether a parsed document has the parts this script reads. */
function isDocument(value: unknown): value is Document {
  if (typeof value !== "object" || value === null || !("paths" in value)) {
    return false;
  }
  const components = "components" in value ? value.components : undefined;
  return (
    typeof value.paths === "object" &&
    value.paths !== null &&
    typeof components === "object" &&
    components !== null &&
    "schemas" in components &&
    typeof components.schemas === "object" &&
    components.schemas !== null
  );
}

function refName(schema: Schema | undefined): string | undefined {
  return schema?.$ref?.startsWith(COMPONENT) ? schema.$ref.slice(COMPONENT.length) : undefined;
}

/** The kind of a flag's value, or `undefined` when the schema is not a scalar a flag can carry. A
 * constraint the schema leaves out stays undefined, which the generated JSON leaves out. */
function valueKind(document: Document, schema: Schema): ValueKind | undefined {
  const name = refName(schema);
  if (name !== undefined) {
    const target = document.components.schemas[name];
    return target === undefined ? undefined : valueKind(document, target);
  }
  if (schema.enum !== undefined && schema.enum.every((value) => typeof value === "string")) {
    return { type: "enum", values: schema.enum };
  }
  switch (schema.type) {
    case "string":
      return {
        type: "string",
        minLength: schema.minLength,
        maxLength: schema.maxLength,
        pattern: schema.pattern,
      };
    case "boolean":
      return { type: "boolean" };
    case "integer":
      return { type: "integer", minimum: schema.minimum };
    default:
      return undefined;
  }
}

function kebab(name: string): string {
  return name.replaceAll("_", "-");
}

function operationOf(
  document: Document,
  method: Method,
  path: string,
  operation: OperationObject,
): Operation {
  const id = operation.operationId;
  if (id === undefined || !id.includes("_")) {
    throw new Error(
      `${method.toUpperCase()} ${path} needs an operationId in resource_verb form (ADR-0003)`,
    );
  }
  const flags: Array<GeneratedFlag> = [];
  for (const parameter of operation.parameters ?? []) {
    if (parameter.in === "header" && parameter.name !== "idempotency-key") {
      continue;
    }
    const value = valueKind(document, parameter.schema);
    if (value === undefined) {
      throw new Error(`${id}: the parameter ${parameter.name} is not a scalar a flag can carry`);
    }
    if (!isLocation(parameter.in)) {
      throw new Error(`${id}: the parameter ${parameter.name} is in ${parameter.in}`);
    }
    flags.push({
      flag: kebab(parameter.name),
      name: parameter.name,
      in: parameter.in,
      required: parameter.required === true,
      value,
      help: parameter.description ?? parameter.schema.description,
    });
  }
  const bodySchema = operation.requestBody?.content?.["application/json"]?.schema;
  const body = refName(bodySchema);
  if (bodySchema !== undefined && body === undefined) {
    throw new Error(`${id}: the request body must be a component, so that its schema has a name`);
  }
  if (body !== undefined) {
    const schema = document.components.schemas[body];
    const required = new Set(schema?.required ?? []);
    for (const [name, property] of Object.entries(schema?.properties ?? {})) {
      const value = valueKind(document, property);
      if (value === undefined) {
        continue;
      }
      flags.push({
        flag: kebab(name),
        name,
        in: "body",
        required: required.has(name) ? "unless-json-body" : false,
        value,
        help:
          property.description ?? document.components.schemas[refName(property) ?? ""]?.description,
      });
    }
  }
  flags.sort((a, b) => (a.flag < b.flag ? -1 : a.flag > b.flag ? 1 : 0));
  // The query is sent in the order of the document.
  const query = (operation.parameters ?? [])
    .filter((parameter) => parameter.in === "query")
    .map((parameter) => parameter.name);
  const success = Object.entries(operation.responses ?? {}).find(([status]) =>
    /^2\d\d$/.test(status),
  );
  const response = refName(success?.[1].content?.["application/json"]?.schema);
  const about = [operation.summary, operation.description]
    .filter((part) => part !== undefined)
    .join("\n\n");
  // The generated JSON leaves out `body` and `response` when they are undefined.
  return { id, method: METHOD_NAMES[method], path, about, flags, query, body, response };
}

/** The components a request body reaches, at any depth. */
function reachable(document: Document, roots: ReadonlyArray<string>): Record<string, Schema> {
  const found = new Map<string, Schema>();
  const visit = (schema: unknown): void => {
    if (schema === null || typeof schema !== "object") {
      return;
    }
    if (Array.isArray(schema)) {
      schema.forEach(visit);
      return;
    }
    const name = refName(schema);
    if (name !== undefined && !found.has(name)) {
      const target = document.components.schemas[name];
      if (target === undefined) {
        throw new Error(`${name} is referenced but not defined`);
      }
      found.set(name, target);
      visit(target);
    }
    Object.values(schema).forEach(visit);
  };
  roots.forEach((root) => visit({ $ref: COMPONENT + root }));
  return Object.fromEntries([...found].sort(([a], [b]) => (a < b ? -1 : 1)));
}

export function generate(documentText: string): string {
  const document: unknown = JSON.parse(documentText);
  if (!isDocument(document)) {
    throw new Error("the OpenAPI document has no paths or no component schemas");
  }
  const operations: Array<Operation> = [];
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of METHODS) {
      const operation = item[method];
      if (operation !== undefined) {
        operations.push(operationOf(document, method, path, operation));
      }
    }
  }
  const bodies = [
    ...new Set(
      operations.flatMap((operation) => (operation.body === undefined ? [] : [operation.body])),
    ),
  ];
  const schemas = reachable(document, bodies);
  return [
    "// @generated by `node scripts/generate.ts` from packages/openapi/openapi.json.",
    "// Do not edit: change the API, regenerate the document, then run the script again.",
    'import type { Operation, Schema } from "../operation.ts";',
    "",
    `export const operations: readonly Operation[] = ${JSON.stringify(operations, null, 2)};`,
    "",
    "/** The schemas of the request bodies, and of what they reach. */",
    `export const schemas: Readonly<Record<string, Schema>> = ${JSON.stringify(schemas, null, 2)};`,
    "",
  ].join("\n");
}

/** The skill file as a module, so that the executable carries it and Node.js reads it alike. */
export function generateSkill(skill: string): string {
  return [
    "// @generated by `node scripts/generate.ts` from skills/batzar/SKILL.md.",
    "// Do not edit: change the skill file, then run the script again.",
    "",
    `export const SKILL = ${JSON.stringify(skill)};`,
    "",
  ].join("\n");
}

if (import.meta.main) {
  const outputs: Array<[string, string, string]> = [
    [outputPath, generate(readFileSync(documentPath, "utf8")), "packages/openapi/openapi.json"],
    [skillOutputPath, generateSkill(readFileSync(skillPath, "utf8")), "skills/batzar/SKILL.md"],
  ];
  for (const [path, generated, source] of outputs) {
    if (process.argv.includes("--check")) {
      let current = "";
      try {
        current = readFileSync(path, "utf8");
      } catch {
        // A missing file differs.
      }
      if (current !== generated) {
        console.error(
          `${path} differs from what ${source} generates: run \`pnpm --filter @batzar/cli generate\`.`,
        );
        process.exitCode = 1;
      }
    } else {
      writeFileSync(path, generated);
    }
  }
}
