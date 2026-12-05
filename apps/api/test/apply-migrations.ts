import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// The D1 migrations, applied as `pnpm --filter @batzar/api migrate` applies them.
await applyD1Migrations(env.ACCOUNTS_EU, env.ACCOUNT_MIGRATIONS);
await applyD1Migrations(env.ACCOUNTS_US, env.ACCOUNT_MIGRATIONS);
await applyD1Migrations(env.DIRECTORY, env.DIRECTORY_MIGRATIONS);
