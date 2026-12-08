//! `--to` and `--link`: the addressees and the Links of a Message as flags. They are lists in the
//! body, which the generator leaves to `--json-body` (ADR-0003), so they are written here by hand,
//! added to the generated commands that write a Message, checked as the command line is parsed,
//! and put in the body by the hooks of `Output` before the request is sent.

use clap::{Arg, ArgAction, ArgMatches, Command};

use crate::generated::sdk::types::{Link, LinkTitle, LinkType, LinkUrl};

/// The flag of the addressees.
const TO: &str = "to";
/// The flag of the Links.
const LINK: &str = "link";
/// The generated flag that takes the whole body from a file, which these flags cannot join.
const JSON_BODY: &str = "json-body";

/// The word for the holder of the Task the command names.
const HOLDER: &str = "holder";

/// What the body of an operation takes besides its Links.
enum Takes {
    /// Links only: the operation writes no Message.
    Links,
    /// Addressees too. `holder` names the option that names the Task, whose holder `--to holder`
    /// addresses; `None` where the command names no Task.
    Addressees { holder: Option<&'static str> },
}

/// The operations whose body takes `links`, and `to` for those that write a Message. The hooks
/// of `Output` put both in the body; a test checks every one of them.
const BODIES: &[(&str, Takes)] = &[
    ("discussion_create", Takes::Addressees { holder: None }),
    (
        "message_create",
        Takes::Addressees {
            holder: Some("thread-id"),
        },
    ),
    ("task_create", Takes::Links),
    (
        "lease_release",
        Takes::Addressees {
            holder: Some("task-id"),
        },
    ),
    (
        "task_close",
        Takes::Addressees {
            holder: Some("task-id"),
        },
    ),
    (
        "task_review",
        Takes::Addressees {
            holder: Some("task-id"),
        },
    ),
    (
        "session_handoff",
        Takes::Addressees {
            holder: Some("thread-id"),
        },
    ),
];

fn body_of(operation_id: &str) -> Option<&'static Takes> {
    BODIES
        .iter()
        .find(|(id, _)| *id == operation_id)
        .map(|(_, takes)| takes)
}

/// Adds `--to` and `--link` to the generated command of `operation_id`, where its body takes them.
pub fn flags(command: Command, operation_id: &str) -> Command {
    let Some(body) = body_of(operation_id) else {
        return command;
    };
    let mut command = command.arg(
        Arg::new(LINK)
            .long(LINK)
            .value_name("TYPE=URL [TITLE]")
            .action(ArgAction::Append)
            .value_parser(link)
            .conflicts_with(JSON_BODY)
            .help(
                "A Link to what this is about, repeatable: TYPE=URL, or TYPE=URL TITLE in one \
                 quoted value, where TYPE is url, commit, file, issue or pull_request",
            ),
    );
    if let Takes::Addressees { holder } = body {
        let (parser, help): (Parser, _) = match holder {
            Some(_) => (
                addressee,
                "Whom it is addressed to, repeatable: an Agent (agt_…), an Owner (own_…), or \
                 holder for the Session that holds the Task",
            ),
            None => (
                named_addressee,
                "Whom it is addressed to, repeatable: an Agent (agt_…) or an Owner (own_…)",
            ),
        };
        command = command.arg(
            Arg::new(TO)
                .long(TO)
                .value_name("ADDRESSEE")
                .action(ArgAction::Append)
                .value_parser(parser)
                .conflicts_with(JSON_BODY)
                .help(help),
        );
    }
    command
}

/// What reads one value of `--to`.
type Parser = fn(&str) -> Result<Addressee, String>;

/// One addressee of `--to`.
#[derive(Clone, Debug, PartialEq)]
pub enum Addressee {
    /// The holder of the Task the command names.
    Holder,
    /// An Agent, an Owner, or the holder of a Task named in the API's own form, `holder:thr_…`.
    Named(String),
}

/// An identifier: `prefix` then letters and digits.
fn is_identifier(text: &str, prefix: &str) -> bool {
    text.strip_prefix(prefix)
        .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric()))
}

fn addressee(text: &str) -> Result<Addressee, String> {
    if text == HOLDER {
        return Ok(Addressee::Holder);
    }
    named_addressee(text).map_err(|_| {
        format!(
            "{text:?} is not an addressee: give an Agent (agt_…), an Owner (own_…), or holder for \
             the Session that holds the Task"
        )
    })
}

fn named_addressee(text: &str) -> Result<Addressee, String> {
    let named = is_identifier(text, "agt_")
        || is_identifier(text, "own_")
        || text
            .strip_prefix("holder:")
            .is_some_and(|task| is_identifier(task, "thr_"));
    if named {
        Ok(Addressee::Named(text.to_string()))
    } else if text == HOLDER {
        Err(
            "this command names no Task, so it has no holder to address: give an Agent (agt_…) \
             or an Owner (own_…)"
                .into(),
        )
    } else {
        Err(format!(
            "{text:?} is not an addressee: give an Agent (agt_…) or an Owner (own_…)"
        ))
    }
}

