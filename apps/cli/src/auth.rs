//! Authentication, written by hand (ADR-0003): registration through auth.md, the credentials
//! kept in the user's configuration directory, and the renewal of the access token before
//! each command (ADR-0005).
//!
//! The identity assertion is the Agent's only long-lived secret. The access token is renewed
//! from it, by the RFC 7523 exchange, whenever it has expired: there is no refresh token.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::output::failure;

/// The grant of the token endpoint that exchanges an identity assertion for an access token.
const JWT_BEARER: &str = "urn:ietf:params:oauth:grant-type:jwt-bearer";

/// An access token is renewed this long before it expires, so that none lapses during a call.
const RENEW_MARGIN_SECS: u64 = 60;

/// Overrides where the credentials are kept, for tests and for several identities on one machine.
pub const CONFIG_DIR_VARIABLE: &str = "BATZAR_CONFIG_DIR";

/// The credentials of one registration with one API.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Credentials {
    pub registration_id: String,
    pub region: String,
    pub identity_assertion: String,
    /// When the identity assertion expires, as the API said it (ISO 8601).
    pub identity_expires_at: String,
    /// Kept for the claim ceremony, then dropped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    /// When the access token expires, in seconds since the epoch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_token_expires_at: Option<u64>,
}

/// The credentials file: one identity per API address, so that staging and production never mix.
#[derive(Serialize, Deserialize, Default, Debug)]
struct CredentialsFile {
    #[serde(default)]
    apis: BTreeMap<String, Credentials>,
}

/// Where the credentials are kept: `credentials.json` in the `batzar` directory of the user's
/// configuration directory, readable by that user only.
pub struct Store {
    path: PathBuf,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default()
}

fn store_failure(message: String) -> Value {
    failure(
        "credentials_unavailable",
        message,
        "Check that the configuration directory exists and belongs to you, or set BATZAR_CONFIG_DIR to another directory.",
    )
}

