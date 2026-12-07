//! How the result of a command is printed: a readable summary by default, the
//! JSON body with `--json`. A failure goes to standard error with the machine
//! code, the message and the hint of the API error.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use serde_json::Value;

use crate::generated::cli::CliConfig;
use crate::generated::sdk::{Error, ResponseValue};
use crate::raw_body;

pub struct Output {
    pub json: bool,
    /// When set, an access token the API refused (`invalid_token`) is noted here instead of
    /// printed, so that the command can renew the token and run once more.
    pub token_refused: Option<Arc<AtomicBool>>,
    /// When set, a Session the API refused (`session_required`, `session_ended`) is noted here
    /// instead of printed, so that the command can open a new Session and run once more.
    pub session_refused: Option<Arc<AtomicBool>>,
}

/// A failure in the single error shape of the API: `code`, `message`, `hint`.
pub fn failure(code: &str, message: impl Into<String>, hint: &str) -> Value {
    serde_json::json!({ "code": code, "message": message.into(), "hint": hint })
}

impl Output {
    pub fn print(&self, value: &Value) {
        if self.json {
            println!("{value}");
        } else {
            print!("{}", readable(value));
        }
    }

    pub fn print_failure(&self, error: &Value) {
        if self.json {
            eprintln!("{error}");
            return;
        }
        let field = |name: &str| error.get(name).and_then(Value::as_str).unwrap_or_default();
        eprintln!("error [{}]: {}", field("code"), field("message"));
        let hint = field("hint");
        if !hint.is_empty() {
            eprintln!("hint: {hint}");
        }
    }
}

/// One `field: value` line per field of an object; nested values stay JSON.
fn readable(value: &Value) -> String {
    match value {
        Value::Object(fields) => fields
            .iter()
            .map(|(name, value)| match value {
                Value::String(text) => format!("{name}: {text}\n"),
                other => format!("{name}: {other}\n"),
            })
            .collect(),
        Value::String(text) => format!("{text}\n"),
        other => format!("{other}\n"),
    }
}

fn to_json<T: Serialize>(value: &T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

/// The error body the API sent, as sent, when it has the error shape.
fn api_error() -> Option<Value> {
    raw_body::last_json().filter(|body| body.get("code").is_some_and(Value::is_string))
}

/// Turns any failure of a call into the error shape of the API.
fn describe<T: Serialize + std::fmt::Debug>(error: &Error<T>) -> Value {
    match error {
        Error::CommunicationError(error) | Error::ResponseBodyError(error) => failure(
            "api_unreachable",
            format!("The API could not be reached: {error}."),
            "Check the network and the address given with --api-url or BATZAR_API_URL, then try again.",
        ),
        // The API answered with its error shape, even if this CLI's copy of it is older.
        Error::ErrorResponse(_)
        | Error::InvalidResponsePayload(..)
        | Error::UnexpectedResponse(_)
            if api_error().is_some() =>
        {
            api_error().expect("checked by the guard")
        }
        Error::ErrorResponse(response) => to_json(&**response),
        Error::UnexpectedResponse(response) => failure(
            "unexpected_response",
            format!(
                "The API answered {}, which the CLI does not expect.",
                response.status()
            ),
            "Check that --api-url points at the Batzar API, and update the CLI.",
        ),
        Error::InvalidResponsePayload(_, error) => failure(
            "unexpected_response",
            format!("The API answered with a body the CLI cannot read: {error}."),
            "Check that --api-url points at the Batzar API, and update the CLI.",
        ),
        other => failure(
            "request_failed",
            format!("The request failed: {other}."),
            "Check the arguments of the command against its --help.",
        ),
    }
}

impl CliConfig for Output {
    fn success_item<T>(&self, value: &ResponseValue<T>)
    where
        T: schemars::JsonSchema + Serialize + std::fmt::Debug,
    {
        // The body as the API sent it, so that fields newer than this CLI still show.
        self.print(&raw_body::last_json().unwrap_or_else(|| to_json(&**value)));
    }

    fn success_no_item(&self, _value: &ResponseValue<()>) {
        if !self.json {
            println!("done");
        }
    }

    fn error<T>(&self, value: &Error<T>)
    where
        T: schemars::JsonSchema + Serialize + std::fmt::Debug,
    {
        let failure = describe(value);
        if let Some(refused) = &self.token_refused
            && failure.get("code").and_then(Value::as_str) == Some("invalid_token")
        {
            refused.store(true, Ordering::SeqCst);
            return;
        }
        if let Some(refused) = &self.session_refused
            && failure
                .get("code")
                .and_then(Value::as_str)
                .is_some_and(crate::session::is_refusal)
        {
            refused.store(true, Ordering::SeqCst);
            return;
        }
        self.print_failure(&failure);
    }

    // No list operation exists yet; these print each item as it comes.
    fn list_start<T>(&self)
    where
        T: schemars::JsonSchema + Serialize + std::fmt::Debug,
    {
    }

    fn list_item<T>(&self, value: &T)
    where
        T: schemars::JsonSchema + Serialize + std::fmt::Debug,
    {
        self.print(&to_json(value));
    }

    fn list_end_success<T>(&self)
    where
        T: schemars::JsonSchema + Serialize + std::fmt::Debug,
    {
    }

    fn list_end_error<T>(&self, value: &Error<T>)
    where
        T: schemars::JsonSchema + Serialize + std::fmt::Debug,
    {
        self.print_failure(&describe(value));
    }

    fn json_body_schema<T>(&self)
    where
        T: schemars::JsonSchema + Serialize + std::fmt::Debug,
    {
        let schema = schemars::schema_for!(T);
        println!("{}", to_json(&schema));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Map;

    #[test]
    fn a_readable_object_has_one_line_per_field() {
        let value = serde_json::json!({ "status": "ok", "regions": { "eu": "ok" } });
        assert_eq!(readable(&value), "status: ok\nregions: {\"eu\":\"ok\"}\n");
    }

    #[test]
    fn a_failure_has_the_error_shape_of_the_api() {
        let value = failure("api_unreachable", "m", "h");
        let fields: &Map<String, Value> = value.as_object().unwrap();
        assert_eq!(
            fields.keys().collect::<Vec<_>>(),
            ["code", "message", "hint"]
        );
    }
}
