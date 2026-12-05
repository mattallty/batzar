import { DurableObject } from "cloudflare:workers";
import { migrate, projectMigrations } from "./migrations.ts";

/** What a probe of a Project object returns: where the object runs and the schema it reached. */
export interface ProjectObjectProbe {
  /** The jurisdiction the object was created in, such as `eu`. */
  jurisdiction: string | undefined;
  schemaVersion: number;
}

/**
 * The Project object: everything inside one Project lives in one SQLite-backed Durable
 * Object, created in the jurisdiction of the Project's Region (ADR-0002). Reach it through
 * `regional()` in `src/regions.ts`, never through the binding.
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
}
