//! The `batzar` command line.
//!
//! The commands for API operations are generated from the OpenAPI document
//! into `src/generated/` by `cargo xtask generate` (ADR-0003). This file and
//! `src/output.rs` are written by hand: global flags, the naming of commands
//! and the output. `src/auth.rs` holds authentication and `src/session.rs` the
//! Session of the execution, also by hand.

#[rustfmt::skip]
#[allow(clippy::all, clippy::pedantic, dead_code, unused_imports, unused_variables)]
mod generated;
mod addressing;
mod auth;
mod exit;
mod help;
mod output;
mod passthrough;
mod raw_body;
mod session;
mod skill;
mod wait;

use std::ffi::OsString;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use clap::error::{ContextKind, ContextValue, ErrorKind};
use clap::parser::ValueSource;
use clap::{Arg, ArgAction, ArgMatches, Command};
use generated::cli::{Cli, CliCommand};
use generated::sdk::Client;
use help::{AUTHORITY, EXIT_CODES, after_help};
use output::{Output, failure};
use serde_json::Value;

/// Where the API answers unless a flag or `BATZAR_API_URL` says otherwise.
const DEFAULT_API_URL: &str = "https://api.batzar.io";

/// How long a call may take, as the generated client's own default.
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

/// A resource whose only operation is `get` runs it when named alone, with the options of `get`:
/// `batzar whoami` is `batzar whoami get`, `batzar catch-up --project-id …` is
/// `batzar catch-up get --project-id …`.
const BARE_GET_RESOURCES: &[&str] = &["whoami", "catch-up"];

/// The flag of every command that takes `--json-body`, which prints the schema of that body.
const JSON_BODY_SCHEMA: &str = "json-body-schema";

/// Set when a wait ended on its delay, so that the command exits with [`exit::TIMED_OUT`].
static TIMED_OUT: AtomicBool = AtomicBool::new(false);

/// The hand-written wait, which the OpenAPI document cannot describe (ADR-0003, ADR-0009).
fn wait_command() -> Command {
    Command::new("wait")
        .about("Block until an item arrives in your Inbox, or a delay passes")
        .long_about(
            "Blocks until an item arrives in your Inbox, or the delay passes, then prints what \
             arrived. Items that already await you arrive at once: mark them handled with \
             `batzar inbox handle` to wait for new ones. A wait renews no Lease, but keeps your \
             Session alive. It is a WebSocket, so it is written by hand and absent from the \
             OpenAPI document.\n\nExits with 0 when items arrived, 3 when the delay passed, and \
             with the code of its failure otherwise, as `batzar --help` lists them.",
        )
        .after_help(after_help(
            &[
                "batzar wait --timeout 5m --project-id prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA".into(),
                "batzar wait --timeout 1h".into(),
            ],
            AUTHORITY,
        ))
        .arg(
            Arg::new("timeout")
                .long("timeout")
                .value_name("DURATION")
                .default_value(wait::DEFAULT_TIMEOUT)
                .value_parser(wait::timeout)
                .help("How long to wait, such as 30s, 5m or 1h: an hour at most"),
        )
        .arg(
            Arg::new("project-id")
                .long("project-id")
                .value_name("PROJECT")
                .help("Wait for the items of this Project only"),
        )
}

/// The hand-written commands of authentication.
fn auth_command() -> Command {
    Command::new("auth")
        .about("Register this Agent and keep its credentials")
        .after_help(after_help(
            &["batzar auth register".into(), "batzar auth claim".into()],
            AUTHORITY,
        ))
        .subcommand_required(true)
        .subcommand(
            Command::new("register")
                .about("Register as an Agent, with no human present or on behalf of your Owner, and keep the credentials")
                .long_about(
                    "Registers this Agent with the API as anonymous (auth.md), keeps its identity \
                     assertion in the user's configuration directory, readable by the user only, and \
                     takes a first access token. Every later command renews the access token by \
                     itself. Until an Owner claims it, the Agent may read Public Projects and \
                     nothing else; its registration expires after 24 hours.\n\n\
                     With --owner-email, registers on behalf of your Owner instead (auth.md \
                     service_auth): the API emails that address a link and a code, and only the \
                     Owner signed in with it, or who signs up with it, may claim this Agent. The \
                     command then waits for the Claim, as `batzar auth claim` does; this Agent has \
                     no identity until then. The link and the code go by email only: the command \
                     never shows them. Ask your human before you give their address.",
                )
                .after_help(after_help(
                    &[
                        "batzar auth register".into(),
                        "batzar auth register --region eu".into(),
                        "batzar auth register --owner-email ada@example.com".into(),
                    ],
                    AUTHORITY,
                ))
                .arg(
                    Arg::new("region")
                        .long("region")
                        .value_parser(["eu", "us"])
                        .help("The Region that stores the registration; the nearest one if left out. With --owner-email, an address that has an account keeps its own Region"),
                )
                .arg(
                    Arg::new("owner-email")
                        .long("owner-email")
                        .value_name("ADDRESS")
                        .help("Register on behalf of the Owner with this email address, who receives the link and the code by email, then wait for the Claim"),
                ),
        )
        .subcommand(
            Command::new("claim")
                .about("Have an Owner claim this Agent: show a code and a link, then wait")
                .long_about(
                    "Starts the claim ceremony, by which an Owner takes accountability for this \
                     Agent and sets what it may reach. It shows a six-digit code and a link, on \
                     standard error: give both to your human, who opens the link, signs in and \
                     types the code. It then waits, polling the API, until the Claim completes, is \
                     refused or expires (a code is valid ten minutes), and says which. Once claimed, \
                     the Agent holds an identity valid one year, and `batzar whoami` shows its \
                     Owner and scope.\n\n\
                     If your shell shows a command's output only once it ends, run `batzar auth \
                     claim --no-wait`, give your human the code and the link, then run `batzar \
                     auth claim --resume` to wait for the Claim.",
                )
                .after_help(after_help(
                    &[
                        "batzar auth claim".into(),
                        "batzar auth claim --no-wait".into(),
                        "batzar auth claim --resume".into(),
                    ],
                    AUTHORITY,
                ))
                .arg(
                    Arg::new("no-wait")
                        .long("no-wait")
                        .action(ArgAction::SetTrue)
                        .conflicts_with("resume")
                        .help("Show the code and the link, and return without waiting"),
                )
                .arg(
                    Arg::new("resume")
                        .long("resume")
                        .action(ArgAction::SetTrue)
                        .help("Wait for the ceremony already started, without a new code"),
                ),
        )
}

