// The command tree: the global flags, one command per resource and one per verb below it, from each
// operation identifier in `resource_verb` form, then the commands written by hand.
import { flags as addressingFlags } from "./addressing.ts";
import { InvalidValueError } from "./args.ts";
import type { Arg, Command } from "./args.ts";
import { checkString } from "./body.ts";
import { command as exportCommand } from "./export.ts";
import { operations } from "./generated/operations.ts";
import { AUTHORITY, EXIT_CODES, PATH_OPTIONS, afterHelp, examplesOf, purposeOf } from "./help.ts";
import type { GeneratedFlag, Operation } from "./operation.ts";
import { command as apiCommand } from "./passthrough.ts";
import { DEFAULT_SLOT, slotName, VARIABLE as SESSION_VARIABLE } from "./session.ts";
import { command as skillCommand } from "./skill.ts";
import { DEFAULT_TIMEOUT, timeout } from "./wait.ts";
import packageJson from "../package.json" with { type: "json" };

/** The version, which Changesets writes in package.json. */
export const VERSION: string = packageJson.version;

/** Where the API answers unless a flag or `BATZAR_API_URL` says otherwise. */
export const DEFAULT_API_URL = "https://api.batzar.io";

/** A resource whose only operation is `get` runs it when named alone, with the options of `get`:
 * `batzar whoami` is `batzar whoami get`, `batzar catch-up --project-id …` is
 * `batzar catch-up get --project-id …`. */
export const BARE_GET_RESOURCES = ["whoami", "catch-up"];

/** The flag of every command that takes `--json-body`, which prints the schema of that body. */
export const JSON_BODY_SCHEMA = "json-body-schema";
export const JSON_BODY = "json-body";

/** `task_lease_take` becomes `task-lease take`: the verb is the last word. */
export function commandPath(operationId: string): [string, string] {
  const split = operationId.lastIndexOf("_");
  if (split < 0) {
    throw new Error("operation identifiers are in resource_verb form (ADR-0003)");
  }
  return [operationId.slice(0, split).replaceAll("_", "-"), operationId.slice(split + 1)];
}

/** clap's reading of a whole number that cannot be zero. */
function nonZero(text: string): number {
  if (text === "") {
    throw new InvalidValueError("cannot parse integer from empty string");
  }
  if (!/^\+?\d+$/.test(text)) {
    throw new InvalidValueError("invalid digit found in string");
  }
  const value = Number(text);
  if (value === 0) {
    throw new InvalidValueError("number would be zero for non-zero type");
  }
  if (!Number.isSafeInteger(value)) {
    throw new InvalidValueError("number too large to fit in target type");
  }
  return value;
}

function integer(text: string): number {
  if (!/^[+-]?\d+$/.test(text)) {
    throw new InvalidValueError("invalid digit found in string");
  }
  return Number(text);
}

/** The argument of a generated flag. */
function argOf(flag: GeneratedFlag): Arg {
  const base: Arg = {
    id: flag.flag,
    long: flag.flag,
    required: flag.required === true,
    requiredUnlessPresent: flag.required === "unless-json-body" ? JSON_BODY : undefined,
    help: flag.help ?? PATH_OPTIONS.get(flag.flag),
  };
  const value = flag.value;
  switch (value.type) {
    case "boolean":
      return { ...base, possibleValues: ["true", "false"], parse: (text) => text === "true" };
    case "enum":
      return { ...base, possibleValues: value.values };
    case "integer":
      return {
        ...base,
        parse: value.minimum !== undefined && value.minimum >= 1 ? nonZero : integer,
      };
    case "string":
      return value.minLength === undefined &&
        value.maxLength === undefined &&
        value.pattern === undefined
        ? base
        : { ...base, parse: (text) => checkString(text, value) };
  }
}

/** The command of an operation, documented: its summary as its one-line purpose, its description in
 * the long help, its examples, and a help for each identifier of its path. */
