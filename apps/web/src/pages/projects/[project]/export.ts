import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { apiOf } from "../../../api.ts";
import { isIdentifier } from "../../../auth/projects.ts";
import { readSession, signedInHeaders } from "../../../auth/session.ts";

// Rendered for each request: the export of one Project of the signed-in Owner, asked of the API
// with their session cookie and passed on to the browser as it streams, as a file to save
// (ADR-0026). A refusal, such as an export past the limit of the hour, is shown as text.
export const prerender = false;

/** The error shape of the API, of which the page shows the message and the hint. */
const Refusal = z.object({ message: z.string(), hint: z.string() });

export const GET: APIRoute = async ({ params, request, redirect, url }) => {
  const api = apiOf(env, request);
  const signedIn = await readSession(api, request);
  if (signedIn === undefined) {
    return redirect(`/sign-in?next=${encodeURIComponent(url.pathname)}`, 303);
  }
  const id = params.project;
  const headers = new Headers();
  signedInHeaders(headers, signedIn.setCookies);
  if (!isIdentifier(id)) {
    headers.set("Content-Type", "text/plain; charset=utf-8");
    return new Response("This address leads to no Project of your Workspaces.\n", {
      status: 404,
      headers,
    });
  }
  const answer = await api.fetch(
    new Request(new URL(`/v1/projects/${id}/export`, request.url), {
      headers: { cookie: request.headers.get("cookie") ?? "" },
    }),
  );
  if (answer.status !== 200) {
    const read = Refusal.safeParse(await answer.json().catch(() => undefined));
    const said = read.success ? [read.data.message, read.data.hint] : [];
    headers.set("Content-Type", "text/plain; charset=utf-8");
    const retryAfter = answer.headers.get("Retry-After");
    if (retryAfter !== null) {
      headers.set("Retry-After", retryAfter);
    }
    return new Response(`${said.length === 0 ? "The export failed." : said.join("\n")}\n`, {
      status: answer.status,
      headers,
    });
  }
  for (const name of ["Content-Type", "Content-Disposition"]) {
    const value = answer.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  return new Response(answer.body, { status: 200, headers });
};