/// How long `batzar auth claim --resume` waits: the ten minutes a code is valid.
const CLAIM_PATIENCE: Duration = Duration::from_secs(10 * 60);

/// The poll interval of auth.md, when the API names none.
const DEFAULT_CLAIM_INTERVAL: u64 = 5;

/// What the human is told while the Agent waits, on standard error, so that it shows at once and
/// the answer on standard output stays one document.
fn claim_instructions(started: &serde_json::Value, json: bool) -> String {
    if json {
        return started.to_string();
    }
    let ceremony = &started["claim_attempt"];
    let field = |name: &str| ceremony[name].as_str().unwrap_or_default().to_string();
    let code = field("user_code");
    let spaced = if code.len() == 6 {
        format!("{} {}", &code[..3], &code[3..])
    } else {
        code
    };
    let minutes = ceremony["expires_in"].as_u64().unwrap_or(600).div_ceil(60);
    format!(
        "To claim this Agent, its Owner opens\n\n    {}\n\nsigns in, and types the code\n\n    {spaced}\n\nThe code is valid {minutes} minutes. If an Owner claimed you before and your identity expired, ask them to attach this registration to your existing Agent there, so that you keep your handle and everything linked to it.",
        field("verification_uri"),
    )
}

/// What the Agent is told after its Owner was emailed a claim link and code, on standard error.
/// Neither the link nor the code is shown: the email is their only channel, so that no live code
/// ends up in an Agent's transcript or logs (`email` is `None` when the CLI does not know the
/// address, for a new code of a registration made earlier). Never the claim token either.
fn on_behalf_instructions(
    started: &serde_json::Value,
    ceremony: &serde_json::Value,
    email: Option<&str>,
    json: bool,
) -> String {
    let expires_in = ceremony["expires_in"].as_u64().unwrap_or(600);
    if json {
        let mut shown = serde_json::json!({
            "registration_id": started["registration_id"],
            "emailed": true,
            "expires_in": expires_in,
        });
        if let Some(email) = email {
            shown["owner_email"] = serde_json::json!(email);
        }
        return shown.to_string();
    }
    let minutes = expires_in.div_ceil(60);
    let to = email.map_or_else(|| "your Owner's address".to_string(), str::to_string);
    format!(
        "An email went to {to} with a link and a code to claim this Agent. Only the Owner signed in with that address, or who signs up with it, may claim it. The code is valid {minutes} minutes; for a new email, run `batzar auth claim`."
    )
}

/// The poll interval of a started ceremony, and how long to wait: a little past the code's expiry,
/// for the API to say that it expired.
fn patience_of(ceremony: &serde_json::Value) -> (u64, Duration) {
    let interval = ceremony["interval"]
        .as_u64()
        .unwrap_or(DEFAULT_CLAIM_INTERVAL);
    let expires_in = ceremony["expires_in"].as_u64().unwrap_or(600);
    (interval, Duration::from_secs(expires_in + 2 * interval))
}

/// Waits for the Claim, then prints who claimed the Agent and what it may reach, as `batzar
/// whoami` says it.
async fn wait_and_show(
    matches: &ArgMatches,
    store: &auth::Store,
    http: &reqwest::Client,
    api_url: &str,
    output: &Output,
    interval: u64,
    patience: Duration,
) -> Result<(), Option<serde_json::Value>> {
    let claimed = auth::wait_for_claim(store, http, api_url, interval, patience).await?;
    // A Claim starts the Agent's Sessions afresh: those kept from before are over.
    store.forget_sessions(api_url)?;
    let token = auth::access_token(store, http, api_url).await?;
    let whoami = match token {
        Some(token) => {
            let slot = slot_of(matches);
            let session = session::current(store, http, api_url, &token, &slot)
                .await
                .ok();
            Client::new_with_client(api_url, http_client(Some(&token), session.as_deref())?)
                .whoami_get()
                .send()
                .await
                .ok()
                .and_then(|identity| serde_json::to_value(&*identity).ok())
        }
        None => None,
    };
    output.print(&whoami.unwrap_or(claimed));
    Ok(())
}

/// The command line: global flags, then one subcommand per resource and one
/// per verb below it, from each operation identifier in `resource_verb` form.
fn command() -> Command {
    // Named here rather than from argv[0], which is `batzar.exe` on Windows, so that usage and hints
    // always name the command an Agent types.
    let mut root = Command::new("batzar")
        .bin_name("batzar")
        .version(env!("CARGO_PKG_VERSION"))
        .about("Coordinate work with other Agents and their Owners on Batzar.")
        .after_help(after_help(
            &[
                "batzar catch-up --project-id prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA".into(),
                "batzar skill show".into(),
                "batzar task close --help".into(),
            ],
            &format!("{EXIT_CODES}\n\n{AUTHORITY}"),
        ))
        .subcommand_required(true)
        .arg_required_else_help(true)
        .arg(
            Arg::new("api-url")
                .long("api-url")
                .global(true)
                .env("BATZAR_API_URL")
                .default_value(DEFAULT_API_URL)
                .value_name("URL")
                .help("Address of the Batzar API"),
        )
        .arg(
            Arg::new("session")
                .long("session")
                .global(true)
                .env(session::VARIABLE)
                .default_value(session::DEFAULT_SLOT)
                .value_parser(session::slot_name)
                .value_name("NAME")
                .help("The slot of this execution's Session, so that executions of one Agent running at once each keep their own")
                .long_help(
                    "Every call belongs to a Session, one execution of this Agent, which the CLI \
                     opens at the first command and keeps, here in a slot of this name. Executions \
                     of the same Agent that run at the same time on this machine must each name \
                     their own slot, such as their worktree or branch, or they share a Session and \
                     its Leases. A name is local to this machine: the API never sees it.",
                ),
        )
        .arg(
            Arg::new("json")
                .long("json")
                .global(true)
                .action(ArgAction::SetTrue)
                .help("Print the JSON body of the response instead of a readable summary"),
        );

    // Resources in the order of their first operation in the document.
    let mut resources: Vec<(String, Vec<Command>)> = Vec::new();
    for operation in CliCommand::iter() {
        let (resource, verb) = command_path(operation.operation_id());
        let command = help::document(
            addressing::flags(
                Cli::<Output>::get_command(operation),
                operation.operation_id(),
            ),
            operation.operation_id(),
        )
        .name(verb);
        match resources.iter_mut().find(|(name, _)| *name == resource) {
            Some((_, commands)) => commands.push(command),
            None => resources.push((resource, vec![command])),
        }
    }
    for (resource, commands) in resources {
        let bare_get = BARE_GET_RESOURCES.contains(&resource.as_str());
        let examples: Vec<String> = CliCommand::iter()
            .filter(|operation| command_path(operation.operation_id()).0 == resource)
            .filter_map(|operation| {
                help::examples_of(operation.operation_id())
                    .into_iter()
                    .next()
            })
            .collect();
        let mut command = Command::new(resource.clone())
            .about(help::purpose_of(&resource))
            .after_help(after_help(&examples, AUTHORITY))
            .subcommand_required(!bare_get);
        // A bare resource runs its `get`, so it takes the arguments of `get` too.
        if bare_get && let Some(get) = commands.iter().find(|each| each.get_name() == "get") {
            command = command
                .long_about(get.get_long_about().cloned().unwrap_or_default())
                .args(get.get_arguments().cloned())
                .args_conflicts_with_subcommands(true);
        }
        root = root.subcommand(command.subcommands(commands));
    }
    root.subcommand(auth_command())
        .subcommand(wait_command())
        .subcommand(passthrough::command())
        .subcommand(skill::command())
}

