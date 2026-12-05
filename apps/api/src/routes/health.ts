import { createRoute, z } from "@hono/zod-openapi";
import { errorResponse, regionUnavailable } from "../errors.ts";
import type { Api } from "../app.ts";
import { regional, regions } from "../regions.ts";
import type { Region, RegionalBindings } from "../regions.ts";

/** How long a probe may take before its part counts as not answering. */
const probeTimeoutMs = 5000;

/** The name of the Project object that each Region keeps for the health operation; it holds no Project. */
const probeObjectName = "health-probe";

const PartStatus = z.enum(["ok", "unavailable"]);

const RegionHealth = z
  .object({
    account_store: PartStatus.openapi({
      description: "Whether the account store of the Region answers a trivial query.",
    }),
    project_object: PartStatus.openapi({
      description: "Whether a Project object created in the Region's jurisdiction answers.",
    }),
  })
  .openapi("RegionHealth");

const Health = z
  .object({
    status: z
      .literal("ok")
      .openapi({ description: "Always `ok` when the API and every Region answer." }),
    regions: z
      .object({ eu: RegionHealth, us: RegionHealth })
      .openapi({ description: "Each Region, EU and US, and the parts of it that answer." }),
  })
  .openapi("Health");

type RegionHealth = z.infer<typeof RegionHealth>;

export const healthGet = createRoute({
  method: "get",
  path: "/v1/health",
  operationId: "health_get",
  summary: "Check that the API and every Region answer",
  description:
    "Returns `ok` when the API Worker is up and, in each Region, the account store answers a trivial query and a Project object created in the Region's jurisdiction answers. When a part does not answer, it fails with the code `region_unavailable`. It needs no authentication.",
  tags: ["health"],
  responses: {
    200: {
      description: "The API and every Region answer.",
      content: { "application/json": { schema: Health } },
    },
    default: errorResponse,
  },
});

async function answers(probe: () => Promise<boolean>): Promise<z.infer<typeof PartStatus>> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), probeTimeoutMs);
  });
  try {
    return (await Promise.race([probe(), timeout])) ? "ok" : "unavailable";
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether a Project object runs in the jurisdiction of its Region: one outside it would break
 * the residency promise (ADR-0001). Only deployed Workers have jurisdictions to check.
 */
export function inJurisdiction(
  bindings: Pick<RegionalBindings, "JURISDICTIONS">,
  region: Region,
  reported: string | undefined,
): boolean {
  return bindings.JURISDICTIONS === "emulated" || reported === region;
}

/** Probes the account store and a Project object of one Region. */
export async function probeRegion(
  bindings: RegionalBindings,
  region: Region,
): Promise<RegionHealth> {
  const storage = regional(bindings, region);
  const [accountStore, projectObject] = await Promise.all([
    answers(async () => {
      const row = await storage.accounts.prepare("SELECT 1 AS answer").first<{ answer: number }>();
      return row?.answer === 1;
    }),
    answers(async () => {
      const probe = await storage.projects.getByName(probeObjectName).probe();
      return inJurisdiction(bindings, region, probe.jurisdiction);
    }),
  ]);
  return { account_store: accountStore, project_object: projectObject };
}

export function registerHealth(api: Api): void {
  api.openapi(healthGet, async (c) => {
    const [eu, us] = await Promise.all([probeRegion(c.env, "eu"), probeRegion(c.env, "us")]);
    const report = { eu, us };
    const failing = regions.flatMap((region) =>
      Object.entries(report[region])
        .filter(([, status]) => status !== "ok")
        .map(([part]) => `${part} in ${region}`),
    );
    if (failing.length > 0) {
      return c.json(regionUnavailable(failing), 503);
    }
    return c.json({ status: "ok" as const, regions: report }, 200);
  });
}
