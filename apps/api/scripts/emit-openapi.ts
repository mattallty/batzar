// Regenerates the committed OpenAPI document from the routes: `pnpm --filter @batzar/api openapi`.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openApiDocument, serializeOpenApiDocument } from "../src/openapi.ts";

const target = fileURLToPath(import.meta.resolve("@batzar/openapi/openapi.json"));
writeFileSync(target, serializeOpenApiDocument(openApiDocument()));
console.log(`Wrote ${target}`);
