//! The `batzar` binary, run as an Agent runs it, against a stand-in for the API
//! that answers one request with a canned response.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::thread;

use assert_cmd::Command;
use predicates::prelude::*;

/// Serves one request, answers it with `status` and the JSON `body`, and
/// returns the base URL and a handle that yields the request line.
fn api_answering(status: &str, body: &str) -> (String, thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let response = format!(
        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    let handle = thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream);
        let mut request_line = String::new();
        reader.read_line(&mut request_line).unwrap();
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap() > 2 {
            line.clear();
        }
        reader.get_mut().write_all(response.as_bytes()).unwrap();
        request_line.trim_end().to_string()
    });
    (url, handle)
}

fn batzar() -> Command {
    let mut command = Command::cargo_bin("batzar").unwrap();
    command.env_remove("BATZAR_API_URL");
    command
}

/// What `GET /v1/health` answers when every Region answers.
const HEALTHY: &str = r#"{"status":"ok","regions":{"eu":{"account_store":"ok","project_object":"ok"},"us":{"account_store":"ok","project_object":"ok"}}}"#;

const NOT_FOUND: &str = r#"{"code":"route_not_found","message":"No GET operation exists at this path.","hint":"Check the method and the path."}"#;

#[test]
fn health_get_prints_a_readable_result() {
    let (url, api) = api_answering("200 OK", HEALTHY);

    batzar()
        .args(["health", "get", "--api-url", &url])
        .assert()
        .success()
        .stdout(concat!(
            "status: ok\n",
            r#"regions: {"eu":{"account_store":"ok","project_object":"ok"},"us":{"account_store":"ok","project_object":"ok"}}"#,
            "\n",
        ));
    assert_eq!(api.join().unwrap(), "GET /v1/health HTTP/1.1");
}

#[test]
fn json_prints_the_body_as_json() {
    let (url, _api) = api_answering("200 OK", HEALTHY);

    batzar()
        .args(["--json", "health", "get", "--api-url", &url])
        .assert()
        .success()
        .stdout(format!("{HEALTHY}\n"));
}

#[test]
fn the_api_address_comes_from_batzar_api_url() {
    let (url, api) = api_answering("200 OK", HEALTHY);

    batzar()
        .env("BATZAR_API_URL", &url)
        .args(["health", "get"])
        .assert()
        .success();
    assert_eq!(api.join().unwrap(), "GET /v1/health HTTP/1.1");
}

#[test]
fn the_flag_wins_over_the_environment() {
    let (url, api) = api_answering("200 OK", HEALTHY);

    batzar()
        .env("BATZAR_API_URL", "http://127.0.0.1:9")
        .args(["health", "get", "--api-url", &url])
        .assert()
        .success();
    assert_eq!(api.join().unwrap(), "GET /v1/health HTTP/1.1");
}

#[test]
fn the_api_address_defaults_to_api_batzar_io() {
    batzar()
        .arg("--help")
        .assert()
        .success()
        .stdout(predicate::str::contains("[default: https://api.batzar.io]"));
}

#[test]
fn a_failed_call_prints_code_message_and_hint_and_exits_non_zero() {
    let (url, _api) = api_answering("404 Not Found", NOT_FOUND);

    batzar()
        .args(["health", "get", "--api-url", &url])
        .assert()
        .code(1)
        .stdout("")
        .stderr(
            "error [route_not_found]: No GET operation exists at this path.\n\
             hint: Check the method and the path.\n",
        );
}

#[test]
fn a_failed_call_with_json_prints_the_error_as_json() {
    let (url, _api) = api_answering("500 Internal Server Error", NOT_FOUND);

    let assert = batzar()
        .args(["--json", "health", "get", "--api-url", &url])
        .assert()
        .code(1);
    let printed: serde_json::Value = serde_json::from_slice(&assert.get_output().stderr).unwrap();
    assert_eq!(
        printed,
        serde_json::from_str::<serde_json::Value>(NOT_FOUND).unwrap()
    );
}

#[test]
fn an_unreachable_api_is_a_failed_call_with_a_hint() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);

    batzar()
        .args(["health", "get", "--api-url", &url])
        .assert()
        .code(1)
        .stderr(predicate::str::starts_with("error [api_unreachable]: "))
        .stderr(predicate::str::contains("hint: "));
}

#[test]
fn version_prints_the_version_changesets_manages() {
    let package: serde_json::Value = serde_json::from_str(include_str!("../package.json")).unwrap();
    let version = package["version"].as_str().unwrap();

    // Cargo.toml must carry the number Changesets wrote: `cargo xtask sync-version`.
    assert_eq!(env!("CARGO_PKG_VERSION"), version);
    batzar()
        .arg("--version")
        .assert()
        .success()
        .stdout(format!("batzar {version}\n"));
}

#[test]
fn json_keeps_fields_this_cli_does_not_know_yet() {
    let body = r#"{"status":"ok","regions":{"eu":{"account_store":"ok","project_object":"ok","inbox_object":"ok"},"us":{"account_store":"ok","project_object":"ok"}},"version":"1"}"#;
    let (url, _api) = api_answering("200 OK", body);

    batzar()
        .args(["--json", "health", "get", "--api-url", &url])
        .assert()
        .success()
        .stdout(format!("{body}\n"));
}

#[test]
fn an_error_body_keeps_the_code_of_the_api_even_if_its_shape_changed() {
    let body = r#"{"code":"quota_exceeded","message":"Too many writes.","hint":"Wait a minute.","retry_after":60}"#;
    let (url, _api) = api_answering("429 Too Many Requests", body);

    batzar()
        .args(["--json", "health", "get", "--api-url", &url])
        .assert()
        .code(1)
        .stderr(format!("{body}\n"));
}

#[test]
fn a_trailing_slash_in_the_api_address_is_ignored() {
    let (url, api) = api_answering("200 OK", HEALTHY);

    batzar()
        .args(["health", "get", "--api-url", &format!("{url}/")])
        .assert()
        .success();
    assert_eq!(api.join().unwrap(), "GET /v1/health HTTP/1.1");
}

#[test]
fn an_invalid_api_address_is_refused_before_any_call() {
    batzar()
        .args(["health", "get", "--api-url", "notaurl"])
        .assert()
        .code(1)
        .stderr(predicate::str::starts_with("error [invalid_api_url]: "))
        .stderr(predicate::str::contains("hint: "));
}
