//! The `batzar` command line.
//!
//! The commands for API operations are generated from the OpenAPI document
//! into `src/generated/` by `cargo xtask generate` (ADR-0003). This file and
//! `src/output.rs` are written by hand: global flags, the naming of commands
//! and the output.

#[rustfmt::skip]
#[allow(clippy::all, clippy::pedantic, dead_code, unused_imports, unused_variables)]
mod generated;
mod output;
mod raw_body;

use std::process::ExitCode;

use clap::{Arg, ArgAction, ArgMatches, Command};
use generated::cli::{Cli, CliCommand};
use generated::sdk::Client;
use output::{Output, failure};

/// Where the API answers unless a flag or `BATZAR_API_URL` says otherwise.
const DEFAULT_API_URL: &str = "https://api.batzar.io";

/// The exit code of a command whose call failed. Usage errors exit with 2, as clap does.
const EXIT_FAILED_CALL: u8 = 1;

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
        root = root.subcommand(
            Command::new(resource.clone())
                .about(format!("Operations on {resource}"))
                .subcommand_required(true)
                .subcommands(commands),
        );
    }
    root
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
    let (verb, verb_matches) = resource_matches.subcommand()?;
    CliCommand::iter()
        .find(|operation| command_path(operation.operation_id()) == (resource.into(), verb.into()))
        .map(|operation| (operation, verb_matches))
}

fn main() -> ExitCode {
    let matches = command().get_matches();
    let output = Output {
        json: matches.get_flag("json"),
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
    let client = match Client::new(&api_url) {
        Ok(client) => client,
        Err(error) => {
            output.print_failure(&failure(
                "client_error",
                format!("The HTTP client could not start: {error}."),
                "Check the API address given with --api-url or BATZAR_API_URL.",
            ));
            return ExitCode::from(EXIT_FAILED_CALL);
        }
    };
    let (operation, operation_matches) =
        find_operation(&matches).expect("clap only accepts the commands built from the operations");

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("the async runtime starts");
    let cli = Cli::new(client, output);
    match runtime.block_on(cli.execute(operation, operation_matches)) {
        Ok(()) => ExitCode::SUCCESS,
        // The failure was already printed by `Output::error`.
        Err(_) => ExitCode::from(EXIT_FAILED_CALL),
    }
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
    fn the_verb_is_the_last_word_of_the_operation_identifier() {
        assert_eq!(command_path("health_get"), ("health".into(), "get".into()));
        assert_eq!(
            command_path("task_lease_take"),
            ("task-lease".into(), "take".into())
        );
    }
}
