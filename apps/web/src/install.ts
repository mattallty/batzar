/**
 * The answer of `/install.sh` and `/install.ps1`: the install script of the CLI, as `apps/cli`
 * holds it when the website is built, in plain text so that a browser shows it before anyone pipes
 * it into a shell.
 */
export function installScript(script: string): Response {
  return new Response(script, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      // A release of the website brings a new script: an hour is enough for it to reach everyone.
      "Cache-Control": "public, max-age=3600",
    },
  });
}
