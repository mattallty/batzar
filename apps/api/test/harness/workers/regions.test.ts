import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test, vi } from "vite-plus/test";
import { projectMigrations } from "../../../src/project/migrations.ts";
import { isRegion, regional, regions } from "../../../src/regions.ts";
import type {
  ProjectNamespace,
  Region,
  RegionalBindings,
  RegionalNamespace,
} from "../../../src/regions.ts";
import { inJurisdiction, probeRegion } from "../../../src/routes/health.ts";

/** An identifier made in a jurisdiction, as a deployed namespace makes them. */
function id(jurisdiction: Region, name?: string): DurableObjectId {
  return {
    toString: () => `${jurisdiction}:${name ?? "unique"}`,
    equals: (other) => other.toString() === `${jurisdiction}:${name ?? "unique"}`,
    name,
    jurisdiction,
  };
}

/**
 * workerd throws on `jurisdiction()`, so the deployed placement is checked against a
 * namespace that stands in for Cloudflare's: it records the jurisdiction it was asked for
 * and makes identifiers in it, as a deployed namespace does. Its objects are local ones.
 */
function deployedNamespace<T extends Rpc.DurableObjectBranded | undefined>(
  local: DurableObjectNamespace<T>,
) {
  const jurisdiction = vi.fn((asked: Region): RegionalNamespace<T> => ({
    newUniqueId: () => id(asked),
    idFromName: (name) => id(asked, name),
    idFromString: (value) => id(asked, value),
    get: (_id, options) => local.getByName(asked, options),
    getByName: (name, options) => local.getByName(`${asked}:${name}`, options),
  }));
  return {
    newUniqueId: () => local.newUniqueId(),
    idFromName: (name: string) => local.idFromName(name),
    idFromString: (value: string) => local.idFromString(value),
    get: (value: DurableObjectId) => local.get(value),
    getByName: (name: string) => local.getByName(name),
    jurisdiction,
  };
}

function deployedBindings() {
  return {
    ACCOUNTS_EU: env.ACCOUNTS_EU,
    ACCOUNTS_US: env.ACCOUNTS_US,
    PROJECTS: deployedNamespace(env.PROJECTS),
    AGENTS: deployedNamespace(env.AGENTS),
    OWNERS: deployedNamespace(env.OWNERS),
  } satisfies RegionalBindings;
}

describe("regional storage, as deployed", () => {
  test.each(regions)("a Project object created for %s comes from the %s jurisdiction", (region) => {
    const bindings = deployedBindings();

    const id = regional(bindings, region).projects.newUniqueId();

    expect(bindings.PROJECTS.jurisdiction).toHaveBeenCalledExactlyOnceWith(region);
    expect(id.jurisdiction).toBe(region);
  });

  test.each(regions)("an Agent object for %s comes from the %s jurisdiction", (region) => {
    const bindings = deployedBindings();

    const id = regional(bindings, region).agents.idFromName("agt_01KBX00000000000000000000A");

    expect(bindings.AGENTS.jurisdiction).toHaveBeenCalledExactlyOnceWith(region);
    expect(id.jurisdiction).toBe(region);
  });

  test("an identifier whose Region is known reaches that Region's jurisdiction", () => {
    const bindings = deployedBindings();

    const { region, projects } = regional(bindings, {
      id: "prj_01KBX00000000000000000000A",
      region: "us",
    });

    expect(region).toBe("us");
    expect(projects.idFromName("anything").jurisdiction).toBe("us");
  });

  test("the health probe accepts a Project object only in the Region's jurisdiction", () => {
    expect(inJurisdiction({ region: "eu", placement: "jurisdiction" }, "eu")).toBe(true);
    expect(inJurisdiction({ region: "eu", placement: "jurisdiction" }, "us")).toBe(false);
    expect(inJurisdiction({ region: "us", placement: "jurisdiction" }, undefined)).toBe(false);
  });

  test("the health probe reports a Project object that runs outside any jurisdiction", async () => {
    // The stand-in's objects are local, so they report no jurisdiction.
    expect(await probeRegion(deployedBindings(), "eu")).toEqual({
      account_store: "ok",
      project_object: "unavailable",
    });
  });

  test("places objects for real once jurisdictions exist", () => {
    expect(regional(deployedBindings(), "eu").placement).toBe("jurisdiction");
  });
});

async function regionMarker(region: Region) {
  const { results } = await regional(env, region)
    .accounts.prepare("SELECT name FROM sqlite_master WHERE name = 'region_marker'")
    .all();
  return results;
}

describe("regional storage", () => {
  test("knows two Regions only", () => {
    expect(regions).toEqual(["eu", "us"]);
    expect(isRegion("ap")).toBe(false);
  });

  test("emulates jurisdictions under workerd only", () => {
    expect(regional(env, "eu").placement).toBe("emulated");

    const failing = {
      ...deployedBindings(),
      PROJECTS: {
        ...deployedBindings().PROJECTS,
        jurisdiction: (): ProjectNamespace => {
          throw new Error("jurisdiction unavailable");
        },
      },
    };
    expect(() => regional(failing, "eu")).toThrow("jurisdiction unavailable");
  });

  test("each Region has its own account store", async () => {
    await regional(env, "eu").accounts.exec("CREATE TABLE region_marker (region TEXT)");

    expect(await regionMarker("eu")).toHaveLength(1);
    expect(await regionMarker("us")).toHaveLength(0);
  });

  test("the same name reaches a different Project object in each Region", () => {
    const eu = regional(env, "eu").projects.idFromName("same");
    const us = regional(env, "us").projects.idFromName("same");

    expect(eu.equals(us)).toBe(false);
  });

  test("a Project object runs its migrations on first access", async () => {
    const stub = regional(env, "eu").projects.getByName("first-access");

    const migrationsTable = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = '_migrations'").toArray(),
    );

    expect(migrationsTable).toHaveLength(1);
    expect(await stub.probe()).toEqual({
      jurisdiction: undefined,
      schemaVersion: projectMigrations.length,
    });
  });
});

describe("the regional bindings", () => {
  const sources = import.meta.glob<string>("../../../src/**/*.ts", {
    query: "?raw",
    import: "default",
    eager: true,
  });

  test("are read by src/regions.ts only", () => {
    const readers = Object.entries(sources)
      .filter(([, source]) =>
        /\b(ACCOUNTS_EU|ACCOUNTS_US|PROJECTS|AGENTS|OWNERS)\b|\.jurisdiction\(/.test(source),
      )
      .map(([path]) => path);

    expect(readers).toEqual(["../../../src/regions.ts"]);
  });

  test("leave the Directory to src/directory.ts", () => {
    const readers = Object.entries(sources)
      .filter(([, source]) => /\bDIRECTORY\b/.test(source))
      .map(([path]) => path);

    expect(readers).toEqual(["../../../src/directory.ts"]);
  });
});