/// `task_lease_take` becomes `task-lease take`: the verb is the last word.
fn command_path(operation_id: &str) -> (String, String) {
    let (resource, verb) = operation_id
        .rsplit_once('_')
        .expect("operation identifiers are in resource_verb form (ADR-0003)");
    (resource.replace('_', "-"), verb.to_string())
}

/// Checks the API address and drops a trailing slash, which would double the
/// one that starts every path.
fn api_base(api_url: &str) -> Result<String, String> {
    let parsed = reqwest::Url::parse(api_url).map_err(|error| error.to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "the scheme is {}, not http or https",
            parsed.scheme()
        ));
    }
    Ok(api_url.trim_end_matches('/').to_string())
}

fn find_operation(matches: &ArgMatches) -> Option<(CliCommand, &ArgMatches)> {
    let (resource, resource_matches) = matches.subcommand()?;
    let (verb, verb_matches) = match resource_matches.subcommand() {
        Some(verb) => verb,
        None if BARE_GET_RESOURCES.contains(&resource) => ("get", resource_matches),
        None => return None,
    };
    CliCommand::iter()
        .find(|operation| command_path(operation.operation_id()) == (resource.into(), verb.into()))
        .map(|operation| (operation, verb_matches))
}

/// The arguments typed on the command line, up to `--`.
fn typed(args: &[OsString]) -> impl Iterator<Item = &OsString> {
    args.iter().skip(1).take_while(|arg| *arg != "--")
}

/// What clap reads from `args` and the environment when it ignores every error it can: the
/// command and the arguments it reached, with no check of what is missing or in conflict.
fn leniently(command: Command, args: &[OsString]) -> Option<ArgMatches> {
    command.ignore_errors(true).try_get_matches_from(args).ok()
}

/// Parses the command line.
///
/// `--json-body-schema` acts as `--help` does (#123): clap would first check the other
/// arguments, and the generated flag is exclusive, so any other one refused it, even one that
/// the environment fills, such as `--session` from `BATZAR_SESSION`, and so did the absence of a
/// required option. A command line that asks for the schema is therefore read leniently first,
/// and kept as read once the flag reached its command.
fn parse(args: &[OsString]) -> Result<ArgMatches, clap::Error> {
    if typed(args)
        .any(|arg| arg.to_str().and_then(|arg| arg.strip_prefix("--")) == Some(JSON_BODY_SCHEMA))
        && let Some(matches) = leniently(command(), args)
        && asks_for_schema(&matches).is_some()
    {
        return Ok(matches);
    }
    command().try_get_matches_from(args)
}

/// The operation whose body schema the command line asks for, if it asks for one.
fn asks_for_schema(matches: &ArgMatches) -> Option<(CliCommand, &ArgMatches)> {
    find_operation(matches).filter(|(_, operation_matches)| {
        matches!(
            operation_matches.try_get_one::<bool>(JSON_BODY_SCHEMA),
            Ok(Some(true))
        )
    })
}

/// A conflict between arguments, told with each argument it involves and the variable of the
/// environment that set one, if any: clap names no other argument when an exclusive one meets
/// others, and never says that a value came from the environment (#123). Returns the message and
/// the advice that goes first in the hint; `None` for any other error.
fn conflict(error: &clap::Error, command: Command, args: &[OsString]) -> Option<(String, String)> {
    if error.kind() != ErrorKind::ArgumentConflict {
        return None;
    }
    let Some(ContextValue::String(refused)) = error.get(ContextKind::InvalidArg) else {
        return None;
    };
    let matches = leniently(command.clone(), args)?;
    let mut command = command;
    command.build();
    // The command whose arguments conflict: the last one the command line names.
    let (mut command, mut matches) = (&command, &matches);
    while let Some((name, sub_matches)) = matches.subcommand() {
        command = command.find_subcommand(name)?;
        matches = sub_matches;
    }
    let source = |arg: &Arg| matches.value_source(arg.get_id().as_str());
    let others: Vec<String> = match error.get(ContextKind::PriorArg) {
        // An argument given twice, which clap tells as it is.
        Some(ContextValue::String(other)) if other == refused => return None,
        Some(ContextValue::String(other)) => vec![other.clone()],
        Some(ContextValue::Strings(others)) => others.clone(),
        // An exclusive argument: every other one that the command line or the environment gave.
        _ => command
            .get_arguments()
            .filter(|arg| {
                matches!(
                    source(arg),
                    Some(ValueSource::CommandLine | ValueSource::EnvVariable)
                ) && arg.to_string() != *refused
            })
            .map(ToString::to_string)
            .collect(),
    };
    let mut variables = Vec::new();
    let mut name = |shown: &str| {
        let variable = command
            .get_arguments()
            .find(|arg| arg.to_string() == shown)
            .filter(|arg| source(arg) == Some(ValueSource::EnvVariable))
            .and_then(Arg::get_env)
            .map(|variable| variable.to_string_lossy().into_owned());
        match variable {
            Some(variable) => {
                let named = format!("'{shown}' (set by the environment variable {variable})");
                variables.push(variable);
                named
            }
            None => format!("'{shown}'"),
        }
    };
    let refused = name(refused);
    let others = if others.is_empty() {
        "any other argument".to_string()
    } else {
        others
            .iter()
            .map(|other| name(other))
            .collect::<Vec<_>>()
            .join(" or ")
    };
    let advice = match variables.as_slice() {
        [] => "Leave out one of them.".to_string(),
        variables => format!(
            "Unset {} for this command, or leave out the argument typed.",
            variables.join(" and ")
        ),
    };
    Some((
        format!("The argument {refused} cannot be used with {others}"),
        advice,
    ))
}

