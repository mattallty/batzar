// The command line: a tree of commands, each with its arguments, parsed as clap parsed it for the
// Rust CLI, with the same help and the same errors, so that an Agent that learnt one reads the other.

import type { Json } from "./output.ts";

/** What a value parser makes of the text given. It throws an {@link InvalidValueError} that says why
 * it refuses the text. */
export type ValueParser = (text: string) => Json;

/** Why a value parser refuses the text given: its message is the reason, which follows the value in
 * the error, as clap shows it. */
export class InvalidValueError extends Error {}

/** An argument of a command: an option with a value, a flag, or a positional value. */
export interface Arg {
  readonly id: string;
  /** The long name, `--project-id`; absent for a positional value. */
  readonly long?: string;
  readonly short?: string;
  /** Shown in `<…>`; the id when left out. */
  readonly valueName?: string;
  /** `set` takes one value, `append` repeats, `flag` takes none. */
  readonly action?: "set" | "append" | "flag";
  readonly required?: boolean;
  /** Required unless this other argument is present. */
  readonly requiredUnlessPresent?: string;
  readonly conflictsWith?: ReadonlyArray<string>;
  /** Cannot be used with any other argument. */
  readonly exclusive?: boolean;
  /** Given at any level of the tree, for every subcommand. */
  readonly global?: boolean;
  readonly env?: string;
  readonly defaultValue?: string;
  readonly possibleValues?: ReadonlyArray<string>;
  /** Throws an {@link InvalidValueError}, whose message is the reason a value is refused. */
  readonly parse?: ValueParser;
  readonly help?: string;
  readonly longHelp?: string;
  /** Hidden from the help, as clap's own `--help` is not. */
  readonly hidden?: boolean;
}

export interface Command {
  readonly name: string;
  readonly about?: string;
  readonly longAbout?: string;
  readonly afterHelp?: string;
  readonly version?: string;
  readonly args: ReadonlyArray<Arg>;
  readonly subcommands: ReadonlyArray<Command>;
  readonly subcommandRequired?: boolean;
  /** Shows the help, as an error, when nothing at all is given. */
  readonly argRequiredElseHelp?: boolean;
  /** Its arguments apply when no subcommand is named: `batzar whoami` runs `get`. */
  readonly argsConflictWithSubcommands?: boolean;
}

export type Source = "command line" | "environment" | "default";

/** What the command line gave a command, and the subcommand it named, if any. */
export class Matches {
  readonly values = new Map<string, Json>();
  readonly sources = new Map<string, Source>();
  /** The arguments in the order the command line gave them. */
  readonly order: Array<string> = [];
  subcommand?: { readonly name: string; readonly matches: Matches };

  readonly command: Command;

  constructor(command: Command) {
    this.command = command;
  }

  get(id: string): Json | undefined {
    return this.values.get(id);
  }

  /** The value of `id` when it is text. */
  string(id: string): string | undefined {
    const value = this.values.get(id);
    return typeof value === "string" ? value : undefined;
  }

  /** The value of `id` when it is a number. */
  number(id: string): number | undefined {
    const value = this.values.get(id);
    return typeof value === "number" ? value : undefined;
  }

  flag(id: string): boolean {
    return this.values.get(id) === true;
  }

  has(id: string): boolean {
    return this.values.has(id);
  }

  source(id: string): Source | undefined {
    return this.sources.get(id);
  }

  /** The deepest command named, and its matches. */
  leaf(): Matches {
    return this.subcommand === undefined ? this : this.subcommand.matches.leaf();
  }
}

/** Why a command line is refused, as clap would say it. */
export type ErrorKind =
  | "unknown-argument"
  | "unknown-subcommand"
  | "missing-required"
  | "missing-subcommand"
  | "invalid-value"
  | "value-validation"
  | "conflict"
  | "used-twice"
  | "missing-value"
  | "help"
  | "version"
  | "help-on-missing";

export class UsageError extends Error {
  readonly kind: ErrorKind;
  /** The lines clap lists under its message, such as the missing arguments. */
  readonly details: ReadonlyArray<string>;
  readonly tips: ReadonlyArray<string>;
  /** The usage of the command, when clap shows it. */
  readonly usage: string | undefined;
  /** The path of the command reached, such as `batzar task close`. */
  readonly path: string;
  /** The text to print for `help`, `version` and `help-on-missing`. */
  readonly text: string | undefined;

