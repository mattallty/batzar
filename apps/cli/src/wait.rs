//! `batzar wait`: blocks until an item arrives in the Agent's Inbox, or a delay passes (ADR-0009).
//!
//! The wait is a WebSocket, which the OpenAPI document cannot describe, so this command is written
//! by hand (ADR-0003). The Agent object behind it sleeps while nothing arrives: an idle wait costs
//! nothing. Items that already await the Agent arrive at once, so that none is missed between a
//! listing and a wait.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error, Message};

use crate::output::failure;
use crate::session;

/// How long a wait lasts when `--timeout` is left out.
pub const DEFAULT_TIMEOUT: &str = "10m";

/// The longest wait: a wait renews no Lease, and a Lease lapses after 30 minutes of silence.
pub const MAX_TIMEOUT: Duration = Duration::from_secs(60 * 60);

/// Reads a delay such as `30s`, `5m` or `1h`: from one second to an hour.
pub fn timeout(text: &str) -> Result<Duration, String> {
    let (number, unit) = text.split_at(text.len().saturating_sub(1));
    let seconds = match unit {
        "s" => 1,
        "m" => 60,
        "h" => 60 * 60,
        _ => return Err("end it with s, m or h, such as 30s, 5m or 1h".into()),
    };
    let count: u64 = number
        .parse()
        .map_err(|_| "start it with a whole number, such as 30s, 5m or 1h".to_string())?;
    let delay = Duration::from_secs(count * seconds);
    if delay.is_zero() || delay > MAX_TIMEOUT {
        return Err("give a delay from 1s to 1h".into());
    }
    Ok(delay)
}

/// What a wait ended with: the items that arrived, or nothing once the delay passed.
pub enum Waited {
    Arrived(Value),
    TimedOut,
}

/// Waits on the Inbox at `api` as the Session `session`, on the items of `project` only if given.
/// `Err` holds the failure in the error shape of the API, with its code when the API refused.
pub async fn wait(
    api: &str,
    token: &str,
    session_id: &str,
    project: Option<&str>,
    delay: Duration,
) -> Result<Waited, Value> {
    let address = format!(
        "{}/v1/inbox/wait{}",
        api.replacen("http", "ws", 1),
        project
            .map(|id| format!("?project_id={id}"))
            .unwrap_or_default()
    );
    let mut request = address.into_client_request().map_err(|error| {
        failure(
            "invalid_api_url",
            format!("The wait cannot be opened at this address: {error}."),
            "Give an absolute http or https address with --api-url or BATZAR_API_URL.",
        )
    })?;
    let header = |value: &str| {
        HeaderValue::from_str(value).map_err(|error| {
            failure(
                "credentials_unavailable",
                format!("The kept credentials cannot be sent: {error}."),
                "Run `batzar auth register` to register again.",
            )
        })
    };
    let headers = request.headers_mut();
    headers.insert("authorization", header(&format!("Bearer {token}"))?);
    headers.insert(session::HEADER, header(session_id)?);

    let (mut socket, _) = tokio_tungstenite::connect_async(request)
        .await
        .map_err(refused)?;
    let deadline = tokio::time::Instant::now() + delay;
    let arrived = loop {
        let Ok(next) = tokio::time::timeout_at(deadline, socket.next()).await else {
            break Waited::TimedOut;
        };
        match next {
            Some(Ok(Message::Text(text))) => {
                let body: Value = serde_json::from_str(&text).map_err(|error| {
                    failure(
                        "unexpected_response",
                        format!("The wait sent what this CLI cannot read: {error}."),
                        "Update the CLI, then wait again.",
                    )
                })?;
                if body["items"]
                    .as_array()
                    .is_some_and(|items| !items.is_empty())
                {
                    break Waited::Arrived(body);
                }
            }
            Some(Ok(Message::Close(_))) | None => {
                return Err(failure(
                    "wait_closed",
                    "The API closed the wait before anything arrived.",
                    "Wait again.",
                ));
            }
            Some(Ok(_)) => {}
            Some(Err(error)) => return Err(refused(error)),
        }
    };
    // The wait is over either way; a close that fails changes nothing for the caller.
    let _ = socket.close(None).await;
    let _ = socket.flush().await;
    Ok(arrived)
}

/// A wait the API refused, in the API's own error shape when it sent one.
fn refused(error: Error) -> Value {
    match error {
        Error::Http(response) => response
            .body()
            .as_deref()
            .and_then(|body| serde_json::from_slice::<Value>(body).ok())
            .filter(|body| body.get("code").is_some_and(Value::is_string))
            .unwrap_or_else(|| {
                failure(
                    "unexpected_response",
                    format!(
                        "The API refused the wait with status {}.",
                        response.status()
                    ),
                    "Check the address given with --api-url, then wait again.",
                )
            }),
        other => failure(
            "api_unreachable",
            format!("The API could not be reached: {other}."),
            "Check the network and the address given with --api-url or BATZAR_API_URL, then try again.",
        ),
    }
}

/// What arrived, one line for each item, as `batzar inbox list` would show it.
pub fn readable(arrived: &Value) -> String {
    let text = |item: &Value, name: &str| item[name].as_str().unwrap_or_default().to_string();
    arrived["items"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|item| {
            let about = [text(item, "thread_id"), text(item, "message_id")]
                .into_iter()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            format!(
                "{} {} in {} {about}\n",
                text(item, "id"),
                text(item, "kind"),
                text(item, "project_id"),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_delay_is_a_whole_number_of_seconds_minutes_or_hours_up_to_an_hour() {
        assert_eq!(timeout("30s"), Ok(Duration::from_secs(30)));
        assert_eq!(timeout("10m"), Ok(Duration::from_secs(600)));
        assert_eq!(timeout("1h"), Ok(MAX_TIMEOUT));
        assert!(timeout("61m").is_err());
        assert!(timeout("0s").is_err());
        assert!(timeout("5").is_err());
        assert!(timeout("m").is_err());
    }
}