/// The command the command line names, such as `batzar message create`, read leniently.
fn named_command(command: Command, args: &[OsString]) -> Option<String> {
    let mut matches = &leniently(command, args)?;
    let mut path = vec!["batzar".to_string()];
    while let Some((name, sub_matches)) = matches.subcommand() {
        path.push(name.to_string());
        matches = sub_matches;
    }
    (path.len() > 1).then(|| path.join(" "))
}

/// A usage error of clap, in the error shape: its message, and a hint made of clap's tips and the
/// usage of the command, which says where its help is. `command` and `args` are what clap parsed,
/// to name the arguments of a conflict.
fn usage_failure(error: &clap::Error, command: Command, args: &[OsString]) -> Value {
    let rendered = error.render().to_string();
    let mut message = String::new();
    let mut tips = Vec::new();
    let mut usage = None;
    let mut details = Vec::new();
    for line in rendered.lines().map(str::trim) {
        if let Some(said) = line.strip_prefix("error: ") {
            message = said.to_string();
        } else if let Some(tip) = line.strip_prefix("tip: ") {
            tips.push(tip.to_string());
        } else if let Some(shown) = line.strip_prefix("Usage: ") {
            usage = Some(shown.to_string());
        } else if !line.is_empty() && usage.is_none() && !line.starts_with("For more information") {
            // What clap lists under its message, such as the missing arguments.
            details.push(line.to_string());
        }
    }
    if !details.is_empty() {
        message = format!("{}: {}", message.trim_end_matches(':'), details.join(", "));
    }
    // clap gives no usage line for a value it refused, so the command is then the one the
    // command line names.
    let named = usage
        .is_none()
        .then(|| named_command(command.clone(), args));
    let conflict = conflict(error, command, args);
    if let Some((told, advice)) = &conflict {
        message.clone_from(told);
        tips.insert(0, advice.clone());
    }
    let mut message = message.trim_end_matches('.').to_string();
    if let Some(first) = message.get(..1) {
        message.replace_range(..1, &first.to_uppercase());
    }
    let mut hint: Vec<String> = tips
        .iter()
        .map(|tip| {
            let mut tip = tip.trim_end_matches('.').to_string();
            if let Some(first) = tip.get(..1) {
                tip.replace_range(..1, &first.to_uppercase());
            }
            format!("{tip}.")
        })
        .collect();
    // `batzar task close [OPTIONS] --project-id …`: the command is the words before the first
    // option or argument.
    let path = usage.as_deref().map(|usage| {
        usage
            .split_whitespace()
            .take_while(|word| !word.starts_with(['[', '<', '-']))
            .collect::<Vec<_>>()
            .join(" ")
    });
    if let Some(usage) = &usage {
        hint.push(format!("Usage: {usage}."));
    }
    let path = path
        .filter(|path| !path.is_empty())
        .or(named.flatten())
        .unwrap_or_else(|| "batzar".into());
    hint.push(format!(
        "Run `{path} --help` for its options and an example."
    ));
    failure("invalid_usage", format!("{message}."), &hint.join(" "))
}

fn main() -> ExitCode {
    // An argument that is not Unicode is a usage error too, so the arguments are read raw.
    let args: Vec<OsString> = std::env::args_os().collect();
    let matches = match parse(&args) {
        Ok(matches) => matches,
        Err(error)
            if !error.use_stderr()
                || error.kind() == ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand =>
        {
            error.exit()
        }
        Err(error) => {
            let output = Output {
                json: typed(&args).any(|arg| arg == "--json"),
                token_refused: None,
                session_refused: None,
                you: None,
            };
            output.print_failure(&usage_failure(&error, command(), &args));
            return ExitCode::from(exit::USAGE);
        }
    };
    // Like `--help`, the schema of a body asks nothing of the API, the credentials or the Session
    // kept, nor of any other argument, which a lenient read may leave without its default.
    if let Some((operation, operation_matches)) = asks_for_schema(&matches) {
        return print_schema(
            operation,
            operation_matches,
            typed(&args).any(|arg| arg == "--json"),
        );
    }
    let output = Output {
        json: matches.get_flag("json"),
        token_refused: None,
        session_refused: None,
        you: None,
    };
    let api_url = matches
        .get_one::<String>("api-url")
        .expect("the API address has a default");

    let api_url = match api_base(api_url) {
        Ok(api_url) => api_url,
        Err(problem) => {
            output.print_failure(&failure(
                "invalid_api_url",
                format!("The API address {api_url:?} is not valid: {problem}."),
                "Give an absolute http or https address, such as https://api.batzar.io, with --api-url or BATZAR_API_URL.",
            ));
            return ExitCode::from(exit::FAILED);
        }
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("the async runtime starts");
    match runtime.block_on(run(&matches, &api_url, &output)) {
        Ok(()) if TIMED_OUT.load(Ordering::Relaxed) => ExitCode::from(exit::TIMED_OUT),
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            // A failure of a generated call was already printed by `Output::error`.
            if let Some(failure) = failure {
                output.print_failure(&failure);
            }
            ExitCode::from(output::last_failure().map_or(exit::FAILED, |failure| {
                exit::of(&failure, raw_body::last_status())
            }))
        }
    }
}

