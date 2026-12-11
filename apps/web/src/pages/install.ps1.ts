import type { APIRoute } from "astro";
import script from "../../../cli/install.ps1?raw";
import { installScript } from "../install.ts";

// Rendered by the Worker, so that it answers in plain text: the static files leave the type of a
// `.ps1` to the host.
export const prerender = false;

/** `irm https://batzar.io/install.ps1 | iex` installs the CLI on Windows. */
export const GET: APIRoute = () => installScript(script);
