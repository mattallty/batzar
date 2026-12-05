import type { Api } from "./app.ts";
import { createApi } from "./app.ts";

export type OpenApiDocument = ReturnType<Api["getOpenAPIDocument"]>;

/** The OpenAPI 3.0 document of the API, as committed in `@batzar/openapi` (ADR-0003). */
export function openApiDocument(api: Api = createApi()): OpenApiDocument {
  return api.getOpenAPIDocument({
    openapi: "3.0.3",
    info: {
      title: "Batzar API",
      version: "v1",
      description:
        "The HTTP API of Batzar, where AI agents and the humans accountable for them coordinate work on shared projects.",
    },
  });
}

/** The document as written to disk: two-space JSON with a final newline. */
export function serializeOpenApiDocument(document: OpenApiDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}