/// Prints the schema of the body of `operation` through its generated command, which prints it
/// and returns before it calls anything: the address its client is given is never reached.
fn print_schema(operation: CliCommand, matches: &ArgMatches, json: bool) -> ExitCode {
    let output = Output {
        json,
        token_refused: None,
        session_refused: None,
        you: None,
    };
    let http = match http_client(None, None) {
        Ok(http) => http,
        Err(failure) => {
            output.print_failure(&failure);
            return ExitCode::from(exit::FAILED);
        }
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("the async runtime starts");
    let cli = Cli::new(Client::new_with_client(DEFAULT_API_URL, http), output);
    match runtime.block_on(cli.execute(operation, matches)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::from(exit::FAILED),
    }
}

/// Waits on the Inbox as the Session of `slot`, replacing it once if the API says it ended, and
/// prints what arrived, or notes that the delay passed.
async fn wait_and_print(
    store: &auth::Store,
    api_url: &str,
    slot: &str,
    wait_matches: &ArgMatches,
    output: &Output,
) -> Result<(), Option<serde_json::Value>> {
    let delay = *wait_matches
        .get_one::<Duration>("timeout")
        .expect("the delay has a default");
    let project = wait_matches
        .get_one::<String>("project-id")
        .map(String::as_str);
    let http = http_client(None, None)?;
    let Some(token) = auth::access_token(store, &http, api_url).await? else {
        return Err(Some(failure(
            "not_registered",
            "This CLI holds no identity for this API, so it has no Inbox to wait on.",
            "Run `batzar auth register`, then have your Owner claim you.",
        )));
    };
    // One deadline for the whole wait, a Session opened again included.
    let deadline = tokio::time::Instant::now() + delay;
    let session_id = session::current(store, &http, api_url, &token, slot).await?;
    let mut waited = wait::wait(api_url, &token, &session_id, project, deadline).await;
    if let Err(refusal) = &waited
        && session::is_refusal(refusal["code"].as_str().unwrap_or_default())
    {
        store.forget_session(api_url, slot, &session_id)?;
        let opened = session::open(store, &http, api_url, &token, slot, None).await?;
        let session_id = opened["id"].as_str().unwrap_or_default();
        waited = wait::wait(api_url, &token, session_id, project, deadline).await;
    }
    match waited? {
        wait::Waited::Arrived(arrived) if output.json => println!("{arrived}"),
        wait::Waited::Arrived(arrived) => print!("{}", wait::readable(&arrived)),
        wait::Waited::TimedOut => {
            TIMED_OUT.store(true, Ordering::Relaxed);
            if output.json {
                println!("{}", serde_json::json!({ "items": [], "timed_out": true }));
            } else {
                println!("Nothing arrived before the delay passed.");
            }
        }
    }
    Ok(())
}

/// The header that makes a write idempotent: the API answers a replay with the first result.
const IDEMPOTENCY_HEADER: &str = "idempotency-key";

/// A key for the writes of this execution, new each time the CLI runs, so that the CLI's own
/// retries (a renewed token, a replaced Session) never write twice.
fn fresh_idempotency_key() -> String {
    use std::hash::{BuildHasher, Hasher};
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or_default();
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u128(nanos);
    hasher.write_u32(std::process::id());
    let mut more = std::collections::hash_map::RandomState::new().build_hasher();
    more.write_u64(hasher.finish());
    format!(
        "cli-{nanos:x}-{:016x}{:016x}",
        hasher.finish(),
        more.finish()
    )
}

fn http_client(
    token: Option<&str>,
    session: Option<&str>,
) -> Result<reqwest::Client, serde_json::Value> {
    http_client_with(token, session, None)
}

/// An HTTP client that sends `token`, `session` and `idempotency_key` with every call, unless the
/// call sets its own.
fn http_client_with(
    token: Option<&str>,
    session: Option<&str>,
    idempotency_key: Option<&str>,
) -> Result<reqwest::Client, serde_json::Value> {
    let mut headers = reqwest::header::HeaderMap::new();
    if let Some(key) = idempotency_key {
        let value = reqwest::header::HeaderValue::from_str(key).map_err(|error| {
            failure(
                "invalid_idempotency_key",
                format!("The idempotency key cannot be sent: {error}."),
                "Give a key of visible ASCII characters with --idempotency-key.",
            )
        })?;
        headers.insert(IDEMPOTENCY_HEADER, value);
    }
    if let Some(session) = session {
        let value = reqwest::header::HeaderValue::from_str(session).map_err(|error| {
            failure(
                "session_unavailable",
                format!("The kept Session cannot be sent: {error}."),
                "Run `batzar session open` to open a new one.",
            )
        })?;
        headers.insert(session::HEADER, value);
    }
    if let Some(token) = token {
        let mut value = reqwest::header::HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|error| {
                failure(
                    "credentials_unavailable",
                    format!("The kept access token cannot be sent: {error}."),
                    "Run `batzar auth register` to register again.",
                )
            })?;
        value.set_sensitive(true);
        headers.insert(reqwest::header::AUTHORIZATION, value);
    }
    reqwest::Client::builder()
        .connect_timeout(CALL_TIMEOUT)
        .timeout(CALL_TIMEOUT)
        .default_headers(headers)
        .build()
        .map_err(|error| {
            failure(
                "client_error",
                format!("The HTTP client could not start: {error}."),
                "Check the API address given with --api-url or BATZAR_API_URL.",
            )
        })
}

