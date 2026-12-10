import { createRoute, z } from "@hono/zod-openapi";
import { errorResponses, regionUnavailable } from "../errors.ts";
import type { ApiError } from "../errors.ts";
import type { Api } from "../app.ts";
import { regions } from "../regions.ts";
import type { HealthStore, PartStatus } from "../stores.ts";

/** How long a probe may take before its part counts as not answering. */
const probeTimeoutMs = 5000;

/**
 * How long a report is reused. The operation needs no authentication and each report queries the
 * database, so callers share one report for a few seconds.
 */
const reportTtlMs = 10_000;

const RegionHealth = z
  .object({
    account_store: z.literal("ok").openapi({
      description: "The account store of the Region answers a trivial query.",
    }),
    project_object: z.literal("ok").openapi({
      description: "The store of the Region's Projects answers a trivial query.",
    }),
  })
  .openapi("RegionHealth");

const Health = z
  .object({
    status: z
      .literal("ok")
      .openapi({ description: "Always `ok`: the API and every Region answer." }),
    regions: z
      .object({ eu: RegionHealth, us: RegionHealth })
      .openapi({ description: "Each Region, EU and US, and the parts of it that answer." }),
  })
  .openapi("Health");

type Health = z.infer<typeof Health>;

export const healthGet = createRoute({
  method: "get",
  path: "/v1/health",
  operationId: "health_get",
  summary: "Check that the API and every Region answer",
  description:
    "Returns `ok` when the API is up and, in each Region, the account store and the store of its Projects answer a trivial query. When a part does not answer, it fails with the code `region_unavailable` and names the part. The answer may be up to ten seconds old. It needs no authentication.",
  tags: ["health"],
  responses: {
    200: {
      description: "The API and every Region answer.",
      content: { "application/json": { schema: Health } },
    },
    ...errorResponses,
  },
});

/** Whether `probe` answers true within `probeTimeoutMs`: a probe that throws does not answer. */
export async function answers(probe: () => Promise<boolean>): Promise<PartStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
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

type Report = { ok: true; health: Health } | { ok: false; error: ApiError };

async function report(store: HealthStore): Promise<Report> {
  const [eu, us] = await Promise.all([store.probe("eu"), store.probe("us")]);
  const probes = { eu, us };
  const failing = regions.flatMap((region) =>
    Object.entries(probes[region])
      .filter(([, status]) => status !== "ok")
      .map(([part]) => `${part} in ${region}`),
  );
  if (failing.length > 0) {
    return { ok: false, error: regionUnavailable(failing) };
  }
  const healthy = { account_store: "ok", project_object: "ok" } as const;
  return { ok: true, health: { status: "ok", regions: { eu: healthy, us: healthy } } };
}

export function registerHealth(api: Api): void {
  // One report per API instance, so per isolate once deployed, shared for `reportTtlMs`.
  let cached: { report: Promise<Report>; until: number } | undefined;

  api.openapi(healthGet, async (c) => {
    const now = Date.now();
    if (cached === undefined || cached.until <= now) {
      cached = { report: report(c.get("stores").health), until: now + reportTtlMs };
    }
    const result = await cached.report;
    if (!result.ok) {
      return c.json(result.error, 503);
    }
    return c.json(result.health, 200);
  });
}
