// The file of the server's settings that a deploy writes (scripts/server-bundle.ts), and that the
// server reads through ENVIRONMENT_FILE (src/server/config.ts). Apart from the bundle, which reads
// the server's configuration, so that it is tested without the API's types.

/** The settings of the server by name, as `api.env` carries them. */
export interface ServerSettings {
  readonly [name: string]: string;
}

/** A setting whose value cannot be written to `api.env`, by name only. */
export class UnwritableSetting extends Error {
  readonly setting: string;

  constructor(setting: string) {
    super(`${setting} holds a quote or a line break, which api.env cannot carry.`);
    this.name = "UnwritableSetting";
    this.setting = setting;
  }
}

/** Whether `error` is an UnwritableSetting. */
export function isUnwritable(error: unknown): error is UnwritableSetting {
  return error instanceof Error && error.name === "UnwritableSetting";
}

/**
 * The text of `api.env`: one `NAME='value'` a line, as Node.js's parseEnv reads it and as the
 * server's deploy script accepts it. A value with a single quote or a line break cannot be written:
 * an UnwritableSetting names its setting, never its value.
 */
export function environmentFile(settings: ServerSettings): string {
  return Object.entries(settings)
    .map(([name, value]) => {
      if (/['\r\n]/.test(value)) {
        throw new UnwritableSetting(name);
      }
      return `${name}='${value}'\n`;
    })
    .join("");
}