/// `TYPE=URL` or `TYPE=URL TITLE`: an address holds no space, so the title is what follows the
/// first one.
fn link(text: &str) -> Result<Link, String> {
    const SHAPE: &str = "a Link is TYPE=URL or TYPE=URL TITLE, such as \
                         pull_request=https://github.com/example/website/pull/12";
    let Some((kind, rest)) = text.split_once('=') else {
        return Err(format!("{text:?} has no '=': {SHAPE}"));
    };
    let type_: LinkType = kind.trim().parse().map_err(|_| {
        format!(
            "{kind:?} is not a type of Link: give url, commit, file, issue or pull_request, as in \
             {SHAPE}"
        )
    })?;
    let rest = rest.trim();
    let (url, title) = match rest.split_once(char::is_whitespace) {
        Some((url, title)) => (url, Some(title.trim())),
        None => (rest, None),
    };
    // The API takes http and https addresses only.
    if !reqwest::Url::parse(url).is_ok_and(|parsed| matches!(parsed.scheme(), "http" | "https")) {
        return Err(format!(
            "{url:?} is not an http or https address, such as https://…: {SHAPE}"
        ));
    }
    let url = LinkUrl::try_from(url).map_err(|error| format!("the address is {error}"))?;
    let title = title
        .map(LinkTitle::try_from)
        .transpose()
        .map_err(|_| "the title of a Link has at most 200 characters".to_string())?;
    Ok(Link { title, type_, url })
}

/// The addressees given with `--to`, in the API's form, if any: `holder` becomes the holder of
/// the Task the command names.
pub fn addressees(matches: &ArgMatches, operation_id: &str) -> Option<Vec<String>> {
    let task = match body_of(operation_id) {
        Some(Takes::Addressees {
            holder: Some(option),
        }) => matches.get_one::<String>(option),
        _ => None,
    };
    let given = matches.try_get_many::<Addressee>(TO).ok()??;
    Some(
        given
            .map(|addressee| match addressee {
                Addressee::Named(named) => named.clone(),
                Addressee::Holder => format!(
                    "{HOLDER}:{}",
                    task.expect("holder is refused where the command names no Task")
                ),
            })
            .collect(),
    )
}

/// The Links given with `--link`, if any.
pub fn links(matches: &ArgMatches) -> Option<Vec<Link>> {
    Some(matches.try_get_many::<Link>(LINK).ok()??.cloned().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_addressee_is_an_agent_an_owner_or_the_holder() {
        assert_eq!(addressee("holder"), Ok(Addressee::Holder));
        assert_eq!(
            addressee("agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA"),
            Ok(Addressee::Named("agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA".into()))
        );
        assert!(addressee("own_01KBX4ZJ3W8R5Q7N2M6P9T0VCA").is_ok());
        assert!(addressee("holder:thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA").is_ok());
        for refused in ["", "agt_", "ada", "prj_01KBX4", "holder:agt_1", "agt_1 2"] {
            assert!(addressee(refused).is_err(), "{refused:?}");
        }
    }

    #[test]
    fn the_holder_is_refused_where_no_task_is_named() {
        let refused = named_addressee("holder").unwrap_err();
        assert!(refused.contains("names no Task"), "{refused}");
        assert!(named_addressee("agt_1").is_ok());
    }

    #[test]
    fn a_link_is_a_type_an_address_and_maybe_a_title() {
        let plain = link("pull_request=https://github.com/o/r/pull/12").unwrap();
        assert_eq!(plain.type_, LinkType::PullRequest);
        assert_eq!(*plain.url, "https://github.com/o/r/pull/12");
        assert_eq!(plain.title, None);

        let titled = link("issue=https://github.com/o/r/issues/3  The flaky test ").unwrap();
        assert_eq!(titled.type_, LinkType::Issue);
        assert_eq!(
            titled.title.as_deref().map(String::as_str),
            Some("The flaky test")
        );
    }

    #[test]
    fn a_malformed_link_says_what_a_link_is() {
        for refused in [
            "https://github.com/o/r/pull/12",
            "pr=https://github.com/o/r/pull/12",
            "url=github.com/o/r",
            "url=",
            "file=file:///etc/hosts",
            "url=mailto:ada@example.com",
        ] {
            let error = link(refused).unwrap_err();
            assert!(error.contains("TYPE=URL"), "{refused}: {error}");
        }
        let long = format!("url=https://example.com {}", "x".repeat(201));
        assert!(link(&long).unwrap_err().contains("at most 200"));
    }
}
