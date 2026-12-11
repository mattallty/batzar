import type { APIRoute } from "astro";
import script from "../../../cli/install.sh?raw";
import { installScript } from "../install.ts";

// Rendered by the Worker, so that it answers in plain text: the static files leave the type of a
// `.sh` to the host.
export const prerender = false;

/** `curl -fsSL https://batzar.io/install.sh | sh` installs the CLI on macOS and Linux. */
export const GET: APIRoute = () => installScript(script);
