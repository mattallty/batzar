// The skill file, which teaches an Agent the working loop (ADR-0004: Apache-2.0). The CLI carries it,
// prints it, and installs it where common coding agents look for skills.
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Command, Matches } from "./args.ts";
import { AUTHORITY, afterHelp } from "./help.ts";
import { compact, failure, messageOf, out, RefusedError } from "./output.ts";
import type { Output } from "./output.ts";
import { SKILL } from "./generated/skill.ts";

export { SKILL };

/** The name of the skill, which is also the name of its directory. */
const NAME = "batzar";

/** The skills directories under a home or a project: `.claude/skills` for Claude Code, and
 * `.agents/skills`, which Codex, Cursor, Amp and others read, and Antigravity CLI only in a project. */
const SKILLS_DIRECTORIES = [join(".claude", "skills"), join(".agents", "skills")];

export function command(): Command {
  return {
    name: "skill",
    about: "Print or install the skill file that teaches the working loop",
    afterHelp: afterHelp(["batzar skill show", "batzar skill install"], AUTHORITY),
    subcommandRequired: true,
    args: [],
    subcommands: [
      {
        name: "show",
        about: "Print the skill file",
        longAbout:
          "Prints the skill file: the working loop (catch up, check the Inbox, take a Lease, work, report a result with evidence or hand off, end the Session), the rule about Standing and the exit codes. It is licensed under Apache-2.0.",
        afterHelp: afterHelp(["batzar skill show > SKILL.md"], AUTHORITY),
        args: [],
        subcommands: [],
      },
      {
        name: "install",
        about: "Install the skill file where coding agents look for skills",
        longAbout:
          "Writes the skill file as batzar/SKILL.md in ~/.claude/skills, read by Claude Code, and in ~/.agents/skills, read by Codex, Cursor, Amp and others, replacing an older copy. --project writes it in the .claude/skills and .agents/skills directories of the current directory instead, where Antigravity CLI reads it too, and --dir in the skills directory you name.",
        afterHelp: afterHelp(
          [
            "batzar skill install",
            "batzar skill install --project",
            "batzar skill install --dir ~/.config/opencode/skills",
          ],
          AUTHORITY,
        ),
        args: [
          {
            id: "project",
            long: "project",
            action: "flag",
            conflictsWith: ["dir"],
            help: "Install it in the current directory's .claude/skills and .agents/skills",
          },
          {
            id: "dir",
            long: "dir",
            valueName: "SKILLS_DIRECTORY",
            help: "Install it in this skills directory, as batzar/SKILL.md",
          },
        ],
        subcommands: [],
      },
    ],
  };
}

export function run(matches: Matches, output: Output): void {
  const sub = matches.subcommand;
  if (sub?.name === "show") {
    if (output.json) {
      out(`${compact({ name: NAME, content: SKILL })}\n`);
    } else {
      out(SKILL);
    }
    return;
  }
  if (sub?.name === "install") {
    const installed = targets(sub.matches).map(installIn);
    if (output.json) {
      out(`${compact({ installed })}\n`);
    } else {
      out(`Installed the skill file:\n${installed.map((path) => `  ${path}\n`).join("")}`);
    }
  }
}

/** The skills directories to write in. */
function targets(install: Matches): Array<string> {
  const dir = install.string("dir");
  if (dir !== undefined) {
    return [dir];
  }
  let base: string;
  if (install.flag("project")) {
    try {
      base = process.cwd();
    } catch (error) {
      throw new RefusedError(
        failure(
          "skill_not_installed",
          `The current directory cannot be read: ${messageOf(error)}.`,
          "Run the command from the project's directory, or name a directory with --dir.",
        ),
      );
    }
  } else {
    base = homedir();
    if (base === "") {
      throw new RefusedError(
        failure(
          "skill_not_installed",
          "Your home directory is unknown.",
          "Name a skills directory with --dir, or install it in a project with --project.",
        ),
      );
    }
  }
  return SKILLS_DIRECTORIES.map((each) => join(base, each));
}

/** Writes the skill file in `skills/batzar/SKILL.md`, and says where. */
function installIn(skills: string): string {
  const directory = join(skills, NAME);
  const path = join(directory, "SKILL.md");
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(path, SKILL);
  } catch (error) {
    throw new RefusedError(
      failure(
        "skill_not_installed",
        `The skill file cannot be written to ${path}: ${messageOf(error)}.`,
        "Check that you may write there, or name another directory with --dir.",
      ),
    );
  }
  return path;
}