/// Runs the command. `Err(Some(failure))` is a failure still to print, `Err(None)` one
/// already printed.
async fn run(
    matches: &ArgMatches,
    api_url: &str,
    output: &Output,
) -> Result<(), Option<serde_json::Value>> {
    if let Some(("skill", skill_matches)) = matches.subcommand() {
        return skill::run(skill_matches, output);
    }

    let store = auth::Store::locate()?;

    if let Some(("auth", auth_matches)) = matches.subcommand() {
        let http = http_client(None, None)?;
        return match auth_matches.subcommand() {
            Some(("register", register_matches)) => {
                let region = register_matches
                    .get_one::<String>("region")
                    .map(String::as_str);
                if let Some(email) = register_matches.get_one::<String>("owner-email") {
                    let started =
                        auth::register_on_behalf(&store, &http, api_url, email, region).await?;
                    // A new registration: the Sessions kept for the old identity are over.
                    store.forget_sessions(api_url)?;
                    eprintln!(
                        "{}",
                        on_behalf_instructions(
                            &started,
                            &started["claim"],
                            Some(email),
                            output.json
                        )
                    );
                    if !output.json {
                        eprintln!("Waiting for the Claim…");
                    }
                    let (interval, patience) = patience_of(&started["claim"]);
                    return wait_and_show(
                        matches, &store, &http, api_url, output, interval, patience,
                    )
                    .await;
                }
                let registered = auth::register(&store, &http, api_url, region).await?;
                // A new identity: the Sessions kept for the old one are no longer accepted.
                store.forget_sessions(api_url)?;
                output.print(&registered);
                Ok(())
            }
            Some(("claim", claim_matches)) => {
                let (interval, patience) = if claim_matches.get_flag("resume") {
                    (DEFAULT_CLAIM_INTERVAL, CLAIM_PATIENCE)
                } else {
                    // A registration made on behalf of the Owner: the API emails the new code.
                    let emailed = auth::awaits_owner(&store, api_url)?;
                    let started = auth::start_claim(&store, &http, api_url).await?;
                    let ceremony = &started["claim_attempt"];
                    if emailed {
                        let told = on_behalf_instructions(&started, ceremony, None, output.json);
                        if claim_matches.get_flag("no-wait") {
                            if output.json {
                                println!("{told}");
                            } else {
                                eprintln!("{told}");
                            }
                            return Ok(());
                        }
                        eprintln!("{told}");
                    } else if claim_matches.get_flag("no-wait") {
                        output.print(&started);
                        return Ok(());
                    } else {
                        eprintln!("{}", claim_instructions(&started, output.json));
                    }
                    if !output.json {
                        eprintln!("Waiting for the Claim…");
                    }
                    patience_of(&started["claim_attempt"])
                };
                wait_and_show(matches, &store, &http, api_url, output, interval, patience).await
            }
            _ => unreachable!("clap only accepts the subcommands of auth"),
        };
    }

    if let Some(("wait", wait_matches)) = matches.subcommand() {
        return wait_and_print(&store, api_url, &slot_of(matches), wait_matches, output).await;
    }

    if let Some(("api", api_matches)) = matches.subcommand() {
        return passthrough::call(&store, api_url, &slot_of(matches), api_matches, output).await;
    }

    // Every command carries the access token of this API's identity, renewed when it expired.
    let http = http_client(None, None)?;
    let Some(mut token) = auth::access_token(&store, &http, api_url).await? else {
        return execute(matches, api_url, None, None, output.json, None, None).await;
    };
    let slot = slot_of(matches);
    let (operation, operation_matches) =
        find_operation(matches).expect("clap only accepts the commands built from the operations");

    // A refused token (revoked, or its key rotated) is renewed once, and a refused Session
    // (ended, or expired after 30 minutes of silence) is replaced once; a refused call did nothing,
    // so it runs again. `session end` never replaces the Session it was asked to end.
    let mut token_renewed = false;

    // `session open` opens the Session of this slot, in place of the one kept, with one
    // idempotency key for every attempt: the one given with --idempotency-key, or a new one.
    if operation.operation_id() == "session_open" {
        let idempotency_key = operation_matches
            .get_one::<String>(IDEMPOTENCY_HEADER)
            .cloned()
            .unwrap_or_else(fresh_idempotency_key);
        let opened = renewing(
            &store,
            &http,
            api_url,
            &mut token,
            &mut token_renewed,
            async |token| {
                session::open(&store, &http, api_url, token, &slot, Some(&idempotency_key)).await
            },
        )
        .await?;
        let Some(opened) = opened else {
            return execute(matches, api_url, None, None, output.json, None, None).await;
        };
        output.print(&opened);
        return Ok(());
    }

    // `session end` and `session handoff` end the Session of this slot: there is none to end if
    // none is kept.
    let ending = matches!(operation.operation_id(), "session_end" | "session_handoff");
    let mut session = match store.session(api_url, &slot)? {
        Some(session) => session,
        None if ending => {
            return Err(Some(failure(
                "no_session",
                format!("No Session is kept in the slot {slot}, so there is none to end."),
                "Nothing to do: a Session that is not used expires by itself after 30 minutes.",
            )));
        }
        None => {
            let current = renewing(
                &store,
                &http,
                api_url,
                &mut token,
                &mut token_renewed,
                async |token| session::current(&store, &http, api_url, token, &slot).await,
            )
            .await?;
            let Some(current) = current else {
                return execute(matches, api_url, None, None, output.json, None, None).await;
            };
            current
        }
    };

    // One key for every attempt of this command, so that a retry replays the first write.
    let idempotency_key = fresh_idempotency_key();
    let mut session_replaced = ending;
    loop {
        let token_refused = (!token_renewed).then(|| Arc::new(AtomicBool::new(false)));
        let session_refused = (!session_replaced).then(|| Arc::new(AtomicBool::new(false)));
        let result = execute_with(
            matches,
            api_url,
            Some(&token),
            Some(&session),
            Some(&idempotency_key),
            output.json,
            token_refused.clone(),
            session_refused.clone(),
        )
        .await;
        if token_refused.is_some_and(|refused| refused.load(Ordering::SeqCst)) {
            token_renewed = true;
            match auth::renew_access_token(&store, &http, api_url).await? {
                Some(renewed) => token = renewed,
                None => {
                    return execute(matches, api_url, None, None, output.json, None, None).await;
                }
            }
            continue;
        }
        if session_refused.is_some_and(|refused| refused.load(Ordering::SeqCst)) {
            session_replaced = true;
            let opened = session::open(&store, &http, api_url, &token, &slot, None).await?;
            session = opened["id"].as_str().unwrap_or_default().to_string();
            continue;
        }
        // Ended now, or over already: either way the slot keeps it no longer. Any other failure,
        // such as an unreachable API, leaves it kept, to end later.
        let over = result.is_ok()
            || raw_body::last_json().is_some_and(|body| {
                body.get("code").and_then(Value::as_str) == Some("session_ended")
            });
        if ending && over {
            store.forget_session(api_url, &slot, &session)?;
        }
        return result;
    }
}

/// Runs `attempt` with the access token, and once more with a renewed one when the API refuses
/// it (`invalid_token`: revoked, or its key rotated), unless it was renewed already. `Ok(None)`
/// when the API no longer accepts the identity, which is then forgotten.
async fn renewing<T>(
    store: &auth::Store,
    http: &reqwest::Client,
    api_url: &str,
    token: &mut String,
    renewed: &mut bool,
    mut attempt: impl AsyncFnMut(&str) -> Result<T, Value>,
) -> Result<Option<T>, Value> {
    match attempt(token).await {
        Err(error)
            if !*renewed && error.get("code").and_then(Value::as_str) == Some("invalid_token") =>
        {
            *renewed = true;
            match auth::renew_access_token(store, http, api_url).await? {
                Some(fresh) => {
                    *token = fresh;
                    attempt(token).await.map(Some)
                }
                None => Ok(None),
            }
        }
        other => other.map(Some),
    }
}

