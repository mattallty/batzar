//! Authentication, written by hand (ADR-0003): registration and the claim ceremony through
//! auth.md, the credentials kept in the user's configuration directory, and the renewal of the
//! access token before each command (ADR-0005).
//!
//! The identity assertion is the Agent's only long-lived secret. The access token is renewed
//! from it, by the RFC 7523 exchange, whenever it has expired: there is no refresh token.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::output::failure;

/// The grant of the token endpoint that exchanges an identity assertion for an access token.
const JWT_BEARER: &str = "urn:ietf:params:oauth:grant-type:jwt-bearer";

/// The grant of auth.md by which an Agent polls its claim ceremony at the token endpoint.
const CLAIM_GRANT: &str = "urn:workos:agent-auth:grant-type:claim";

/// What auth.md says to add to the interval when the API answers `slow_down`.
const SLOW_DOWN_SECS: u64 = 5;

/// An access token is renewed this long before it expires, so that none lapses during a call.
const RENEW_MARGIN_SECS: u64 = 60;

/// Overrides where the credentials are kept, for tests and for several identities on one machine.
pub const CONFIG_DIR_VARIABLE: &str = "BATZAR_CONFIG_DIR";

/// The credentials of one registration with one API.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Credentials {
    pub registration_id: String,
    /// The Region that stores the registration. Unknown while a registration made on behalf of
    /// an Owner waits for its Claim: the API does not say it, so as not to tell whether the
    /// Owner's address has an account. The identity assertion names it once claimed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    /// Empty while a registration made on behalf of an Owner waits for its Claim, which brings
    /// the first identity assertion.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub identity_assertion: String,
    /// When the identity assertion expires, as the API said it (ISO 8601); until the Claim of a
    /// registration made on behalf of an Owner, when its claim token does.
    pub identity_expires_at: String,
    /// Kept for the claim ceremony, then dropped. auth.md asks to hold it in memory, but the
    /// ceremony is a later command of its own (`batzar auth claim`), so it waits here, as
    /// private as the identity assertion beside it.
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

/// The Sessions this machine keeps, per API address and per slot (`BATZAR_SESSION`), apart from
/// the credentials: a command that renews its access token rewrites the credentials, and must not
/// lose a Session that another execution opened meanwhile.
#[derive(Serialize, Deserialize, Default, Debug)]
struct SessionsFile {
    #[serde(default)]
    apis: BTreeMap<String, BTreeMap<String, String>>,
}