  constructor(
    kind: ErrorKind,
    message: string,
    details: ReadonlyArray<string>,
    tips: ReadonlyArray<string>,
    usage: string | undefined,
    path: string,
    text?: string,
  ) {
    super(message);
    this.kind = kind;
    this.details = details;
    this.tips = tips;
    this.usage = usage;
    this.path = path;
    this.text = text;
  }
}

/** The reason a value parser gave for refusing a value. */
function reasonOf(error: unknown): string {
  return error instanceof InvalidValueError ? error.message : String(error);
}

/** How an argument reads in an error or a usage line: `--name <name>`, `--alone`, `<METHOD>`. */
export function display(arg: Arg): string {
  const value = `<${arg.valueName ?? arg.id}>`;
  if (arg.long === undefined) {
    return value;
  }
  const name = `--${arg.long}`;
  return arg.action === "flag" ? name : `${name} ${value}`;
}

function helpArg(): Arg {
  return { id: "help", long: "help", short: "h", action: "flag", help: "Print help" };
}

function versionArg(): Arg {
  return { id: "version", long: "version", short: "V", action: "flag", help: "Print version" };
}

/** The arguments a command takes: its own, those made global above it, and `--help`. */
function argsOf(command: Command, globals: ReadonlyArray<Arg>, root: boolean): Array<Arg> {
  const own = [...command.args];
  for (const global of globals) {
    if (!own.some((arg) => arg.id === global.id)) {
      own.push(global);
    }
  }
  own.push(helpArg());
  if (root && command.version !== undefined) {
    own.push(versionArg());
  }
  return own;
}

/** The `help` subcommand clap adds to a command that has subcommands. */
function helpCommand(): Command {
  return {
    name: "help",
    about: "Print this message or the help of the given subcommand(s)",
    args: [],
    subcommands: [],
  };
}

function subcommandsOf(command: Command): Array<Command> {
  return command.subcommands.length === 0 ? [] : [...command.subcommands, helpCommand()];
}

/** clap's measure of how alike two words are, to suggest one. */
function jaro(a: string, b: string): number {
  if (a === b) {
    return 1;
  }
  if (a.length === 0 || b.length === 0) {
    return 0;
  }
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const aMatched = Array.from({ length: a.length }, () => false);
  const bMatched = Array.from({ length: b.length }, () => false);
  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - range); j < Math.min(b.length, i + range + 1); j++) {
      if (!bMatched[j] && a[i] === b[j]) {
        aMatched[i] = true;
        bMatched[j] = true;
        matches++;
        break;
      }
    }
  }
  if (matches === 0) {
    return 0;
  }
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aMatched[i]) {
      continue;
    }
    while (!bMatched[k]) {
      k++;
    }
    if (a[i] !== b[k]) {
      transpositions++;
    }
    k++;
  }
  return (matches / a.length + matches / b.length + (matches - transpositions / 2) / matches) / 3;
}

function jaroWinkler(a: string, b: string): number {
  const similarity = jaro(a, b);
  let prefix = 0;
  while (prefix < Math.min(4, a.length, b.length) && a[prefix] === b[prefix]) {
    prefix++;
  }
  return similarity + prefix * 0.1 * (1 - similarity);
}

/** The candidate most like `word`, if one is like enough, as clap suggests it. */
function similar(word: string, candidates: ReadonlyArray<string>): string | undefined {
  let best: { name: string; score: number } | undefined;
  for (const candidate of candidates) {
    const score = jaroWinkler(word, candidate);
    if (score > 0.7 && (best === undefined || score > best.score)) {
      best = { name: candidate, score };
    }
  }
  return best?.name;
}

interface Level {
  readonly command: Command;
  readonly path: string;
  readonly args: ReadonlyArray<Arg>;
  readonly matches: Matches;
  readonly counts: Map<string, number>;
}

export interface ParseOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Reads what it can and checks nothing, as clap's `ignore_errors`. */
  readonly lenient?: boolean;
}

/** The usage line of a command, as clap writes it. */
export function usage(
  command: Command,
  path: string,
  args: ReadonlyArray<Arg>,
  required?: ReadonlyArray<Arg>,
): string {
  const subcommands = command.subcommands.length > 0;
  const shown = args.filter((arg) => !arg.hidden && arg.id !== "help" && arg.id !== "version");
  const mandatory = required ?? shown.filter((arg) => arg.required === true);
  const optional = shown.filter((arg) => arg.long !== undefined && !mandatory.includes(arg));
  const words = [path];
  if (optional.length > 0 || args.some((arg) => arg.id === "help")) {
    words.push("[OPTIONS]");
  }
  for (const arg of mandatory.filter((arg) => arg.long !== undefined)) {
    words.push(display(arg));
  }
  for (const arg of shown.filter((arg) => arg.long === undefined)) {
    words.push(arg.required === true ? display(arg) : `[${arg.valueName ?? arg.id}]`);
  }
  if (subcommands && !command.argsConflictWithSubcommands) {
    words.push(command.subcommandRequired === true ? "<COMMAND>" : "[COMMAND]");
    return words.join(" ");
  }
  if (subcommands) {
    return `${words.join(" ")}\n       ${path} <COMMAND>`;
  }
  return words.join(" ");
}

