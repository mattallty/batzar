// Run before `wrangler deploy` of the website (docs/deployment.md). Without `CLOUDFLARE_ENV`,
// Wrangler would act on the top level of wrangler.jsonc, which is the local Worker, and deploy a
// second Worker beside production's.
const environments = ["production"];
const chosen = process.env.CLOUDFLARE_ENV ?? "";

if (!environments.includes(chosen)) {
  console.error(
    `Set CLOUDFLARE_ENV to ${environments.join(" or ")}${chosen === "" ? "" : `, not "${chosen}"`}. Deployments run from the Deploy workflow.`,
  );
  process.exitCode = 1;
}
