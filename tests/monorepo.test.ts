import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";

const Manifest = z.object({
  name: z.string().optional(),
  private: z.boolean().optional(),
  license: z.string().optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});
type Manifest = z.infer<typeof Manifest>;

interface MonorepoPackage {
  dir: string;
  label: string;
  manifest: Manifest;
}

const root = join(import.meta.dirname, "..");

// ADR-0004: the server and the website are under the AGPL, everything else under Apache-2.0.
const agplDirectories = new Set(["apps/api", "apps/web"]);

function readManifest(path: string): Manifest {
  return Manifest.parse(JSON.parse(readFileSync(join(path, "package.json"), "utf8")));
}

function listPackages(): Array<MonorepoPackage> {
  const listed = z.array(z.object({ path: z.string() })).parse(
    JSON.parse(
      execFileSync("pnpm", ["ls", "--recursive", "--depth", "-1", "--json"], {
        cwd: root,
        encoding: "utf8",
      }),
    ),
  );
  return listed.map(({ path }) => {
    const dir = relative(root, path);
    return { dir, label: dir === "" ? "the root" : dir, manifest: readManifest(path) };
  });
}

const packages = listPackages();
const members = packages.filter(({ dir }) => dir !== "");

function isInside(dir: string, parent: string): boolean {
  return parent === "" || dir.startsWith(`${parent}/`);
}

function holdsTypeScript({ dir }: MonorepoPackage): boolean {
  const nested = members
    .filter((other) => other.dir !== dir && isInside(other.dir, dir))
    .map((other) => `${relative(dir, other.dir)}/**`);
  const files = globSync("**/*.{ts,tsx,mts,cts}", {
    cwd: join(root, dir),
    exclude: ["**/node_modules/**", ...nested],
  });
  return files.length > 0;
}

describe("the monorepo", () => {
  test("has a package for the API Worker, the website, the CLI and the OpenAPI document", () => {
    expect(members.map(({ dir }) => dir)).toEqual(
      expect.arrayContaining(["apps/api", "apps/web", "apps/cli", "packages/openapi"]),
    );
  });

  test("puts the files at its root under Apache-2.0, as ADR-0004 assigns", () => {
    expect(readManifest(root).license).toBe("Apache-2.0");
    expect(existsSync(join(root, "LICENSES", "Apache-2.0.txt"))).toBe(true);
  });
});

describe.each(members)("the package in $dir", ({ dir, manifest }) => {
  test("is private and named after its directory under @batzar", () => {
    expect(manifest.private).toBe(true);
    expect(manifest.name).toBe(`@batzar/${dir.split("/").at(-1)}`);
  });

  test("declares the licence ADR-0004 assigns and ships its text", () => {
    const licence = agplDirectories.has(dir) ? "AGPL-3.0-only" : "Apache-2.0";
    expect(manifest.license).toBe(licence);
    const shipped = join(root, dir, "LICENSE");
    expect(existsSync(shipped), `${dir}/LICENSE is missing`).toBe(true);
    expect(readFileSync(shipped, "utf8")).toBe(
      readFileSync(join(root, "LICENSES", `${licence}.txt`), "utf8"),
    );
  });
});

describe.each(packages.filter(holdsTypeScript))("the TypeScript in $label", ({ dir, manifest }) => {
  test("is type-checked a second time by tsc, as ADR-0010 requires", () => {
    expect(existsSync(join(root, dir, "tsconfig.json"))).toBe(true);
    expect(manifest.scripts?.typecheck).toMatch(/\btsc --noEmit\b/);
  });

  test("is checked with TypeScript 7 from the pnpm catalog", () => {
    // The default catalog, or a named one where ADR-0010 records why a package needs it.
    expect(manifest.devDependencies?.typescript).toMatch(/^catalog:/);
    const installed = z
      .object({ version: z.string() })
      .parse(
        JSON.parse(
          readFileSync(join(root, dir, "node_modules", "typescript", "package.json"), "utf8"),
        ),
      );
    expect(installed.version).toMatch(/^7\./);
  });
});
