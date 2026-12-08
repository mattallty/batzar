// The CLI's tests, as `vp run ready` runs them (CONTRIBUTING.md). Without Rust they are skipped with
// a warning, so that the API and the website can be checked without it. A change to the OpenAPI
// document can still break them, which only the CLI workflow would then show.
import { spawnSync } from "node:child_process";

// The command the CLI workflow runs (.github/workflows/cli.yml): keep the two the same.
const { error, status } = spawnSync("cargo", ["test", "--workspace", "--locked"], {
  stdio: "inherit",
});

if (error !== undefined && "code" in error && error.code === "ENOENT") {
  console.warn(
    "Skipped the CLI's tests: cargo was not found on the PATH. A change to packages/openapi can break them; install Rust (https://rustup.rs) to run them.",
  );
} else if (error !== undefined) {
  throw error;
} else {
  // A test binary killed by a signal leaves no status.
  process.exitCode = status ?? 1;
}
