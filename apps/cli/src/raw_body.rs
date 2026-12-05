//! Keeps the body of the last response exactly as the API sent it, so that the
//! output shows every field, including those this version of the CLI does not
//! know yet. The generated client would otherwise drop them when it reads the
//! body into its types.

use std::sync::Mutex;

use progenitor_client::{ClientHooks, OperationInfo};

use crate::generated::sdk::Client;

static LAST_BODY: Mutex<Option<Vec<u8>>> = Mutex::new(None);

/// The body of the last response, if one arrived and is JSON.
pub fn last_json() -> Option<serde_json::Value> {
    let body = LAST_BODY.lock().ok()?.clone()?;
    serde_json::from_slice(&body).ok()
}

// Takes precedence over the default hooks the generated code declares for `&Client`.
impl ClientHooks<()> for Client {
    async fn exec(
        &self,
        request: reqwest::Request,
        _info: &OperationInfo,
    ) -> reqwest::Result<reqwest::Response> {
        let response = self.client.execute(request).await?;
        let status = response.status();
        let version = response.version();
        let headers = response.headers().clone();
        let body = response.bytes().await?.to_vec();
        if let Ok(mut last) = LAST_BODY.lock() {
            *last = Some(body.clone());
        }

        let mut rebuilt = http::Response::new(body);
        *rebuilt.status_mut() = status;
        *rebuilt.version_mut() = version;
        *rebuilt.headers_mut() = headers;
        Ok(reqwest::Response::from(rebuilt))
    }
}