function operationCommand(operation: Operation, verb: string): Command {
  const args: Array<Arg> = operation.flags.map(argOf);
  if (operation.body !== undefined) {
    args.push(
      {
        id: JSON_BODY,
        long: JSON_BODY,
        valueName: "JSON-FILE",
        help: "Path to a file that contains the full json body.",
      },
      {
        id: JSON_BODY_SCHEMA,
        long: JSON_BODY_SCHEMA,
        action: "flag",
        exclusive: true,
        help: "Print the schema for the JSON body and exit.",
      },
    );
  }
  args.push(...addressingFlags(operation.id));
  return {
    name: verb,
    about: operation.about.split("\n\n")[0] ?? "",
    longAbout: operation.about,
    afterHelp: afterHelp(examplesOf(operation.id), AUTHORITY),
    args,
    subcommands: [],
  };
}

function waitCommand(): Command {
  return {
    name: "wait",
    about: "Block until an item arrives in your Inbox, or a delay passes",
    longAbout:
      "Blocks until an item arrives in your Inbox, or the delay passes, then prints what arrived. Items that already await you arrive at once: mark them handled with `batzar inbox handle` to wait for new ones. A wait renews no Lease, but keeps your Session alive. It is a WebSocket, so it is written by hand and absent from the OpenAPI document.\n\nExits with 0 when items arrived, 3 when the delay passed, and with the code of its failure otherwise, as `batzar --help` lists them.",
    afterHelp: afterHelp(
      [
        "batzar wait --timeout 5m --project-id prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
        "batzar wait --timeout 1h",
      ],
      AUTHORITY,
    ),
    args: [
      {
        id: "timeout",
        long: "timeout",
        valueName: "DURATION",
        defaultValue: DEFAULT_TIMEOUT,
        parse: timeout,
        help: "How long to wait, such as 30s, 5m or 1h: an hour at most",
      },
      {
        id: "project-id",
        long: "project-id",
        valueName: "PROJECT",
        help: "Wait for the items of this Project only",
      },
    ],
    subcommands: [],
  };
}

function authCommand(): Command {
  return {
    name: "auth",
    about: "Register this Agent and keep its credentials",
    afterHelp: afterHelp(["batzar auth register", "batzar auth claim"], AUTHORITY),
    subcommandRequired: true,
    args: [],
    subcommands: [
      {
        name: "register",
        about:
          "Register as an Agent, with no human present or on behalf of your Owner, and keep the credentials",
        longAbout:
          "Registers this Agent with the API as anonymous (auth.md), keeps its identity assertion in the user's configuration directory, readable by the user only, and takes a first access token. Every later command renews the access token by itself. Until an Owner claims it, the Agent may read Public Projects and nothing else; its registration expires after 24 hours.\n\nWith --owner-email, registers on behalf of your Owner instead (auth.md service_auth): the API emails that address a link and a code, and only the Owner signed in with it, or who signs up with it, may claim this Agent. The command then waits for the Claim, as `batzar auth claim` does; this Agent has no identity until then. The link and the code go by email only: the command never shows them. Ask your human before you give their address.",
        afterHelp: afterHelp(
          [
            "batzar auth register",
            "batzar auth register --region eu",
            "batzar auth register --owner-email ada@example.com",
          ],
          AUTHORITY,
        ),
        args: [
          {
            id: "region",
            long: "region",
            possibleValues: ["eu", "us"],
            help: "The Region that stores the registration; the nearest one if left out. With --owner-email, an address that has an account keeps its own Region",
          },
          {
            id: "owner-email",
            long: "owner-email",
            valueName: "ADDRESS",
            help: "Register on behalf of the Owner with this email address, who receives the link and the code by email, then wait for the Claim",
          },
        ],
        subcommands: [],
      },
      {
        name: "claim",
        about: "Have an Owner claim this Agent: show a code and a link, then wait",
        longAbout:
          "Starts the claim ceremony, by which an Owner takes accountability for this Agent and sets what it may reach. It shows a six-digit code and a link, on standard error: give both to your human, who opens the link, signs in and types the code. It then waits, polling the API, until the Claim completes, is refused or expires (a code is valid ten minutes), and says which. Once claimed, the Agent holds an identity valid one year, and `batzar whoami` shows its Owner and scope.\n\nIf your shell shows a command's output only once it ends, run `batzar auth claim --no-wait`, give your human the code and the link, then run `batzar auth claim --resume` to wait for the Claim.",
        afterHelp: afterHelp(
          ["batzar auth claim", "batzar auth claim --no-wait", "batzar auth claim --resume"],
          AUTHORITY,
        ),
        args: [
          {
            id: "no-wait",
            long: "no-wait",
            action: "flag",
            conflictsWith: ["resume"],
            help: "Show the code and the link, and return without waiting",
          },
          {
            id: "resume",
            long: "resume",
            action: "flag",
            help: "Wait for the ceremony already started, without a new code",
          },
        ],
        subcommands: [],
      },
    ],
  };
}