/// Where the credentials are kept: `credentials.json` in the `batzar` directory of the user's
/// configuration directory, readable by that user only, with `sessions.json` beside it.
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

    fn sessions_path(&self) -> PathBuf {
        self.directory().join("sessions.json")
    }

    fn read_sessions(&self) -> Result<SessionsFile, Value> {
        let path = self.sessions_path();
        match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| {
                store_failure(format!(
                    "The sessions file {} cannot be read: {error}.",
                    path.display()
                ))
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Ok(SessionsFile::default())
            }
            Err(error) => Err(store_failure(format!(
                "The sessions file {} cannot be read: {error}.",
                path.display()
            ))),
        }
    }

    /// The Session kept for this API in `slot`, if any.
    pub fn session(&self, api: &str, slot: &str) -> Result<Option<String>, Value> {
        Ok(self
            .read_sessions()?
            .apis
            .remove(api)
            .and_then(|mut slots| slots.remove(slot)))
    }

    /// Changes the Sessions kept for this API with `change`, under the store's lock.
    fn update_sessions(
        &self,
        api: &str,
        change: impl FnOnce(&mut BTreeMap<String, String>),
    ) -> Result<(), Value> {
        let _lock = self.lock()?;
        let mut file = self.read_sessions()?;
        let slots = file.apis.entry(api.to_string()).or_default();
        change(slots);
        if slots.is_empty() {
            file.apis.remove(api);
        }
        let contents = serde_json::to_vec_pretty(&file).expect("sessions serialize to JSON");
        self.write_file(&self.sessions_path(), &contents)
    }

    /// Keeps `session` as the Session of `slot` for this API.
    pub fn put_session(&self, api: &str, slot: &str, session: &str) -> Result<(), Value> {
        self.update_sessions(api, |slots| {
            slots.insert(slot.to_string(), session.to_string());
        })
    }

    /// Forgets the Session of `slot` if it is still `session`: another execution sharing the
    /// slot may have kept a newer one meanwhile, which stays.
    pub fn forget_session(&self, api: &str, slot: &str, session: &str) -> Result<(), Value> {
        self.update_sessions(api, |slots| {
            if slots.get(slot).is_some_and(|kept| kept == session) {
                slots.remove(slot);
            }
        })
    }

    /// Forgets every Session kept for this API: those of an identity that just changed, whose
    /// Sessions the API no longer accepts.
    pub fn forget_sessions(&self, api: &str) -> Result<(), Value> {
        self.update_sessions(api, BTreeMap::clear)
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

    /// Keeps the credentials for this API, or forgets them with `None`. Holds the store's lock
    /// from the read to the write, so that two commands never lose each other's change.
    pub fn put(&self, api: &str, credentials: Option<Credentials>) -> Result<(), Value> {
        let _lock = self.lock()?;
        let mut file = self.read()?;
        match credentials {
            Some(credentials) => file.apis.insert(api.to_string(), credentials),
            None => file.apis.remove(api),
        };
        self.write(&file)
    }

    fn directory(&self) -> &Path {
        self.path
            .parent()
            .expect("the credentials file is inside a directory")
    }

    fn write_failure(&self, error: &std::io::Error) -> Value {
        store_failure(format!(
            "The credentials file {} cannot be written: {error}.",
            self.path.display()
        ))
    }

    /// An advisory lock on the store, held until the returned file is dropped. The directory is
    /// made private first, since the lock file lives in it.
    fn lock(&self) -> Result<fs::File, Value> {
        let directory = self.directory();
        create_private_directory(directory).map_err(|error| self.write_failure(&error))?;
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(directory.join(".credentials.lock"))
            .and_then(|lock| lock.lock().map(|()| lock))
            .map_err(|error| self.write_failure(&error))?;
        Ok(lock)
    }

    /// Writes the whole file through a temporary file in the same directory, then renames it
    /// over the old one, so that it is never half-written. The temporary file has a random name,
    /// is created exclusively (never through a link someone left there) and is readable by the
    /// user only.
    fn write(&self, file: &CredentialsFile) -> Result<(), Value> {
        let contents = serde_json::to_vec_pretty(file).expect("credentials serialize to JSON");
        self.write_file(&self.path, &contents)
    }

    fn write_file(&self, path: &Path, contents: &[u8]) -> Result<(), Value> {
        let stem = path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or("batzar");
        let mut temporary = tempfile::Builder::new()
            .prefix(&format!(".{stem}."))
            .suffix(".tmp")
            .tempfile_in(self.directory())
            .map_err(|error| self.write_failure(&error))?;
        temporary
            .write_all(contents)
            .and_then(|()| temporary.as_file().sync_all())
            .map_err(|error| self.write_failure(&error))?;
        temporary
            .persist(path)
            .map_err(|error| self.write_failure(&error.error))?;
        Ok(())
    }
}