/** Parses `argv`, the arguments after the program's name. */
export function parse(
  root: Command,
  argv: ReadonlyArray<string>,
  options: ParseOptions = {},
): Matches {
  const env = options.env ?? process.env;
  const lenient = options.lenient === true;
  const rootMatches = new Matches(root);
  const globals = root.args.filter((arg) => arg.global === true);
  let level: Level = {
    command: root,
    path: root.name,
    args: argsOf(root, globals, true),
    matches: rootMatches,
    counts: new Map(),
  };
  const levels: Array<Level> = [level];
  let positional = 0;
  let onlyValues = false;
  let anything = false;

  /** The error that refuses the command line, with the usage of the command reached. */
  const fail = (
    kind: ErrorKind,
    message: string,
    details: ReadonlyArray<string> = [],
    tips: ReadonlyArray<string> = [],
    withUsage = true,
  ): UsageError =>
    new UsageError(
      kind,
      message,
      details,
      tips,
      withUsage ? usage(level.command, level.path, level.args) : undefined,
      level.path,
    );

  /** Where a global argument's value goes: every level keeps it, so that each command reads it. */
  const store = (arg: Arg, value: Json, source: Source): void => {
    const targets = arg.global === true ? levels.map((each) => each.matches) : [level.matches];
    for (const matches of targets) {
      if (arg.action === "append") {
        const kept = matches.values.get(arg.id);
        matches.values.set(arg.id, [...(Array.isArray(kept) ? kept : []), value]);
      } else {
        matches.values.set(arg.id, value);
      }
      matches.sources.set(arg.id, source);
      if (!matches.order.includes(arg.id)) {
        matches.order.push(arg.id);
      }
    }
  };

  const convert = (arg: Arg, text: string): Json | undefined => {
    if (arg.possibleValues !== undefined && !arg.possibleValues.includes(text)) {
      if (lenient) {
        return undefined;
      }
      const suggestion = similar(text, arg.possibleValues);
      throw fail(
        "invalid-value",
        `invalid value '${text}' for '${display(arg)}'`,
        [`[possible values: ${arg.possibleValues.join(", ")}]`],
        suggestion === undefined ? [] : [`a similar value exists: '${suggestion}'`],
      );
    }
    if (arg.parse === undefined) {
      return text;
    }
    try {
      return arg.parse(text);
    } catch (error) {
      if (lenient) {
        return undefined;
      }
      throw fail(
        "value-validation",
        `invalid value '${text}' for '${display(arg)}': ${reasonOf(error)}`,
        [],
        [],
        false,
      );
    }
  };

  const take = (arg: Arg, inline: string | undefined, rest: Array<string>): void => {
    const count = (level.counts.get(arg.id) ?? 0) + 1;
    level.counts.set(arg.id, count);
    if (count > 1 && arg.action !== "append" && !lenient) {
      throw fail("used-twice", `the argument '${display(arg)}' cannot be used multiple times`);
    }
    if (arg.id === "help") {
      throw helpRequested(level, inline === "short");
    }
    if (arg.id === "version") {
      throw new UsageError(
        "version",
        "",
        [],
        [],
        undefined,
        level.path,
        `${root.name} ${root.version}\n`,
      );
    }
    if (arg.action === "flag") {
      if (inline !== undefined && inline !== "short") {
        if (lenient) {
          return;
        }
        throw fail(
          "unknown-argument",
          `unexpected value '${inline}' for '${display(arg)}' found; no more were expected`,
        );
      }
      store(arg, true, "command line");
      return;
    }
    let text = inline;
    if (text === undefined) {
      const next = rest[0];
      if (next === undefined || (next.startsWith("-") && next !== "-" && !onlyValues)) {
        if (lenient) {
          return;
        }
        throw fail(
          "missing-value",
          `a value is required for '${display(arg)}' but none was supplied`,
        );
      }
      rest.shift();
      text = next;
    }
    const value = convert(arg, text);
    if (value !== undefined) {
      store(arg, value, "command line");
    }
  };

  const rest = [...argv];
  for (let word = rest.shift(); word !== undefined; word = rest.shift()) {
    anything = true;
    if (!onlyValues && word === "--") {
      onlyValues = true;
      continue;
    }
    if (!onlyValues && word.startsWith("--")) {
      const [name, ...value] = word.slice(2).split("=");
      const arg = level.args.find((each) => each.long === name);
      if (arg === undefined) {
        if (lenient) {
          continue;
        }
        const suggestion = similar(
          name ?? "",
          level.args.flatMap((each) => (each.long === undefined ? [] : [each.long])),
        );
        const tips =
          suggestion === undefined ? [] : [`a similar argument exists: '--${suggestion}'`];
        const asValue = level.args.some((each) => each.long === undefined)
          ? [`to pass '${word}' as a value, use '-- ${word}'`]
          : [];
        throw fail(
          "unknown-argument",
          `unexpected argument '${word}' found`,
          [],
          [...tips, ...asValue],
        );
      }
      take(arg, value.length > 0 ? value.join("=") : undefined, rest);
      continue;
    }
    if (!onlyValues && word.startsWith("-") && word.length === 2 && word !== "-") {
      const arg = level.args.find((each) => each.short === word[1]);
      if (arg === undefined) {
        if (lenient) {
          continue;
        }
        throw fail("unknown-argument", `unexpected argument '${word}' found`);
      }
      take(arg, arg.action === "flag" ? "short" : undefined, rest);
      continue;
    }
    // A subcommand, unless the command takes positional values and has none.
    const subcommands = subcommandsOf(level.command);
    const positionals = level.command.args.filter((arg) => arg.long === undefined);
    if (!onlyValues && subcommands.length > 0 && positional === 0) {
      const sub = subcommands.find((each) => each.name === word);
      if (sub === undefined) {
        if (lenient) {
          continue;
        }
        const suggestion = similar(
          word,
          subcommands.map((each) => each.name),
        );
        throw fail(
          "unknown-subcommand",
          `unrecognized subcommand '${word}'`,
          [],
          suggestion === undefined ? [] : [`a similar subcommand exists: '${suggestion}'`],
        );
      }
      if (sub.name === "help") {
        throw helpOfPath(level, rest);
      }
      checkLevel(level, env, lenient, true);
      const matches = new Matches(sub);
      level.matches.subcommand = { name: word, matches };
      const path = `${level.path} ${word}`;
      level = {
        command: sub,
        path,
        args: argsOf(sub, globals, false),
        matches,
        counts: new Map(),
      };
      // Global values given above stay visible below.
      for (const global of globals) {
        const above = levels.at(-1)?.matches;
        const value = above?.values.get(global.id);
        const source = above?.sources.get(global.id);
        if (value !== undefined && source !== undefined) {
          matches.values.set(global.id, value);
          matches.sources.set(global.id, source);
        }
      }
      levels.push(level);
      positional = 0;
      continue;
    }
    const arg = positionals[positional];
    if (arg === undefined) {
      if (lenient) {
        continue;
      }
      throw fail("unknown-argument", `unexpected argument '${word}' found`);
    }
    positional++;
    const value = convert(arg, word);
    if (value !== undefined) {
      store(arg, value, "command line");
    }
  }

  if (!anything && root.argRequiredElseHelp === true && !lenient) {
    const help = helpRequested(level, true);
    throw new UsageError("help-on-missing", "", [], [], undefined, level.path, help.text);
  }
  checkLevel(level, env, lenient, false);
  // Every level reads the global arguments as the deepest one holds them.
  for (const global of globals) {
    const value = level.matches.values.get(global.id);
    const source = level.matches.sources.get(global.id);
    if (value === undefined || source === undefined) {
      continue;
    }
    for (const each of levels) {
      each.matches.values.set(global.id, value);
      each.matches.sources.set(global.id, source);
    }
  }
  if (!lenient && level.command.subcommands.length > 0 && level.matches.subcommand === undefined) {
    const ownGiven = level.command.argsConflictWithSubcommands === true;
    if (level.command.subcommandRequired === true && !ownGiven) {
      throw fail(
        "missing-subcommand",
        `'${level.path}' requires a subcommand but one was not provided`,
        [
          `[subcommands: ${subcommandsOf(level.command)
            .map((each) => each.name)
            .join(", ")}]`,
        ],
      );
    }
  }
  return rootMatches;
}

