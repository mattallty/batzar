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

interface WorkspacePackage {
  dir: string;
  manifest: z.infer<typeof Manifest>;
}

const root = join(import.meta.dirname, "..");

// ADR-0004: the server and the website are under the AGPL, everything else under Apache-2.0.
const agplDirectories = new Set(["apps/api", "apps/web"]);

function readManifest(path: string): z.infer<typeof Manifest> {
  return Manifest.parse(JSON.parse(readFileSync(join(path, "package.json"), "utf8")));
}

function listWorkspace(): Array<WorkspacePackage> {
  const listed = z.array(z.object({ path: z.string() })).parse(
    JSON.parse(
      execFileSync("pnpm", ["ls", "--recursive", "--depth", "-1", "--json"], {
        cwd: root,
        encoding: "utf8",
      }),
    ),
  );
  return listed.map(({ path }) => ({ dir: relative(root, path), manifest: readManifest(path) }));
}

const workspace = listWorkspace();
const members = workspace.filter(({ dir }) => dir !== "");

function holdsTypeScript({ dir }: WorkspacePackage): boolean {
  const nested = members
    .filter((other) => other.dir !== dir && other.dir.startsWith(dir))
    .map((other) => `${relative(dir, other.dir)}/**`);
  const files = globSync("**/*.{ts,tsx,mts,cts}", {
    cwd: join(root, dir),
    exclude: ["**/node_modules/**", ...nested],
  });
  return files.length > 0;
}

describe("the workspace", () => {
  test("has a package for the API Worker, the website, the CLI and the OpenAPI document", () => {
    expect(members.map(({ dir }) => dir)).toEqual(
      expect.arrayContaining(["apps/api", "apps/web", "apps/cli", "packages/openapi"]),
    );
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

describe.each(workspace.filter(holdsTypeScript))(
  "the TypeScript in '$dir'",
  ({ dir, manifest }) => {
    test("is type-checked a second time by tsc, as ADR-0010 requires", () => {
      expect(existsSync(join(root, dir, "tsconfig.json"))).toBe(true);
      expect(manifest.scripts?.typecheck).toMatch(/\btsc --noEmit\b/);
    });

    test("is checked with TypeScript 7 from the workspace catalog", () => {
      expect(manifest.devDependencies?.typescript).toBe("catalog:");
      const installed = z
        .object({ version: z.string() })
        .parse(
          JSON.parse(
            readFileSync(join(root, dir, "node_modules", "typescript", "package.json"), "utf8"),
          ),
        );
      expect(installed.version).toMatch(/^7\./);
    });
  },
);