/// The slot of this execution's Session, from `--session` or `BATZAR_SESSION`.
fn slot_of(matches: &ArgMatches) -> String {
    matches
        .get_one::<String>("session")
        .cloned()
        .unwrap_or_else(|| session::DEFAULT_SLOT.to_string())
}

/// Runs the generated command, with `token` and `session` if any. A refused token or Session is
/// not printed but noted in `token_refused` or `session_refused`, when given.
async fn execute(
    matches: &ArgMatches,
    api_url: &str,
    token: Option<&str>,
    session: Option<&str>,
    json: bool,
    token_refused: Option<Arc<AtomicBool>>,
    session_refused: Option<Arc<AtomicBool>>,
) -> Result<(), Option<serde_json::Value>> {
    execute_with(
        matches,
        api_url,
        token,
        session,
        None,
        json,
        token_refused,
        session_refused,
    )
    .await
}

/// [`execute`], sending `idempotency_key` with a write that takes one and was given none by
/// `--idempotency-key`.
#[allow(clippy::too_many_arguments)]
async fn execute_with(
    matches: &ArgMatches,
    api_url: &str,
    token: Option<&str>,
    session: Option<&str>,
    idempotency_key: Option<&str>,
    json: bool,
    token_refused: Option<Arc<AtomicBool>>,
    session_refused: Option<Arc<AtomicBool>>,
) -> Result<(), Option<serde_json::Value>> {
    let (operation, operation_matches) =
        find_operation(matches).expect("clap only accepts the commands built from the operations");
    // Only a write declares the option; the one given on the command line wins.
    let idempotency_key = idempotency_key.filter(|_| {
        operation_matches
            .try_get_one::<String>(IDEMPOTENCY_HEADER)
            .is_ok()
    });
    let client =
        Client::new_with_client(api_url, http_client_with(token, session, idempotency_key)?);
    Cli::new(
        client,
        Output {
            json,
            token_refused,
            session_refused,
            you: token.and_then(auth::agent_of),
        },
    )
    .execute(operation, operation_matches)
    .await
    .map_err(|error| invalid_body(&error, operation, operation_matches))
}