/** Fills the environment and the defaults of a level, then checks what is required and in conflict. */
function checkLevel(
  level: Level,
  env: Readonly<Record<string, string | undefined>>,
  lenient: boolean,
  descending: boolean,
): void {
  const { matches } = level;
  for (const arg of level.args) {
    if (matches.values.has(arg.id)) {
      continue;
    }
    // A global argument is filled once, at the deepest level, which then shares it with those above.
    if (arg.global === true && descending) {
      continue;
    }
    const fromEnv = arg.env === undefined ? undefined : env[arg.env];
    if (fromEnv !== undefined) {
      let value: Json = fromEnv;
      if (arg.possibleValues !== undefined && !arg.possibleValues.includes(fromEnv)) {
        if (lenient) {
          continue;
        }
        throw new UsageError(
          "invalid-value",
          `invalid value '${fromEnv}' for '${display(arg)}'`,
          [`[possible values: ${arg.possibleValues.join(", ")}]`],
          [],
          usage(level.command, level.path, level.args),
          level.path,
        );
      }
      if (arg.parse !== undefined) {
        try {
          value = arg.parse(fromEnv);
        } catch (error) {
          if (lenient) {
            continue;
          }
          throw new UsageError(
            "value-validation",
            `invalid value '${fromEnv}' for '${display(arg)}': ${reasonOf(error)}`,
            [],
            [],
            undefined,
            level.path,
          );
        }
      }
      matches.values.set(arg.id, arg.action === "append" ? [value] : value);
      matches.sources.set(arg.id, "environment");
      continue;
    }
    if (arg.defaultValue !== undefined) {
      matches.values.set(
        arg.id,
        arg.parse === undefined ? arg.defaultValue : arg.parse(arg.defaultValue),
      );
      matches.sources.set(arg.id, "default");
    }
  }
  if (lenient || descending) {
    return;
  }
  const given = (arg: Arg): boolean => {
    const source = matches.sources.get(arg.id);
    return source === "command line" || source === "environment";
  };
  const typed = (arg: Arg): boolean => matches.sources.get(arg.id) === "command line";
  // A conflict names each argument it involves, and the variable of the environment that set one, if
  // any: clap named no other argument when an exclusive one met others, and never said that a value
  // came from the environment (#123).
  const conflict = (refused: Arg, others: ReadonlyArray<Arg>): never => {
    const variables: Array<string> = [];
    const name = (arg: Arg): string => {
      if (matches.sources.get(arg.id) === "environment" && arg.env !== undefined) {
        variables.push(arg.env);
        return `'${display(arg)}' (set by the environment variable ${arg.env})`;
      }
      return `'${display(arg)}'`;
    };
    const refusedName = name(refused);
    const otherNames = others.length === 0 ? "any other argument" : others.map(name).join(" or ");
    const advice =
      variables.length === 0
        ? "Leave out one of them."
        : `Unset ${variables.join(" and ")} for this command, or leave out the argument typed.`;
    throw new UsageError(
      "conflict",
      `The argument ${refusedName} cannot be used with ${otherNames}`,
      [],
      [advice],
      usage(level.command, level.path, level.args),
      level.path,
    );
  };
  // An exclusive argument stands alone: every other one that the command line or the environment gave
  // conflicts with it.
  for (const arg of level.args) {
    if (arg.exclusive === true && typed(arg)) {
      const others = level.args.filter((other) => other !== arg && given(other));
      if (others.length > 0) {
        conflict(arg, others);
      }
    }
  }
  for (const arg of level.args) {
    if (!typed(arg)) {
      continue;
    }
    for (const id of arg.conflictsWith ?? []) {
      const other = level.args.find((each) => each.id === id);
      if (other !== undefined && typed(other)) {
        // The argument the command line gave first is named first.
        if (matches.order.indexOf(arg.id) <= matches.order.indexOf(other.id)) {
          conflict(arg, [other]);
        } else {
          conflict(other, [arg]);
        }
      }
    }
  }
  if (level.matches.subcommand !== undefined) {
    return;
  }
  // A resource whose arguments run its `get` requires them only when no subcommand is named.
  const missing = level.args.filter((arg) => {
    if (matches.values.has(arg.id)) {
      return false;
    }
    if (arg.required === true) {
      return true;
    }
    return (
      arg.requiredUnlessPresent !== undefined && !matches.values.has(arg.requiredUnlessPresent)
    );
  });
  if (missing.length > 0) {
    // clap lists the arguments always required first, then those required for want of another.
    missing.sort((a, b) => Number(a.required !== true) - Number(b.required !== true));
    throw new UsageError(
      "missing-required",
      "the following required arguments were not provided:",
      missing.map(display),
      [],
      usage(level.command, level.path, level.args),
      level.path,
    );
  }
}