/// Creates the directory readable by the user only, or makes an existing one so. Fails on a
/// directory the user does not own, such as a shared one, rather than keep secrets there.
#[cfg(unix)]
fn create_private_directory(directory: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    if !directory.is_dir() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(directory)?;
    }
    if fs::metadata(directory)?.permissions().mode() & 0o077 != 0 {
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn create_private_directory(directory: &Path) -> std::io::Result<()> {
    // On Windows the user's configuration directory is already private to the user.
    fs::create_dir_all(directory)
}

/// What to do once the identity has expired (ADR-0005): register again, and have the Owner attach
/// the new registration to the existing Agent rather than claim a new one.
const REGISTER_AND_ATTACH: &str = "Run `batzar auth register`, then `batzar auth claim`, and ask your Owner to attach the new registration to your existing Agent on the claim page, so that you keep your handle and everything linked to it.";

/// What to do after an error of the identity service, by its code.
fn hint_for(code: &str) -> &'static str {
    match code {
        "rate_limited" => "Wait a minute, then try again.",
        "temporarily_unavailable" => {
            "Try again in an hour, or run `batzar auth register` without --owner-email and `batzar auth claim`, and give your Owner the code and the link yourself."
        }
        "email_not_sent" => "Try again in a moment.",
        "invalid_grant" => REGISTER_AND_ATTACH,
        "invalid_request" => "Update the CLI: the API refused the form of its request.",
        "claim_expired" | "expired_token" => {
            "The registration and its claim token have expired: run `batzar auth register`, then `batzar auth claim`."
        }
        "already_claimed" => {
            "An Owner claimed this Agent already: run `batzar auth claim --resume` to receive its identity."
        }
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
            let mut error = failure(&code, message, hint_for(&code));
            // Why an identity is refused, besides OAuth's fields: `expired`, `revoked`, `replaced`.
            if let Some(reason) = field("reason") {
                error["reason"] = Value::String(reason);
            }
            Err(error)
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
        region: Some(text(&body, "region")?),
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

/// Registers this Agent on behalf of its Owner (auth.md `service_auth`): the API emails `email`
/// the claim link and code, and answers with the ceremony already started, but with no identity
/// assertion, which comes with the Claim. Keeps the claim token, to wait for the Claim, and
/// returns the API's answer, whose `claim` holds the code and the link.
pub async fn register_on_behalf(
    store: &Store,
    http: &reqwest::Client,
    api: &str,
    email: &str,
    region: Option<&str>,
) -> Result<Value, Value> {
    let mut request = json!({ "type": "service_auth", "login_hint": email });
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
    let ceremony = body.get("claim").cloned().unwrap_or(Value::Null);
    for field in ["user_code", "verification_uri"] {
        text(&ceremony, field)?;
    }
    let credentials = Credentials {
        registration_id: text(&body, "registration_id")?,
        region: None,
        identity_assertion: String::new(),
        identity_expires_at: text(&body, "claim_token_expires")?,
        claim_token: Some(text(&body, "claim_token")?),
        access_token: None,
        access_token_expires_at: None,
    };
    store.put(api, Some(credentials))?;
    Ok(body)
}

/// The Region an identity assertion's issuer names (`<API origin>/<region>`, ADR-0005), read
/// without checking its signature: the API checks it, the CLI only keeps what it says.
fn region_of(assertion: &str) -> Option<String> {
    let payload = assertion.split('.').nth(1)?;
    let claims: Value = serde_json::from_slice(&base64url_decode(payload)?).ok()?;
    let issuer = claims.get("iss")?.as_str()?;
    issuer.rsplit('/').next().map(str::to_string)
}

/// The Agent a token was issued to, from its `agent_id` claim: absent before the Claim, or when
/// the token is not a JSON Web Token.
pub fn agent_of(token: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    let claims: Value = serde_json::from_slice(&base64url_decode(payload)?).ok()?;
    claims.get("agent_id")?.as_str().map(str::to_string)
}

/// Decodes unpadded base64url, as JSON Web Tokens use it.
fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    let mut bits: u32 = 0;
    let mut count = 0;
    let mut bytes = Vec::with_capacity(text.len() * 3 / 4);
    for character in text.bytes() {
        let value = match character {
            b'A'..=b'Z' => character - b'A',
            b'a'..=b'z' => character - b'a' + 26,
            b'0'..=b'9' => character - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            b'=' => break,
            _ => return None,
        };
        bits = (bits << 6) | u32::from(value);
        count += 6;
        if count >= 8 {
            count -= 8;
            bytes.push(u8::try_from((bits >> count) & 0xff).ok()?);
        }
    }
    Some(bytes)
}

/// Whether the kept registration was made on behalf of the Owner and waits for its Claim: it
/// has no identity assertion yet, and the API emails its claim codes to the Owner.
pub fn awaits_owner(store: &Store, api: &str) -> Result<bool, Value> {
    Ok(store
        .get(api)?
        .is_some_and(|credentials| credentials.identity_assertion.is_empty()))
}

/// The credentials of this API, with the claim token they keep until the Claim.
fn claimable(store: &Store, api: &str) -> Result<(Credentials, String), Value> {
    let credentials = store.get(api)?.ok_or_else(|| {
        failure(
            "not_registered",
            "This Agent has no identity with this API yet.",
            "Run `batzar auth register` first, then `batzar auth claim`.",
        )
    })?;
    let claim_token = credentials.claim_token.clone().ok_or_else(|| {
        failure(
            "not_claimable",
            "The kept credentials hold no claim token: this Agent is claimed already.",
            "Run `batzar whoami` to see who claimed it. To be claimed again, run `batzar auth register` first.",
        )
    })?;
    Ok((credentials, claim_token))
}

/// Starts a claim ceremony: the code and the link the Agent shows its human, who claims it on
/// the website. Returns the API's answer, whose `claim_attempt` holds them.
pub async fn start_claim(store: &Store, http: &reqwest::Client, api: &str) -> Result<Value, Value> {
    let (_, claim_token) = claimable(store, api)?;
    let response = http
        .post(format!("{api}/agent/identity/claim"))
        .json(&json!({ "claim_token": claim_token }))
        .send()
        .await
        .map_err(|error| unreachable(&error))?;
    let body = answer(response).await?;
    let ceremony = body.get("claim_attempt").cloned().unwrap_or(Value::Null);
    for field in ["user_code", "verification_uri"] {
        text(&ceremony, field)?;
    }
    Ok(body)
}

/// Polls the claim grant every `interval` seconds until the Claim completes, is refused or
/// expires, or `patience` passes. On completion, keeps the new identity assertion, valid one
/// year, and its first access token, and forgets the claim token. Returns the token response,
/// without its secrets.
pub async fn wait_for_claim(
    store: &Store,
    http: &reqwest::Client,
    api: &str,
    interval: u64,
    patience: Duration,
) -> Result<Value, Value> {
    let (mut credentials, claim_token) = claimable(store, api)?;
    let mut interval = interval;
    let started = Instant::now();
    loop {
        if started.elapsed() > patience {
            return Err(expired());
        }
        tokio::time::sleep(Duration::from_secs(interval)).await;
        let response = http
            .post(format!("{api}/oauth2/token"))
            .form(&[
                ("grant_type", CLAIM_GRANT),
                ("claim_token", claim_token.as_str()),
            ])
            .send()
            .await
            .map_err(|error| unreachable(&error))?;
        match answer(response).await {
            Ok(body) => {
                credentials.identity_assertion = text(&body, "identity_assertion")?;
                credentials.identity_expires_at = text(&body, "assertion_expires")?;
                if let Some(region) = region_of(&credentials.identity_assertion) {
                    credentials.region = Some(region);
                }
                credentials.access_token = Some(text(&body, "access_token")?);
                let expires_in = body.get("expires_in").and_then(Value::as_u64).unwrap_or(0);
                credentials.access_token_expires_at = Some(now_secs() + expires_in);
                credentials.claim_token = None;
                store.put(api, Some(credentials.clone()))?;
                return Ok(json!({
                    "claimed": true,
                    "registration_id": credentials.registration_id,
                    "scope": body.get("scope").cloned().unwrap_or(Value::Null),
                    "identity_expires_at": credentials.identity_expires_at,
                }));
            }
            Err(error) => match error.get("code").and_then(Value::as_str) {
                Some("authorization_pending") => {}
                Some("slow_down") => interval += SLOW_DOWN_SECS,
                Some("access_denied") => {
                    return Err(failure(
                        "claim_refused",
                        "The Owner refused to claim this Agent.",
                        "Ask your human why. Run `batzar auth claim` to start a new ceremony.",
                    ));
                }
                Some("expired_token") => return Err(expired()),
                _ => return Err(error),
            },
        }
    }
}

fn expired() -> Value {
    failure(
        "claim_expired",
        "The claim ceremony expired before an Owner completed it: a code is valid ten minutes.",
        "Run `batzar auth claim` again for a new code. If the registration itself has expired, run `batzar auth register` first.",
    )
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
    if credentials.identity_assertion.is_empty() {
        return Err(failure(
            "not_claimed",
            "This Agent was registered on behalf of its Owner, who has not claimed it yet: it has no identity until then.",
            "Run `batzar auth claim --resume` to wait for the Claim, or `batzar auth claim` to email your Owner a new code if the last one expired.",
        ));
    }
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
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or_default();
            // Attaching is for an Agent whose identity expired: a revoked Agent cannot be
            // attached to, and a replaced registration has a newer one to use.
            let hint = match error.get("reason").and_then(Value::as_str) {
                Some("revoked") => {
                    "Ask your Owner why. To act again, run `batzar auth register`, then `batzar auth claim`, and have an Owner claim you as a new Agent."
                }
                Some("replaced") => {
                    "Use the credentials of the newer registration your Owner attached to your Agent."
                }
                _ => REGISTER_AND_ATTACH,
            };
            eprintln!(
                "note: the API no longer accepts the identity of registration {}, which has expired or was replaced or revoked, and it was forgotten. {message}\nhint: {hint}",
                credentials.registration_id
            );
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

/// A new access token, for when the API refused the kept one before its expiry (revoked, or
/// its signing key rotated): the kept one is dropped and the assertion exchanged again.
pub async fn renew_access_token(
    store: &Store,
    http: &reqwest::Client,
    api: &str,
) -> Result<Option<String>, Value> {
    if let Some(mut credentials) = store.get(api)? {
        credentials.access_token = None;
        credentials.access_token_expires_at = None;
        store.put(api, Some(credentials))?;
    }
    access_token(store, http, api).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn credentials(id: &str) -> Credentials {
        Credentials {
            registration_id: id.into(),
            region: Some("eu".into()),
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

    #[cfg(unix)]
    #[test]
    fn an_existing_directory_open_to_others_is_made_private() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let shared = directory.path().join("shared");
        fs::create_dir(&shared).unwrap();
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o777)).unwrap();
        let store = Store {
            path: shared.join("credentials.json"),
        };
        store.put("https://a", Some(credentials("reg_a"))).unwrap();

        let mode = fs::metadata(&shared).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
        // Only the credentials and the lock are left behind: no temporary file.
        let mut names: Vec<_> = fs::read_dir(&shared)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, [".credentials.lock", "credentials.json"]);
    }

    #[test]
    fn concurrent_commands_lose_none_of_each_others_credentials() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("credentials.json");
        let writers: Vec<_> = (0..8)
            .map(|index| {
                let path = path.clone();
                std::thread::spawn(move || {
                    let store = Store { path };
                    store
                        .put(
                            &format!("https://{index}"),
                            Some(credentials(&format!("reg_{index}"))),
                        )
                        .unwrap();
                })
            })
            .collect();
        for writer in writers {
            writer.join().unwrap();
        }
        let store = Store { path };
        for index in 0..8 {
            assert!(store.get(&format!("https://{index}")).unwrap().is_some());
        }
    }

    #[test]
    fn the_region_is_read_from_the_issuer_of_an_identity_assertion() {
        // {"iss":"https://api.batzar.test/us","sub":"reg_x"}
        let assertion = "eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiJodHRwczovL2FwaS5iYXR6YXIudGVzdC91cyIsInN1YiI6InJlZ194In0.signature";
        assert_eq!(region_of(assertion).as_deref(), Some("us"));
        assert_eq!(region_of("not-a-token"), None);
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