impl Store {
    pub fn locate() -> Result<Self, Value> {
        let directory = match std::env::var_os(CONFIG_DIR_VARIABLE) {
            Some(directory) if !directory.is_empty() => PathBuf::from(directory),
            _ => dirs::config_dir()
                .ok_or_else(|| {
                    store_failure("This system has no configuration directory for the user.".into())
                })?
                .join("batzar"),
        };
        Ok(Self {
            path: directory.join("credentials.json"),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn read(&self) -> Result<CredentialsFile, Value> {
        match fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| {
                store_failure(format!(
                    "The credentials file {} cannot be read: {error}.",
                    self.path.display()
                ))
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Ok(CredentialsFile::default())
            }
            Err(error) => Err(store_failure(format!(
                "The credentials file {} cannot be read: {error}.",
                self.path.display()
            ))),
        }
    }

    /// The credentials kept for this API, if any.
    pub fn get(&self, api: &str) -> Result<Option<Credentials>, Value> {
        Ok(self.read()?.apis.remove(api))
    }

    /// Keeps the credentials for this API, or forgets them with `None`.
    pub fn put(&self, api: &str, credentials: Option<Credentials>) -> Result<(), Value> {
        let mut file = self.read()?;
        match credentials {
            Some(credentials) => file.apis.insert(api.to_string(), credentials),
            None => file.apis.remove(api),
        };
        self.write(&file)
    }

    /// Writes the whole file through a temporary file in the same directory, created readable
    /// by the user only, then renamed over the old one, so that it is never half-written.
    fn write(&self, file: &CredentialsFile) -> Result<(), Value> {
        let fail = |error: std::io::Error| {
            store_failure(format!(
                "The credentials file {} cannot be written: {error}.",
                self.path.display()
            ))
        };
        let directory = self
            .path
            .parent()
            .expect("the credentials file is inside a directory");
        create_private_directory(directory).map_err(fail)?;
        let temporary = directory.join(format!(".credentials.{}.tmp", std::process::id()));
        let contents = serde_json::to_vec_pretty(file).expect("credentials serialize to JSON");
        let written = open_private(&temporary)
            .and_then(|mut handle| handle.write_all(&contents).and_then(|()| handle.sync_all()))
            .and_then(|()| fs::rename(&temporary, &self.path));
        if written.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        written.map_err(fail)
    }
}

#[cfg(unix)]
fn create_private_directory(directory: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    if directory.is_dir() {
        return Ok(());
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(directory)
}

#[cfg(not(unix))]
fn create_private_directory(directory: &Path) -> std::io::Result<()> {
    // On Windows the user's configuration directory is already private to the user.
    fs::create_dir_all(directory)
}

#[cfg(unix)]
fn open_private(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn open_private(path: &Path) -> std::io::Result<fs::File> {
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)
}

/// What to do after an error of the identity service, by its code.
fn hint_for(code: &str) -> &'static str {
    match code {
        "rate_limited" => {
            "Too many registrations from this network: wait a minute, then try again."
        }
        "invalid_grant" => {
            "Your identity has expired or is no longer valid: run `batzar auth register` again."
        }
        "invalid_request" => "Update the CLI: the API refused the form of its request.",
        _ => "Read the auth.md document of the API (at /auth.md) for what this error means.",
    }
}

fn unreachable(error: &reqwest::Error) -> Value {
    failure(
        "api_unreachable",
        format!("The API could not be reached: {error}."),
        "Check the network and the address given with --api-url or BATZAR_API_URL, then try again.",
    )
}

/// Reads an answer of the identity service: its JSON body on success, else its OAuth error
/// (`error`, `error_description`) in the error shape of the CLI.
async fn answer(response: reqwest::Response) -> Result<Value, Value> {
    let status = response.status();
    let body: Option<Value> = response.json().await.ok();
    if status.is_success() {
        return body.ok_or_else(|| {
            failure(
                "unexpected_response",
                format!("The API answered {status} with a body the CLI cannot read."),
                "Check that --api-url points at the Batzar API, and update the CLI.",
            )
        });
    }
    let field = |name: &str| {
        body.as_ref()
            .and_then(|body| body.get(name))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    match field("error") {
        Some(code) => {
            let message =
                field("error_description").unwrap_or_else(|| format!("The API answered {status}."));
            Err(failure(&code, message, hint_for(&code)))
        }
        None => Err(failure(
            "unexpected_response",
            format!("The API answered {status}, which the CLI does not expect."),
            "Check that --api-url points at the Batzar API, and update the CLI.",
        )),
    }
}

fn text(body: &Value, name: &str) -> Result<String, Value> {
    body.get(name)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| {
            failure(
                "unexpected_response",
                format!("The API's answer lacks the field {name}."),
                "Update the CLI.",
            )
        })
}

/// Exchanges the identity assertion for an access token, and keeps it in the credentials.
async fn renew(
    http: &reqwest::Client,
    api: &str,
    credentials: &mut Credentials,
) -> Result<(), Value> {
    let response = http
        .post(format!("{api}/oauth2/token"))
        .form(&[
            ("grant_type", JWT_BEARER),
            ("assertion", credentials.identity_assertion.as_str()),
        ])
        .send()
        .await
        .map_err(|error| unreachable(&error))?;
    let body = answer(response).await?;
    let access_token = text(&body, "access_token")?;
    let expires_in = body.get("expires_in").and_then(Value::as_u64).unwrap_or(0);
    credentials.access_token = Some(access_token);
    credentials.access_token_expires_at = Some(now_secs() + expires_in);
    Ok(())
}

/// Registers this Agent as `anonymous`, keeps its credentials and takes a first access token.
/// Returns what to print: who it is and what it may do, never a secret.
pub async fn register(
    store: &Store,
    http: &reqwest::Client,
    api: &str,
    region: Option<&str>,
) -> Result<Value, Value> {
    let mut request = json!({ "type": "anonymous" });
    if let Some(region) = region {
        request["region"] = json!(region);
    }
    let response = http
        .post(format!("{api}/agent/identity"))
        .json(&request)
        .send()
        .await
        .map_err(|error| unreachable(&error))?;
    let body = answer(response).await?;

    let mut credentials = Credentials {
        registration_id: text(&body, "registration_id")?,
        region: text(&body, "region")?,
        identity_assertion: text(&body, "identity_assertion")?,
        identity_expires_at: text(&body, "assertion_expires")?,
        claim_token: body
            .get("claim_token")
            .and_then(Value::as_str)
            .map(str::to_string),
        access_token: None,
        access_token_expires_at: None,
    };
    // Kept before the exchange, so that a failed exchange is retried by the next command.
    store.put(api, Some(credentials.clone()))?;
    renew(http, api, &mut credentials).await?;
    store.put(api, Some(credentials.clone()))?;

    Ok(json!({
        "registration_id": credentials.registration_id,
        "region": credentials.region,
        "scope": body.get("pre_claim_scopes").cloned().unwrap_or(Value::Null),
        "scope_description": body.get("pre_claim_scope_description").cloned().unwrap_or(Value::Null),
        "identity_expires_at": credentials.identity_expires_at,
        "credentials": store.path().display().to_string(),
    }))
}

/// The access token to send with a command: the kept one while it is valid, else a new one
/// from the identity assertion. `None` when this API has no identity here. An identity the
/// API no longer accepts is forgotten, with a note on standard error.
pub async fn access_token(
    store: &Store,
    http: &reqwest::Client,
    api: &str,
) -> Result<Option<String>, Value> {
    let Some(mut credentials) = store.get(api)? else {
        return Ok(None);
    };
    if let (Some(token), Some(expires_at)) = (
        &credentials.access_token,
        credentials.access_token_expires_at,
    ) && expires_at > now_secs() + RENEW_MARGIN_SECS
    {
        return Ok(Some(token.clone()));
    }
    match renew(http, api, &mut credentials).await {
        Ok(()) => {
            store.put(api, Some(credentials.clone()))?;
            Ok(credentials.access_token)
        }
        Err(error) if error.get("code").and_then(Value::as_str) == Some("invalid_grant") => {
            store.put(api, None)?;
            eprintln!(
                "note: the identity of registration {} has expired and was forgotten; run `batzar auth register` to register again.",
                credentials.registration_id
            );
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn credentials(id: &str) -> Credentials {
        Credentials {
            registration_id: id.into(),
            region: "eu".into(),
            identity_assertion: "assertion".into(),
            identity_expires_at: "2026-12-07T00:00:00.000Z".into(),
            claim_token: None,
            access_token: None,
            access_token_expires_at: None,
        }
    }

    #[test]
    fn credentials_are_kept_per_api_and_can_be_forgotten() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store {
            path: directory.path().join("nested").join("credentials.json"),
        };
        assert_eq!(store.get("https://a").unwrap(), None);

        store.put("https://a", Some(credentials("reg_a"))).unwrap();
        store.put("https://b", Some(credentials("reg_b"))).unwrap();
        assert_eq!(store.get("https://a").unwrap(), Some(credentials("reg_a")));

        store.put("https://a", None).unwrap();
        assert_eq!(store.get("https://a").unwrap(), None);
        assert_eq!(store.get("https://b").unwrap(), Some(credentials("reg_b")));
    }

    #[cfg(unix)]
    #[test]
    fn the_credentials_file_is_readable_by_its_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let store = Store {
            path: directory.path().join("batzar").join("credentials.json"),
        };
        store.put("https://a", Some(credentials("reg_a"))).unwrap();

        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(store.path()), 0o600);
        assert_eq!(mode(store.path().parent().unwrap()), 0o700);
    }

    #[test]
    fn a_malformed_file_is_reported_not_overwritten() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store {
            path: directory.path().join("credentials.json"),
        };
        fs::write(store.path(), "not json").unwrap();

        let error = store
            .put("https://a", Some(credentials("reg_a")))
            .unwrap_err();
        assert_eq!(error["code"], "credentials_unavailable");
        assert_eq!(fs::read_to_string(store.path()).unwrap(), "not json");
    }
}