function helpRequested(level: Level, short: boolean): UsageError {
  return new UsageError(
    "help",
    "",
    [],
    [],
    undefined,
    level.path,
    renderHelp(level.command, level.path, level.args, !short),
  );
}

/** `batzar help task close`: the help of the command the words name. */
function helpOfPath(level: Level, words: ReadonlyArray<string>): UsageError {
  let command = level.command;
  let path = level.path;
  for (const word of words) {
    const sub = command.subcommands.find((each) => each.name === word);
    if (sub === undefined) {
      return new UsageError(
        "unknown-subcommand",
        `unrecognized subcommand '${word}'`,
        [],
        [],
        usage(command, path, command.args),
        path,
      );
    }
    command = sub;
    path = `${path} ${word}`;
  }
  const globals = level.args.filter((arg) => arg.global === true);
  return new UsageError(
    "help",
    "",
    [],
    [],
    undefined,
    path,
    renderHelp(
      command,
      path,
      argsOf(command, globals, command === level.command && level.path === level.command.name),
      true,
    ),
  );
}

/** The decorations clap puts after an argument's help: its variable, default and values. */
function decorations(arg: Arg): string {
  const parts: Array<string> = [];
  if (arg.env !== undefined) {
    parts.push(`[env: ${arg.env}=${process.env[arg.env] ?? ""}]`);
  }
  if (arg.defaultValue !== undefined) {
    parts.push(`[default: ${arg.defaultValue}]`);
  }
  if (arg.possibleValues !== undefined) {
    parts.push(`[possible values: ${arg.possibleValues.join(", ")}]`);
  }
  return parts.join(" ");
}

