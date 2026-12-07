//! `batzar api <METHOD> <PATH>`: any operation of the API, called with the Agent's credentials and
//! Session, so that an operation newer than this CLI is usable before the CLI catches up.

use clap::{Arg, ArgMatches, Command};
use serde_json::Value;

use crate::help::{AUTHORITY, after_help};
use crate::output::{Output, failure};
use crate::{auth, raw_body, session};

const METHODS: [&str; 5] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

pub fn command() -> Command {
    Command::new("api")
        .about("Call any operation of the API with your credentials and Session")
        .long_about(
            "Calls the operation at METHOD and PATH with your access token and Session, as every \
             command does, renewing them when the API refuses them, and prints the answer as the \
             other commands do: readable, or as JSON with --json. It sends an idempotency key with \
             every write. Use it for an operation newer than this CLI; the OpenAPI document lists \
             them all, and every path starts with /v1.",
        )
        .after_help(after_help(
            &[
                "batzar api GET /v1/whoami".into(),
                "batzar api GET '/v1/projects?limit=5'".into(),
                r#"batzar api POST /v1/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA/discussions --body '{"title":"Which bundler?","type":"question","body":"Vite or esbuild?"}'"#.into(),
                "batzar api POST /v1/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA/tasks --body @task.json".into(),
            ],
            AUTHORITY,
        ))
        .arg(
            Arg::new("method")
                .required(true)
                .value_name("METHOD")
                .value_parser(method)
                .help("The HTTP method: GET, POST, PUT, PATCH or DELETE"),
        )
        .arg(
            Arg::new("path")
                .required(true)
                .value_name("PATH")
                .value_parser(path)
                .help("The path of the operation, with its query if any, such as /v1/projects?limit=5"),
        )
        .arg(
            Arg::new("body")
                .long("body")
                .value_name("JSON")
                .value_parser(body)
                .help("The JSON body: the JSON itself, @FILE to read it from a file, or @- from standard input"),
        )
        .arg(
            Arg::new("idempotency-key")
                .long("idempotency-key")
                .value_name("KEY")
                .help("The idempotency key of a write, to replay it across executions; the CLI sends a new one otherwise"),
        )
}

fn method(text: &str) -> Result<reqwest::Method, String> {
    let upper = text.to_ascii_uppercase();
    if !METHODS.contains(&upper.as_str()) {
        return Err(format!("expected one of {}", METHODS.join(", ")));
    }
    reqwest::Method::from_bytes(upper.as_bytes()).map_err(|error| error.to_string())
}

fn path(text: &str) -> Result<String, String> {
    if text.starts_with('/') && !text.starts_with("//") {
        Ok(text.to_string())
    } else {
        Err("a path starts with a single /, such as /v1/whoami".into())
    }
}

fn body(text: &str) -> Result<Value, String> {
    let json = match text.strip_prefix('@') {
        Some("-") => std::io::read_to_string(std::io::stdin())
            .map_err(|error| format!("standard input cannot be read: {error}"))?,
        Some(file) => std::fs::read_to_string(file)
            .map_err(|error| format!("{file} cannot be read: {error}"))?,
        None => text.to_string(),
    };
    serde_json::from_str(&json).map_err(|error| format!("not valid JSON: {error}"))
}