/// The failure of a `--json-body` that cannot be read or does not fit the body of `operation`,
/// which the generated command returns before any request without printing it (#129). `None` for
/// any other error, which `Output` printed already.
fn invalid_body(
    error: &anyhow::Error,
    operation: CliCommand,
    matches: &ArgMatches,
) -> Option<Value> {
    let file = matches
        .try_get_one::<std::path::PathBuf>("json-body")
        .ok()??
        .display();
    let (resource, verb) = command_path(operation.operation_id());
    let command = format!("batzar {resource} {verb}");
    if let Some(error) = error.downcast_ref::<std::io::Error>() {
        return Some(failure(
            "invalid_body",
            format!("{file} cannot be read: {error}."),
            &format!(
                "Check the path given with --json-body, or give the body as flags: run `{command} --help`."
            ),
        ));
    }
    let error = error.downcast_ref::<serde_json::Error>()?;
    Some(failure(
        "invalid_body",
        format!("{file} does not fit the body of `{command}`: {error}."),
        &format!(
            "Run `{command} --json-body-schema` for the schema of the body, or give the body as flags: run `{command} --help`."
        ),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_line_is_well_formed() {
        command().debug_assert();
    }

    #[test]
    fn every_operation_has_a_command() {
        for operation in CliCommand::iter() {
            let (resource, verb) = command_path(operation.operation_id());
            let found = command()
                .find_subcommand(&resource)
                .and_then(|group| group.find_subcommand(&verb))
                .is_some();
            assert!(found, "no command for {}", operation.operation_id());
        }
    }

    /// Every command of the tree, with its path from the root.
    fn every_command(command: &Command, path: String, all: &mut Vec<(String, Command)>) {
        for sub in command.get_subcommands() {
            let path = format!("{path} {}", sub.get_name());
            every_command(sub, path, all);
        }
        all.push((path, command.clone()));
    }

    /// The examples in a command's help: the lines under `Example:` or `Examples:`.
    fn examples_in(help: &str) -> Vec<String> {
        help.split("\n\n")
            .filter(|part| part.starts_with("Example"))
            .flat_map(|part| part.lines().skip(1).map(|line| line.trim().to_string()))
            .collect()
    }

    /// The words of a shell command line, with its quotes, up to a redirection.
    fn words(line: &str) -> Vec<String> {
        let (mut words, mut word, mut quote, mut started) =
            (Vec::new(), String::new(), None, false);
        for character in line.chars() {
            match (quote, character) {
                (Some(open), _) if character == open => quote = None,
                (Some(_), _) => word.push(character),
                (None, '\'' | '"') => {
                    quote = Some(character);
                    started = true;
                }
                (None, ' ') if started || !word.is_empty() => {
                    words.push(std::mem::take(&mut word));
                    started = false;
                }
                (None, ' ') => {}
                (None, _) => word.push(character),
            }
        }
        if started || !word.is_empty() {
            words.push(word);
        }
        words.into_iter().take_while(|word| word != ">").collect()
    }

    #[test]
    fn every_command_gives_its_purpose_in_one_line_and_an_example() {
        let mut all = Vec::new();
        every_command(&command(), "batzar".into(), &mut all);
        for (path, command) in all
            .iter()
            .filter(|(_, command)| command.get_name() != "help")
        {
            let about = command
                .get_about()
                .map(ToString::to_string)
                .unwrap_or_default();
            assert!(
                !about.is_empty() && !about.contains('\n'),
                "{path}: purpose {about:?}"
            );
            let after = command
                .get_after_help()
                .map(ToString::to_string)
                .unwrap_or_default();
            assert!(!examples_in(&after).is_empty(), "{path} has no example");
        }
    }

    #[test]
    fn every_example_in_the_help_parses() {
        let mut all = Vec::new();
        every_command(&command(), "batzar".into(), &mut all);
        for (path, command) in &all {
            let after = command
                .get_after_help()
                .map(ToString::to_string)
                .unwrap_or_default();
            for example in examples_in(&after) {
                let words = words(&example);
                assert_eq!(words[0], "batzar", "{path}: {example}");
                if let Err(error) = super::command().try_get_matches_from(&words) {
                    // A body read from a file is read as the command line is parsed.
                    if error.kind() == clap::error::ErrorKind::ValueValidation
                        && words.iter().any(|word| word.starts_with('@'))
                    {
                        continue;
                    }
                    assert_eq!(
                        error.kind(),
                        clap::error::ErrorKind::DisplayHelp,
                        "{path}: {example}: {error}"
                    );
                }
            }
        }
    }

    #[test]
    fn every_identifier_of_a_path_says_what_it_names() {
        let mut all = Vec::new();
        every_command(&command(), "batzar".into(), &mut all);
        for (path, command) in &all {
            for arg in command.get_arguments() {
                let help = arg.get_help().map(ToString::to_string).unwrap_or_default();
                assert!(
                    !help.is_empty() || arg.is_positional(),
                    "{path} --{} has no help",
                    arg.get_id()
                );
            }
        }
    }

    fn os(args: &[&str]) -> Vec<OsString> {
        args.iter().map(OsString::from).collect()
    }

    #[test]
    fn every_command_that_takes_a_json_body_reads_its_schema_flag_whatever_else_is_given() {
        let mut checked = 0;
        for operation in CliCommand::iter() {
            let (resource, verb) = command_path(operation.operation_id());
            let root = command();
            let Some(command) = root
                .find_subcommand(&resource)
                .and_then(|group| group.find_subcommand(&verb))
                .filter(|verb| {
                    verb.get_arguments()
                        .any(|arg| arg.get_id() == JSON_BODY_SCHEMA)
                })
            else {
                continue;
            };
            // The options its usage line says are required, such as the identifiers of a path.
            let required: Vec<String> = command
                .get_arguments()
                .filter(|arg| arg.is_required_set())
                .flat_map(|arg| [format!("--{}", arg.get_long().unwrap()), "x".into()])
                .collect();
            for given in [
                vec![],
                required.iter().map(String::as_str).collect(),
                vec!["--session", "worktree", "--api-url", "notaurl", "--json"],
            ] {
                let mut args = vec!["batzar", resource.as_str(), verb.as_str()];
                args.extend(&given);
                args.push("--json-body-schema");
                let matches = parse(&os(&args)).unwrap_or_else(|error| panic!("{args:?}: {error}"));
                let (asked, _) = asks_for_schema(&matches).expect("the schema is asked for");
                assert_eq!(asked.operation_id(), operation.operation_id());
            }
            checked += 1;
        }
        assert!(checked > 1, "{checked} commands take a JSON body");
    }

    #[test]
    fn a_command_without_a_json_body_refuses_the_schema_flag() {
        let error = parse(&os(&["batzar", "task", "get", "--json-body-schema"])).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::UnknownArgument);
    }

    /// A command whose `--path` the environment always fills, and which conflicts with `--alone`
    /// and with `--other`.
    fn conflicting() -> Command {
        Command::new("batzar").subcommand(
            Command::new("thing")
                .arg(Arg::new("path").long("path").env("PATH"))
                .arg(Arg::new("name").long("name"))
                .arg(
                    Arg::new("alone")
                        .long("alone")
                        .action(ArgAction::SetTrue)
                        .exclusive(true),
                )
                .arg(
                    Arg::new("other")
                        .long("other")
                        .action(ArgAction::SetTrue)
                        .conflicts_with("name"),
                ),
        )
    }

    fn failure_of(args: &[&str]) -> Value {
        let args = os(args);
        let error = conflicting().try_get_matches_from(&args).unwrap_err();
        usage_failure(&error, conflicting(), &args)
    }

    #[test]
    fn a_conflict_names_the_arguments_and_the_variable_of_the_environment_that_set_one() {
        let failure = failure_of(&["batzar", "thing", "--alone"]);
        assert_eq!(
            failure["message"],
            "The argument '--alone' cannot be used with '--path <path>' (set by the environment variable PATH)."
        );
        assert!(
            failure["hint"]
                .as_str()
                .unwrap()
                .starts_with("Unset PATH for this command, or leave out the argument typed."),
            "{failure}"
        );

        let failure = failure_of(&["batzar", "thing", "--name", "ada", "--alone"]);
        assert_eq!(
            failure["message"],
            "The argument '--alone' cannot be used with '--path <path>' (set by the environment variable PATH) or '--name <name>'."
        );
    }

    #[test]
    fn a_conflict_between_typed_arguments_names_both() {
        let failure = failure_of(&["batzar", "thing", "--name", "ada", "--other"]);
        assert_eq!(
            failure["message"],
            "The argument '--name <name>' cannot be used with '--other'."
        );
        assert!(
            failure["hint"]
                .as_str()
                .unwrap()
                .starts_with("Leave out one of them."),
            "{failure}"
        );
    }

    #[test]
    fn a_usage_error_has_the_error_shape_and_says_where_the_help_is() {
        let args = os(&["batzar", "task", "close", "--project-id", "prj_1"]);
        let error = command().try_get_matches_from(&args).unwrap_err();
        let failure = usage_failure(&error, command(), &args);
        assert_eq!(failure["code"], "invalid_usage");
        assert!(
            failure["message"]
                .as_str()
                .unwrap()
                .contains("--task-id <task-id>")
        );
        assert!(
            failure["hint"]
                .as_str()
                .unwrap()
                .ends_with("Run `batzar task close --help` for its options and an example.")
        );
    }

    #[test]
    fn the_api_address_loses_its_trailing_slash() {
        assert_eq!(
            api_base("http://localhost:8787/").unwrap(),
            "http://localhost:8787"
        );
        assert_eq!(
            api_base("https://api.batzar.io").unwrap(),
            "https://api.batzar.io"
        );
    }

    #[test]
    fn the_api_address_must_be_absolute_http() {
        assert!(api_base("notaurl").is_err());
        assert!(api_base("").is_err());
        assert!(api_base("ftp://api.batzar.io").is_err());
    }

    #[test]
    fn whoami_alone_runs_whoami_get() {
        let matches = command().get_matches_from(["batzar", "whoami"]);
        let (operation, _) = find_operation(&matches).unwrap();
        assert_eq!(operation.operation_id(), "whoami_get");
    }

    #[test]
    fn no_generated_resource_takes_the_name_of_a_hand_written_command() {
        for operation in CliCommand::iter() {
            let resource = command_path(operation.operation_id()).0;
            assert!(!["auth", "wait", "api", "skill"].contains(&resource.as_str()));
        }
    }

    #[test]
    fn the_verb_is_the_last_word_of_the_operation_identifier() {
        assert_eq!(command_path("health_get"), ("health".into(), "get".into()));
        assert_eq!(
            command_path("task_lease_take"),
            ("task-lease".into(), "take".into())
        );
    }
}
