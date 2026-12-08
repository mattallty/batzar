// Regenerates the committed OpenAPI document from the routes, and the catalogue of code mode from
// the document (ADR-0018): `pnpm --filter @batzar/api openapi`.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { codeCatalogueSource } from "../src/mcp/code/generate.ts";
import { openApiDocument, serializeOpenApiDocument } from "../src/openapi.ts";

const target = fileURLToPath(import.meta.resolve("@batzar/openapi/openapi.json"));
const serialized = serializeOpenApiDocument(openApiDocument());
writeFileSync(target, serialized);
console.log(`Wrote ${target}`);

const catalogue = join(import.meta.dirname, "../src/mcp/code/catalogue.generated.ts");
writeFileSync(catalogue, codeCatalogueSource(JSON.parse(serialized) as unknown));
console.log(`Wrote ${catalogue}`);