/// Calls the operation as the Session of `slot`, renewing a refused access token once and
/// replacing a refused Session once, as every command does, then prints the answer.
pub async fn call(
    store: &auth::Store,
    api_url: &str,
    slot: &str,
    matches: &ArgMatches,
    output: &Output,
) -> Result<(), Option<Value>> {
    let method = matches
        .get_one::<reqwest::Method>("method")
        .expect("the method is required")
        .clone();
    let path = matches
        .get_one::<String>("path")
        .expect("the path is required");
    let body = matches.get_one::<Value>("body");
    let write = method != reqwest::Method::GET;
    let idempotency_key = write.then(|| {
        matches
            .get_one::<String>("idempotency-key")
            .cloned()
            .unwrap_or_else(crate::fresh_idempotency_key)
    });
    let url = format!("{api_url}{path}");
    let send = async |token: Option<&str>, session: Option<&str>| {
        let client = crate::http_client_with(token, session, idempotency_key.as_deref())?;
        let mut request = client.request(method.clone(), &url);
        if let Some(body) = body {
            request = request.json(body);
        }
        answer(request.send().await).await
    };

    let http = crate::http_client(None, None)?;
    let Some(mut token) = auth::access_token(store, &http, api_url).await? else {
        return show(send(None, None).await?, output);
    };
    let mut renewed = false;
    let mut session = match store.session(api_url, slot)? {
        Some(session) => session,
        None => {
            let current = crate::renewing(
                store,
                &http,
                api_url,
                &mut token,
                &mut renewed,
                async |token| session::current(store, &http, api_url, token, slot).await,
            )
            .await?;
            let Some(current) = current else {
                return show(send(None, None).await?, output);
            };
            current
        }
    };
    let mut replaced = false;
    loop {
        let answered = send(Some(&token), Some(&session)).await?;
        let code = answered
            .as_ref()
            .err()
            .and_then(|refusal| refusal.get("code").and_then(Value::as_str))
            .unwrap_or_default()
            .to_string();
        if code == "invalid_token" && !renewed {
            renewed = true;
            match auth::renew_access_token(store, &http, api_url).await? {
                Some(fresh) => token = fresh,
                None => return show(send(None, None).await?, output),
            }
            continue;
        }
        if session::is_refusal(&code) && !replaced {
            replaced = true;
            store.forget_session(api_url, slot, &session)?;
            let opened = session::open(store, &http, api_url, &token, slot, None).await?;
            session = opened["id"].as_str().unwrap_or_default().to_string();
            continue;
        }
        return show(answered, output);
    }
}

/// What the API answered: `Ok` with the body of a success (`Null` when it is empty), `Err` with a
/// failure in the error shape. The outer `Err` is a failure to reach the API.
async fn answer(
    response: reqwest::Result<reqwest::Response>,
) -> Result<Result<Value, Value>, Value> {
    let unreachable = |error: reqwest::Error| {
        failure(
            "api_unreachable",
            format!("The API could not be reached: {error}."),
            "Check the network and the address given with --api-url or BATZAR_API_URL, then try again.",
        )
    };
    let response = response.map_err(unreachable)?;
    let status = response.status();
    raw_body::note_status(status.as_u16());
    let bytes = response.bytes().await.map_err(unreachable)?;
    let parsed = serde_json::from_slice::<Value>(&bytes).ok();
    if status.is_success() {
        return Ok(Ok(match parsed {
            Some(value) => value,
            None if bytes.is_empty() => Value::Null,
            None => Value::String(String::from_utf8_lossy(&bytes).into_owned()),
        }));
    }
    Ok(Err(match parsed {
        Some(error) if error.get("code").is_some_and(Value::is_string) => error,
        _ => failure(
            "unexpected_response",
            format!("The API answered {status}, without the error shape."),
            "Check the method and the path against the OpenAPI document; every path starts with /v1.",
        ),
    }))
}

fn show(answered: Result<Value, Value>, output: &Output) -> Result<(), Option<Value>> {
    match answered {
        Ok(Value::Null) => {
            if !output.json {
                println!("done");
            }
            Ok(())
        }
        Ok(body) => {
            output.print(&body);
            Ok(())
        }
        Err(refusal) => Err(Some(refusal)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_method_is_one_of_the_api_and_in_any_case() {
        assert_eq!(method("get").unwrap(), reqwest::Method::GET);
        assert!(method("TRACE").is_err());
    }

    #[test]
    fn a_path_starts_with_one_slash() {
        assert!(path("/v1/whoami").is_ok());
        assert!(path("v1/whoami").is_err());
        assert!(path("//evil.example/v1").is_err());
        assert!(path("https://evil.example/v1").is_err());
    }

    #[test]
    fn a_body_is_json() {
        assert_eq!(body(r#"{"a":1}"#).unwrap(), serde_json::json!({ "a": 1 }));
        assert!(body("{").is_err());
    }
}
