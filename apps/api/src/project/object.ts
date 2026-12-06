import { DurableObject } from "cloudflare:workers";
import { migrate, projectMigrations } from "./migrations.ts";

/** What a probe of a Project object returns: where the object runs and the schema it reached. */
export interface ProjectObjectProbe {
  /** The jurisdiction the object was created in, such as `eu`. */
  jurisdiction: string | undefined;
  schemaVersion: number;
}

/** A Project as its object holds it. Times are milliseconds since the epoch. */
export interface ProjectRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly slug: string;
  readonly name: string;
  readonly region: "eu" | "us";
  readonly visibility: "private";
  readonly createdAt: number;
  /** Owners and Agents, by identifier, in the order they became Maintainers. */
  readonly maintainers: ReadonlyArray<string>;
}

type ProjectRow = {
  id: string;
  workspace_id: string;
  slug: string;
  name: string;
  region: "eu" | "us";
  visibility: "private";
  created_at: number;
};

/**
 * The Project object: everything inside one Project lives in one SQLite-backed Durable
 * Object, created in the jurisdiction of the Project's Region (ADR-0002). Reach it through
 * `regional()` in `src/regions.ts`, never through the binding, and by the Project's identifier.
 */
export class ProjectObject extends DurableObject<Cloudflare.Env> {
  #schemaVersion = 0;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // Runs before any request reaches the object, on every start, so the schema is current on first access.
    void ctx.blockConcurrencyWhile(async () => {
      this.#schemaVersion = migrate(ctx.storage, projectMigrations);
    });
  }

  /** Answers the health operation without touching the Project's content. */
  probe(): ProjectObjectProbe {
    return { jurisdiction: this.ctx.id.jurisdiction, schemaVersion: this.#schemaVersion };
  }

  /**
   * Makes the Project this object holds, with its first Maintainers. Making it again with the
   * same identifier changes nothing; an object holds one Project only.
   */
  create(project: ProjectRecord): ProjectRecord {
    const { sql } = this.ctx.storage;
    this.ctx.storage.transactionSync(() => {
      const existing = this.read();
      if (existing !== undefined) {
        if (existing.id !== project.id) {
          throw new Error("This Project object already holds another Project.");
        }
        return;
      }
      sql.exec(
        "INSERT INTO project (singleton, id, workspace_id, slug, name, region, visibility, created_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?)",
        project.id,
        project.workspaceId,
        project.slug,
        project.name,
        project.region,
        project.visibility,
        project.createdAt,
      );
      for (const id of project.maintainers) {
        sql.exec("INSERT INTO maintainers (id, added_at) VALUES (?, ?)", id, project.createdAt);
      }
    });
    const made = this.read();
    if (made === undefined) {
      throw new Error("The Project was not made.");
    }
    return made;
  }

  /** The Project this object holds, if it was made. */
  read(): ProjectRecord | undefined {
    const { sql } = this.ctx.storage;
    const [row] = sql
      .exec<ProjectRow>(
        "SELECT id, workspace_id, slug, name, region, visibility, created_at FROM project",
      )
      .toArray();
    if (row === undefined) {
      return undefined;
    }
    const maintainers = sql
      .exec<{ id: string }>("SELECT id FROM maintainers ORDER BY added_at, rowid")
      .toArray()
      .map(({ id }) => id);
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      slug: row.slug,
      name: row.name,
      region: row.region,
      visibility: row.visibility,
      createdAt: row.created_at,
      maintainers,
    };
  }

  /** Forgets everything: what a creation that failed halfway undoes. */
  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