function optionHead(arg: Arg): string {
  const short = arg.short === undefined ? "    " : `-${arg.short}, `;
  if (arg.long === undefined) {
    return display(arg);
  }
  return `${short}${display(arg)}`;
}

/** The help of a command, as clap lays it out: `long` for `--help`, short for `-h`. */
export function renderHelp(
  command: Command,
  path: string,
  args: ReadonlyArray<Arg>,
  long: boolean,
): string {
  const about = long ? (command.longAbout ?? command.about) : command.about;
  const lines: Array<string> = [];
  if (about !== undefined && about !== "") {
    lines.push(about, "");
  }
  lines.push(`Usage: ${usage(command, path, args)}`);
  const subcommands = subcommandsOf(command);
  if (subcommands.length > 0) {
    lines.push("", "Commands:");
    const width = Math.max(...subcommands.map((each) => each.name.length));
    for (const sub of subcommands) {
      lines.push(`  ${sub.name.padEnd(width)}  ${sub.about ?? ""}`.trimEnd());
    }
  }
  const visible = args.filter((arg) => !arg.hidden);
  const positionals = visible.filter((arg) => arg.long === undefined);
  const options = visible.filter((arg) => arg.long !== undefined);
  const describe = (arg: Arg): string => {
    if (arg.id === "help") {
      return long ? "Print help (see a summary with '-h')" : "Print help (see more with '--help')";
    }
    const text = long ? (arg.longHelp ?? arg.help ?? "") : (arg.help ?? "");
    const decorated = decorations(arg);
    if (decorated === "") {
      return text;
    }
    return long && text !== "" ? `${text}\n\n${decorated}` : `${text} ${decorated}`.trim();
  };
  const section = (title: string, items: ReadonlyArray<Arg>): void => {
    if (items.length === 0) {
      return;
    }
    lines.push("", `${title}:`);
    if (long) {
      items.forEach((arg, index) => {
        lines.push(`  ${optionHead(arg)}`);
        const text = describe(arg);
        if (text !== "") {
          lines.push(...text.split("\n").map((line) => (line === "" ? "" : `          ${line}`)));
        }
        if (index < items.length - 1) {
          lines.push("");
        }
      });
      return;
    }
    const width = Math.max(...items.map((arg) => optionHead(arg).length));
    for (const arg of items) {
      lines.push(`  ${optionHead(arg).padEnd(width)}  ${describe(arg)}`.trimEnd());
    }
  };
  section("Arguments", positionals);
  section("Options", options);
  if (command.afterHelp !== undefined) {
    lines.push("", command.afterHelp);
  }
  return `${lines.join("\n")}\n`;
}
