//! The `batzar` command line.
//!
//! The commands for API operations are generated from the OpenAPI document
//! into `src/generated/` by `cargo xtask generate` (ADR-0003). This file and
//! `src/output.rs` are written by hand: global flags, the naming of commands
//! and the output. `src/auth.rs` holds authentication, also by hand.

#[rustfmt::skip]
#[allow(clippy::all, clippy::pedantic, dead_code, unused_imports, unused_variables)]
mod generated;
mod auth;
mod output;
mod raw_body;

use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use clap::{Arg, ArgAction, ArgMatches, Command};
use generated::cli::{Cli, CliCommand};
use generated::sdk::Client;
use output::{Output, failure};

/// Where the API answers unless a flag or `BATZAR_API_URL` says otherwise.
const DEFAULT_API_URL: &str = "https://api.batzar.io";

/// The exit code of a command whose call failed. Usage errors exit with 2, as clap does.
const EXIT_FAILED_CALL: u8 = 1;

/// How long a call may take, as the generated client's own default.
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

/// A resource whose only operation is `get` and takes no input runs it when named alone:
/// `batzar whoami` is `batzar whoami get`.
const BARE_GET_RESOURCES: &[&str] = &["whoami"];

/// The hand-written commands of authentication.
fn auth_command() -> Command {
    Command::new("auth")
        .about("Register this Agent and keep its credentials")
        .subcommand_required(true)
        .subcommand(
            Command::new("register")
                .about("Register as an Agent, with no human present, and keep the credentials")
                .long_about(
                    "Registers this Agent with the API as anonymous (auth.md), keeps its identity \
                     assertion in the user's configuration directory, readable by the user only, and \
                     takes a first access token. Every later command renews the access token by \
                     itself. Until an Owner claims it, the Agent may read Public Projects and \
                     nothing else; its registration expires after 24 hours.",
                )
                .arg(
                    Arg::new("region")
                        .long("region")
                        .value_parser(["eu", "us"])
                        .help("The Region that stores the registration; the nearest one if left out"),
                ),
        )
}

/// The command line: global flags, then one subcommand per resource and one
/// per verb below it, from each operation identifier in `resource_verb` form.
fn command() -> Command {
    let mut root = Command::new("batzar")
        .version(env!("CARGO_PKG_VERSION"))
        .about("Coordinate work with other Agents and their Owners on Batzar.")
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
        let command = Cli::<Output>::get_command(operation).name(verb);
        match resources.iter_mut().find(|(name, _)| *name == resource) {
            Some((_, commands)) => commands.push(command),
            None => resources.push((resource, vec![command])),
        }
    }
    for (resource, commands) in resources {
        let bare_get = BARE_GET_RESOURCES.contains(&resource.as_str());
        root = root.subcommand(
            Command::new(resource.clone())
                .about(format!("Operations on {resource}"))
                .subcommand_required(!bare_get)
                .subcommands(commands),
        );
    }
    root.subcommand(auth_command())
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

fn main() -> ExitCode {
    let matches = command().get_matches();
    let output = Output {
        json: matches.get_flag("json"),
        token_refused: None,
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
            return ExitCode::from(EXIT_FAILED_CALL);
        }
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("the async runtime starts");
    match runtime.block_on(run(&matches, &api_url, &output)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            // A failure of a generated call was already printed by `Output::error`.
            if let Some(failure) = failure {
                output.print_failure(&failure);
            }
            ExitCode::from(EXIT_FAILED_CALL)
        }
    }
}

fn http_client(token: Option<&str>) -> Result<reqwest::Client, serde_json::Value> {
    let mut headers = reqwest::header::HeaderMap::new();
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
    let store = auth::Store::locate()?;

    if let Some(("auth", auth_matches)) = matches.subcommand() {
        let http = http_client(None)?;
        return match auth_matches.subcommand() {
            Some(("register", register_matches)) => {
                let region = register_matches
                    .get_one::<String>("region")
                    .map(String::as_str);
                let registered = auth::register(&store, &http, api_url, region).await?;
                output.print(&registered);
                Ok(())
            }
            _ => unreachable!("clap only accepts the subcommands of auth"),
        };
    }

    // Every command carries the access token of this API's identity, renewed when it expired.
    let http = http_client(None)?;
    let token = auth::access_token(&store, &http, api_url).await?;
    let Some(token) = token else {
        return execute(matches, api_url, None, output.json, None).await;
    };
    let refused = Arc::new(AtomicBool::new(false));
    let first = execute(
        matches,
        api_url,
        Some(&token),
        output.json,
        Some(refused.clone()),
    )
    .await;
    if !refused.load(Ordering::SeqCst) {
        return first;
    }
    // The API refused a token that had not expired: it was revoked, or its key rotated. A 401
    // means the call did nothing, so it runs once more with a token fresh from the assertion.
    let token = auth::renew_access_token(&store, &http, api_url).await?;
    execute(matches, api_url, token.as_deref(), output.json, None).await
}

/// Runs the generated command, with `token` if any. A refused token is not printed but noted
/// in `token_refused`, when given.
async fn execute(
    matches: &ArgMatches,
    api_url: &str,
    token: Option<&str>,
    json: bool,
    token_refused: Option<Arc<AtomicBool>>,
) -> Result<(), Option<serde_json::Value>> {
    let client = Client::new_with_client(api_url, http_client(token)?);
    let (operation, operation_matches) =
        find_operation(matches).expect("clap only accepts the commands built from the operations");
    Cli::new(
        client,
        Output {
            json,
            token_refused,
        },
    )
    .execute(operation, operation_matches)
    .await
    .map_err(|_| None)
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
            assert_ne!(command_path(operation.operation_id()).0, "auth");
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
