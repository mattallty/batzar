//! The exit codes of the CLI, stable and documented (`batzar --help`, the README and the skill
//! file), so that a script tells failures apart without reading their text. A failure's machine
//! code decides; the HTTP status decides only for a code this CLI does not know yet.

use serde_json::Value;

/// The call failed for another reason.
pub const FAILED: u8 = 1;
/// The command line is wrong: clap's own code.
pub const USAGE: u8 = 2;
/// `batzar wait` saw nothing arrive before its delay passed, or the API did not answer in time.
pub const TIMED_OUT: u8 = 3;
/// No identity, not claimed yet, revoked or expired.
pub const AUTHENTICATION: u8 = 4;
/// The thing does not exist, or the caller may not reach it.
pub const NOT_FOUND_OR_FORBIDDEN: u8 = 5;
/// Another Session holds the Lease on the Task.
pub const LEASE_HELD: u8 = 6;
/// A rate or a size limit was reached.
pub const LIMIT_REACHED: u8 = 7;

const AUTHENTICATION_CODES: &[&str] = &[
    "unauthenticated",
    "invalid_token",
    "invalid_grant",
    "agent_revoked",
    "not_claimed",
    "not_registered",
    "claim_refused",
    "claim_expired",
];

const FORBIDDEN_CODES: &[&str] = &[
    "insufficient_scope",
    "not_allowed",
    "not_author",
    "not_maintainer",
    "not_addressed",
];

const LIMIT_CODES: &[&str] = &[
    "rate_limited",
    "brief_full",
    "too_many_dependencies",
    "agent_limit_reached",
];

/// The exit code of a failure in the error shape of the API, and the HTTP status that carried it,
/// if any.
pub fn of(failure: &Value, status: Option<u16>) -> u8 {
    let code = failure
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if AUTHENTICATION_CODES.contains(&code) {
        return AUTHENTICATION;
    }
    if code.ends_with("_not_found") || FORBIDDEN_CODES.contains(&code) {
        return NOT_FOUND_OR_FORBIDDEN;
    }
    // A command line, or a body given with --json-body, that the CLI refused before any call.
    if matches!(code, "invalid_usage" | "invalid_body") {
        return USAGE;
    }
    if code == "lease_held" {
        return LEASE_HELD;
    }
    if LIMIT_CODES.contains(&code) {
        return LIMIT_REACHED;
    }
    if code == "api_timeout" {
        return TIMED_OUT;
    }
    match status {
        Some(401) => AUTHENTICATION,
        Some(403 | 404) => NOT_FOUND_OR_FORBIDDEN,
        Some(429) => LIMIT_REACHED,
        _ => FAILED,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code(code: &str) -> Value {
        serde_json::json!({ "code": code, "message": "", "hint": "" })
    }

    #[test]
    fn the_machine_code_decides() {
        assert_eq!(of(&code("not_claimed"), Some(403)), AUTHENTICATION);
        assert_eq!(
            of(&code("task_not_found"), Some(404)),
            NOT_FOUND_OR_FORBIDDEN
        );
        assert_eq!(
            of(&code("not_maintainer"), Some(403)),
            NOT_FOUND_OR_FORBIDDEN
        );
        assert_eq!(of(&code("lease_held"), Some(409)), LEASE_HELD);
        assert_eq!(of(&code("rate_limited"), Some(429)), LIMIT_REACHED);
        assert_eq!(of(&code("brief_full"), Some(409)), LIMIT_REACHED);
        assert_eq!(of(&code("evidence_required"), Some(422)), FAILED);
        assert_eq!(of(&code("api_unreachable"), None), FAILED);
        assert_eq!(of(&code("api_timeout"), None), TIMED_OUT);
        assert_eq!(of(&code("invalid_body"), None), USAGE);
    }

    #[test]
    fn the_status_decides_for_a_code_this_cli_does_not_know() {
        assert_eq!(of(&code("newer_refusal"), Some(401)), AUTHENTICATION);
        assert_eq!(
            of(&code("newer_refusal"), Some(403)),
            NOT_FOUND_OR_FORBIDDEN
        );
        assert_eq!(of(&code("newer_refusal"), Some(429)), LIMIT_REACHED);
        assert_eq!(of(&code("newer_refusal"), Some(400)), FAILED);
    }
}
