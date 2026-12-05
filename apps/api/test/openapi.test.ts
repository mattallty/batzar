import committed from "@batzar/openapi/openapi.json";
import { describe, expect, test } from "vite-plus/test";
import { openApiDocument, serializeOpenApiDocument } from "../src/openapi.ts";
import { findShapeViolations, Json } from "./openapi-shape.ts";
import type { JsonObject } from "./openapi-shape.ts";

const emitted = Json.parse(JSON.parse(serializeOpenApiDocument(openApiDocument())));

describe("the OpenAPI document", () => {
  test("committed in @batzar/openapi is what the routes emit", () => {
    // On failure, regenerate it: pnpm --filter @batzar/api openapi
    expect(committed).toStrictEqual(emitted);
  });

  test("is OpenAPI 3.0.x and describes GET /v1/health", () => {
    expect(emitted).toMatchObject({
      openapi: expect.stringMatching(/^3\.0\./),
      paths: { "/v1/health": { get: { operationId: "health_get" } } },
    });
  });

  test("fits the shape the CLI generator accepts (ADR-0003)", () => {
    expect(findShapeViolations(emitted)).toEqual([]);
  });
});

function documentWith(paths: JsonObject, components: JsonObject = {}): JsonObject {
  return { openapi: "3.0.3", info: { title: "t", version: "v1" }, paths, components };
}

describe("the ADR-0003 shape check", () => {
  const jsonOk = {
    description: "OK",
    content: { "application/json": { schema: { type: "object" } } },
  };
  const page = {
    type: "object",
    properties: {
      items: { type: "array", items: {} },
      next_page: { type: "string", nullable: true },
    },
    required: ["items", "next_page"],
  };
  const pageParameters = [
    { name: "page_token", in: "query", schema: { type: "string" } },
    { name: "limit", in: "query", schema: { type: "integer" } },
  ];

  test("accepts a list operation of the right shape", () => {
    const document = documentWith(
      {
        "/v1/projects": {
          get: {
            operationId: "project_list",
            parameters: pageParameters,
            responses: {
              200: {
                description: "OK",
                content: { "application/json": { schema: { $ref: "#/components/schemas/Page" } } },
              },
            },
          },
        },
      },
      { schemas: { Page: page } },
    );

    expect(findShapeViolations(document)).toEqual([]);
  });

  test("refuses OpenAPI 3.1", () => {
    expect(findShapeViolations({ ...documentWith({}), openapi: "3.1.0" })).toEqual([
      "the document must be OpenAPI 3.0.x, not 3.1.0",
    ]);
  });

  test("refuses a missing, duplicated or badly formed operationId", () => {
    const document = documentWith({
      "/v1/a": { get: { responses: { 200: jsonOk } } },
      "/v1/b": { get: { operationId: "getThing", responses: { 200: jsonOk } } },
      "/v1/c": {
        get: { operationId: "thing_get", responses: { 200: jsonOk } },
        put: { operationId: "thing_get", responses: { 200: jsonOk } },
      },
    });

    expect(findShapeViolations(document)).toEqual([
      "GET /v1/a: every operation needs an operationId",
      "GET /v1/b: operationId getThing is not in resource_verb form",
      "PUT /v1/c: operationId thing_get is already used by GET /v1/c",
    ]);
  });

  test("refuses multipart and other bodies that are not JSON", () => {
    const document = documentWith({
      "/v1/files": {
        post: {
          operationId: "file_upload",
          requestBody: { content: { "multipart/form-data": { schema: { type: "object" } } } },
          responses: { 200: { description: "OK", content: { "application/octet-stream": {} } } },
        },
      },
    });

    expect(findShapeViolations(document)).toEqual([
      "POST /v1/files: the request body is multipart/form-data, only application/json is allowed",
      "POST /v1/files: response 200 is application/octet-stream, only application/json is allowed",
    ]);
  });

  test("refuses anyOf anywhere in the document", () => {
    const document = documentWith(
      {},
      {
        schemas: { Either: { anyOf: [{ type: "string" }, { type: "number" }] } },
      },
    );

    expect(findShapeViolations(document)).toEqual([
      "#/components/schemas/Either: anyOf is not allowed, use a discriminated oneOf",
    ]);
  });

  test("refuses a list without paging parameters or the {items, next_page} shape", () => {
    const document = documentWith({
      "/v1/threads": { get: { operationId: "thread_list", responses: { 200: jsonOk } } },
    });

    expect(findShapeViolations(document)).toEqual([
      "GET /v1/threads: a list operation must take the query parameter page_token",
      "GET /v1/threads: a list operation must take the query parameter limit",
      "GET /v1/threads: a list operation must return {items, next_page} with both required",
    ]);
  });

  test("refuses a default response, which the generator reads as a second success", () => {
    const document = documentWith({
      "/v1/things": {
        get: { operationId: "thing_get", responses: { 200: jsonOk, default: jsonOk } },
      },
    });

    expect(findShapeViolations(document)).toEqual([
      "GET /v1/things: a default response is not allowed, declare errors as 4XX and 5XX",
    ]);
  });

  test("refuses a path outside /v1", () => {
    const document = documentWith({
      "/health": { get: { operationId: "health_get", responses: { 200: jsonOk } } },
    });

    expect(findShapeViolations(document)).toEqual(["/health: paths are versioned under /v1"]);
  });
});
