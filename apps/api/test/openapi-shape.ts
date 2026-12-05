// The rules of ADR-0003 that a machine can check on the OpenAPI document,
// so that every operation stays within what the CLI generator accepts.

import { z } from "zod";

export type Json = null | boolean | number | string | Array<Json> | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** Parses a value read from JSON, such as the emitted document, at the boundary. */
export const Json: z.ZodType<Json> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(Json),
    z.record(z.string(), Json),
  ]),
);

const methods = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const operationIdForm = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolve(document: JsonObject, value: Json | undefined): Json | undefined {
  if (isObject(value) && typeof value.$ref === "string") {
    let target: Json | undefined = document;
    for (const segment of value.$ref.replace(/^#\//, "").split("/")) {
      target = isObject(target) ? target[segment] : undefined;
    }
    return resolve(document, target);
  }
  return value;
}

function* walk(value: Json, path: string): Generator<[string, JsonObject]> {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      yield* walk(item, `${path}/${index}`);
    }
  } else if (isObject(value)) {
    yield [path, value];
    for (const [key, item] of Object.entries(value)) {
      yield* walk(item, `${path}/${key}`);
    }
  }
}

function mediaTypes(content: Json | undefined): Array<string> {
  return isObject(content) ? Object.keys(content) : [];
}

function checkList(
  document: JsonObject,
  where: string,
  operation: JsonObject,
  violations: Array<string>,
): void {
  const parameters = Array.isArray(operation.parameters) ? operation.parameters : [];
  const queryNames = new Set(
    parameters
      .map((parameter) => resolve(document, parameter))
      .filter(
        (parameter): parameter is JsonObject => isObject(parameter) && parameter.in === "query",
      )
      .map((parameter) => parameter.name),
  );
  for (const name of ["page_token", "limit"]) {
    if (!queryNames.has(name)) {
      violations.push(`${where}: a list operation must take the query parameter ${name}`);
    }
  }
  const responses = isObject(operation.responses) ? operation.responses : {};
  const ok = resolve(document, responses["200"]);
  const content = isObject(ok) ? ok.content : undefined;
  const media = isObject(content) ? resolve(document, content["application/json"]) : undefined;
  const schema = isObject(media) ? resolve(document, media.schema) : undefined;
  const properties = isObject(schema) ? schema.properties : undefined;
  const items = isObject(properties) ? resolve(document, properties.items) : undefined;
  const nextPage = isObject(properties) ? resolve(document, properties.next_page) : undefined;
  const required = isObject(schema) && Array.isArray(schema.required) ? schema.required : [];
  if (
    !isObject(items) ||
    items.type !== "array" ||
    !isObject(nextPage) ||
    !required.includes("items") ||
    !required.includes("next_page")
  ) {
    violations.push(`${where}: a list operation must return {items, next_page} with both required`);
  }
}

/** Returns one line per rule of ADR-0003 that the document breaks; none when it fits. */
export function findShapeViolations(document: Json): Array<string> {
  if (!isObject(document)) {
    return ["the document is not a JSON object"];
  }
  const violations: Array<string> = [];

  if (typeof document.openapi !== "string" || !document.openapi.startsWith("3.0.")) {
    violations.push(`the document must be OpenAPI 3.0.x, not ${String(document.openapi)}`);
  }

  for (const [path, node] of walk(document, "#")) {
    if ("anyOf" in node) {
      violations.push(`${path}: anyOf is not allowed, use a discriminated oneOf`);
    }
  }

  const seen = new Map<string, string>();
  const paths = isObject(document.paths) ? document.paths : {};
  for (const [path, item] of Object.entries(paths)) {
    if (!path.startsWith("/v1/")) {
      violations.push(`${path}: paths are versioned under /v1`);
    }
    if (!isObject(item)) {
      continue;
    }
    for (const method of methods) {
      const operation = item[method];
      if (!isObject(operation)) {
        continue;
      }
      const where = `${method.toUpperCase()} ${path}`;

      const operationId = operation.operationId;
      if (typeof operationId !== "string") {
        violations.push(`${where}: every operation needs an operationId`);
      } else {
        if (!operationIdForm.test(operationId)) {
          violations.push(`${where}: operationId ${operationId} is not in resource_verb form`);
        }
        const other = seen.get(operationId);
        if (other !== undefined) {
          violations.push(`${where}: operationId ${operationId} is already used by ${other}`);
        }
        seen.set(operationId, where);
      }

      const body = resolve(document, operation.requestBody);
      for (const type of mediaTypes(isObject(body) ? body.content : undefined)) {
        if (type !== "application/json") {
          violations.push(
            `${where}: the request body is ${type}, only application/json is allowed`,
          );
        }
      }
      const responses = isObject(operation.responses) ? operation.responses : {};
      if ("default" in responses) {
        violations.push(
          `${where}: a default response is not allowed, declare errors as 4XX and 5XX`,
        );
      }
      for (const [status, response] of Object.entries(responses)) {
        const resolved = resolve(document, response);
        for (const type of mediaTypes(isObject(resolved) ? resolved.content : undefined)) {
          if (type !== "application/json") {
            violations.push(
              `${where}: response ${status} is ${type}, only application/json is allowed`,
            );
          }
        }
      }

      // A list operation is named resource_list, which is what the CLI generator turns into `resource list`.
      if (typeof operationId === "string" && operationId.endsWith("_list")) {
        checkList(document, where, operation, violations);
      }
    }
  }

  return violations;
}