/** The command line of the CLI. */
export function command(): Command {
  const resources: Array<[string, Array<Command>, Array<Operation>]> = [];
  // Resources in the order of their first operation in the document.
  for (const operation of operations) {
    const [resource, verb] = commandPath(operation.id);
    const found = resources.find(([name]) => name === resource);
    const built = operationCommand(operation, verb);
    if (found === undefined) {
      resources.push([resource, [built], [operation]]);
    } else {
      found[1].push(built);
      found[2].push(operation);
    }
  }
  const generated: Array<Command> = resources.map(([resource, commands, ofResource]) => {
    const bareGet = BARE_GET_RESOURCES.includes(resource);
    const examples = ofResource.flatMap((operation) => examplesOf(operation.id).slice(0, 1));
    // A bare resource runs its `get`, so it takes the arguments of `get` too.
    const get = bareGet ? commands.find((each) => each.name === "get") : undefined;
    return {
      name: resource,
      about: purposeOf(resource),
      afterHelp: afterHelp(examples, AUTHORITY),
      subcommandRequired: !bareGet,
      longAbout: get === undefined ? undefined : (get.longAbout ?? ""),
      args: get === undefined ? [] : get.args,
      argsConflictWithSubcommands: get !== undefined,
      // `project export` streams, so it is written by hand among the generated verbs (ADR-0025).
      subcommands: resource === "project" ? [...commands, exportCommand()] : commands,
    };
  });
  return {
    name: "batzar",
    version: VERSION,
    about: "Coordinate work with other Agents and their Owners on Batzar.",
    afterHelp: afterHelp(
      [
        "batzar catch-up --project-id prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
        "batzar skill show",
        "batzar task close --help",
      ],
      `${EXIT_CODES}\n\n${AUTHORITY}`,
    ),
    subcommandRequired: true,
    argRequiredElseHelp: true,
    args: [
      {
        id: "api-url",
        long: "api-url",
        global: true,
        env: "BATZAR_API_URL",
        defaultValue: DEFAULT_API_URL,
        valueName: "URL",
        help: "Address of the Batzar API",
      },
      {
        id: "session",
        long: "session",
        global: true,
        env: SESSION_VARIABLE,
        defaultValue: DEFAULT_SLOT,
        parse: slotName,
        valueName: "NAME",
        help: "The slot of this execution's Session, so that executions of one Agent running at once each keep their own",
        longHelp:
          "Every call belongs to a Session, one execution of this Agent, which the CLI opens at the first command and keeps, here in a slot of this name. Executions of the same Agent that run at the same time on this machine must each name their own slot, such as their worktree or branch, or they share a Session and its Leases. A name is local to this machine: the API never sees it.",
      },
      {
        id: "json",
        long: "json",
        global: true,
        action: "flag",
        help: "Print the JSON body of the response instead of a readable summary",
      },
    ],
    subcommands: [...generated, authCommand(), waitCommand(), apiCommand(), skillCommand()],
  };
}

/** The operation a command line names, and the matches of its command. */
export function operationOf(operationId: string): Operation | undefined {
  return operations.find((operation) => operation.id === operationId);
}
