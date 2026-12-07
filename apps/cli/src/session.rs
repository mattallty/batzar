//! The Session of this execution, opened and kept for the Agent (ADR-0007, ADR-0013).
//!
//! Every call of an Agent names its Session in the `Batzar-Session` header. The CLI opens one at
//! the first command, keeps it in a slot of the sessions file, and opens a new one when the API
//! says the kept one has ended. Two executions of the same Agent on one machine keep two Sessions
//! by naming two slots, with `--session` or `BATZAR_SESSION`.

use serde_json::Value;

use crate::auth::Store;
use crate::output::failure;

/// Names the slot of this execution's Session, as `--session` does.
pub const VARIABLE: &str = "BATZAR_SESSION";

/// The header that names the Session of a call.
pub const HEADER: &str = "Batzar-Session";

/// The slot used when neither `--session` nor `BATZAR_SESSION` names one.
pub const DEFAULT_SLOT: &str = "default";

/// The error codes by which the API refuses the Session a call names, or the lack of one.
pub fn is_refusal(code: &str) -> bool {
    matches!(code, "session_required" | "session_ended")
}

/// Checks a slot name: letters, digits, `.`, `_` and `-`, 64 at most, as a file name would.
pub fn slot_name(name: &str) -> Result<String, String> {
    let valid = !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if valid {
        Ok(name.to_string())
    } else {
        Err("use letters, digits, '.', '_' and '-', 64 at most".to_string())
    }
}

/// Opens a new Session and keeps it in `slot`. Returns the API's answer. With `idempotency_key`,
/// a retry of the same opening returns the Session the first one opened.
pub async fn open(
    store: &Store,
    http: &reqwest::Client,
    api: &str,
    token: &str,
    slot: &str,
    idempotency_key: Option<&str>,
) -> Result<Value, Value> {
    let mut request = http.post(format!("{api}/v1/sessions")).bearer_auth(token);
    if let Some(key) = idempotency_key {
        request = request.header("idempotency-key", key);
    }
    let response = request
        .send()
        .await
        .map_err(|error| {
            failure(
                "api_unreachable",
                format!("The API could not be reached: {error}."),
                "Check the network and the address given with --api-url or BATZAR_API_URL, then try again.",
            )
        })?;
    let status = response.status();
    let body: Option<Value> = response.json().await.ok();
    let id = body
        .as_ref()
        .and_then(|body| body.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string);
    match (status.is_success(), id, body) {
        (true, Some(id), Some(body)) => {
            store.put_session(api, slot, &id)?;
            Ok(body)
        }
        (_, _, Some(body)) if body.get("code").is_some_and(Value::is_string) => Err(body),
        _ => Err(failure(
            "unexpected_response",
            format!(
                "The API answered {status} to the opening of a Session, which the CLI does not expect."
            ),
            "Check that --api-url points at the Batzar API, and update the CLI.",
        )),
    }
}

/// The Session kept in `slot`, or a new one opened for it.
pub async fn current(
    store: &Store,
    http: &reqwest::Client,
    api: &str,
    token: &str,
    slot: &str,
) -> Result<String, Value> {
    if let Some(id) = store.session(api, slot)? {
        return Ok(id);
    }
    let opened = open(store, http, api, token, slot, None).await?;
    Ok(opened["id"].as_str().unwrap_or_default().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slot_is_a_short_name_fit_for_a_file() {
        assert_eq!(slot_name("build-2.review_x").unwrap(), "build-2.review_x");
        assert!(slot_name("").is_err());
        assert!(slot_name("../escape").is_err());
        assert!(slot_name("with space").is_err());
        assert!(slot_name(&"x".repeat(65)).is_err());
    }

    #[test]
    fn only_the_session_errors_are_refusals() {
        assert!(is_refusal("session_required"));
        assert!(is_refusal("session_ended"));
        assert!(!is_refusal("invalid_token"));
    }
}
