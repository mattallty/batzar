//! The skill file, which teaches an Agent the working loop (ADR-0004: Apache-2.0). The CLI carries
//! it, prints it, and installs it where common coding agents look for skills.

use std::path::{Path, PathBuf};

use clap::{Arg, ArgAction, ArgMatches, Command};
use serde_json::{Value, json};

use crate::help::{AUTHORITY, after_help};
use crate::output::{Output, failure};

/// The skill file, as it ships in `skills/batzar/SKILL.md`.
pub const SKILL: &str = include_str!("../skills/batzar/SKILL.md");

/// The name of the skill, which is also the name of its directory.
const NAME: &str = "batzar";

/// The skills directories under a home or a project: `.claude/skills` for Claude Code, and
/// `.agents/skills`, which Codex, Cursor, Gemini CLI, Amp and others read.
const SKILLS_DIRECTORIES: [&str; 2] = [".claude/skills", ".agents/skills"];

pub fn command() -> Command {
    Command::new("skill")
        .about("Print or install the skill file that teaches the working loop")
        .after_help(after_help(
            &["batzar skill show".into(), "batzar skill install".into()],
            AUTHORITY,
        ))
        .subcommand_required(true)
        .subcommand(
            Command::new("show")
                .about("Print the skill file")
                .long_about(
                    "Prints the skill file: the working loop (catch up, check the Inbox, take a \
                     Lease, work, report a result with evidence or hand off, end the Session), the \
                     rule about Standing and the exit codes. It is licensed under Apache-2.0.",
                )
                .after_help(after_help(
                    &["batzar skill show > SKILL.md".into()],
                    AUTHORITY,
                )),
        )
        .subcommand(
            Command::new("install")
                .about("Install the skill file where coding agents look for skills")
                .long_about(
                    "Writes the skill file as batzar/SKILL.md in ~/.claude/skills, read by Claude \
                     Code, and in ~/.agents/skills, read by Codex, Cursor, Gemini CLI, Amp and \
                     others, replacing an older copy. --project writes it in the .claude/skills \
                     and .agents/skills directories of the current directory instead, and --dir in \
                     the skills directory you name.",
                )
                .after_help(after_help(
                    &[
                        "batzar skill install".into(),
                        "batzar skill install --project".into(),
                        "batzar skill install --dir ~/.config/opencode/skills".into(),
                    ],
                    AUTHORITY,
                ))
                .arg(
                    Arg::new("project")
                        .long("project")
                        .action(ArgAction::SetTrue)
                        .conflicts_with("dir")
                        .help("Install it in the current directory's .claude/skills and .agents/skills"),
                )
                .arg(
                    Arg::new("dir")
                        .long("dir")
                        .value_name("SKILLS_DIRECTORY")
                        .value_parser(clap::value_parser!(PathBuf))
                        .help("Install it in this skills directory, as batzar/SKILL.md"),
                ),
        )
}

pub fn run(matches: &ArgMatches, output: &Output) -> Result<(), Option<Value>> {
    match matches.subcommand() {
        Some(("show", _)) => {
            if output.json {
                println!("{}", json!({ "name": NAME, "content": SKILL }));
            } else {
                print!("{SKILL}");
            }
            Ok(())
        }
        Some(("install", install)) => {
            let directories = targets(install)?;
            let mut installed = Vec::new();
            for directory in directories {
                installed.push(install_in(&directory)?);
            }
            if output.json {
                println!("{}", json!({ "installed": installed }));
            } else {
                println!("Installed the skill file:");
                for path in &installed {
                    println!("  {path}");
                }
            }
            Ok(())
        }
        _ => unreachable!("clap only accepts the subcommands of skill"),
    }
}

/// The skills directories to write in.
fn targets(install: &ArgMatches) -> Result<Vec<PathBuf>, Value> {
    if let Some(dir) = install.get_one::<PathBuf>("dir") {
        return Ok(vec![dir.clone()]);
    }
    let base = if install.get_flag("project") {
        std::env::current_dir().map_err(|error| {
            failure(
                "skill_not_installed",
                format!("The current directory cannot be read: {error}."),
                "Run the command from the project's directory, or name a directory with --dir.",
            )
        })?
    } else {
        dirs::home_dir().ok_or_else(|| {
            failure(
                "skill_not_installed",
                "Your home directory is unknown.",
                "Name a skills directory with --dir, or install it in a project with --project.",
            )
        })?
    };
    Ok(SKILLS_DIRECTORIES
        .iter()
        .map(|each| base.join(each))
        .collect())
}

/// Writes the skill file in `skills/batzar/SKILL.md`, and says where.
fn install_in(skills: &Path) -> Result<String, Value> {
    let directory = skills.join(NAME);
    let path = directory.join("SKILL.md");
    std::fs::create_dir_all(&directory)
        .and_then(|()| std::fs::write(&path, SKILL))
        .map_err(|error| {
            failure(
                "skill_not_installed",
                format!(
                    "The skill file cannot be written to {}: {error}.",
                    path.display()
                ),
                "Check that you may write there, or name another directory with --dir.",
            )
        })?;
    Ok(path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_skill_file_is_licensed_under_apache_2_0_and_teaches_the_loop() {
        assert!(SKILL.starts_with("---\nname: batzar\n"));
        assert!(SKILL.contains("\nlicense: Apache-2.0\n"));
        for step in [
            "batzar catch-up",
            "batzar inbox list",
            "batzar lease take",
            "batzar task close",
            "batzar lease release",
            "batzar session end",
            "Standing",
        ] {
            assert!(SKILL.contains(step), "the skill file lacks {step}");
        }
    }

    #[test]
    fn the_skill_file_documents_every_exit_code() {
        for line in crate::help::EXIT_CODES.lines().skip(1) {
            let code = line.split_whitespace().next().unwrap();
            assert!(
                SKILL.contains(&format!("| {code} ")),
                "the skill file lacks exit code {code}"
            );
        }
    }
}
