//! Development only: GitOpen's commands over HTTP, so the interface can run in a
//! normal browser against real repositories. See `e2e/`. It only listens on this
//! computer, and only answers the page whose address it is given.
//!
//!     cargo run --example bridge -- 5298 http://localhost:5299

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{LazyLock, Mutex};

use serde_json::{Value, json};
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponseBody};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder, mock_context, noop_assets};
use tauri::webview::InvokeRequest;

/// What commands have sent through each channel, until the page asks for it.
static MESSAGES: LazyLock<Mutex<HashMap<u64, Vec<Value>>>> = LazyLock::new(Default::default);

fn main() {
    let mut args = std::env::args().skip(1);
    let port: u16 = args.next().and_then(|p| p.parse().ok()).expect("a port");
    let origin = args.next().expect("the address of the page");

    let builder = gitopen_lib::with_commands(mock_builder()).channel_interceptor(|_, channel, index, body| {
        if let InvokeResponseBody::Json(message) = body {
            let message = serde_json::from_str::<Value>(message).unwrap_or_default();
            MESSAGES.lock().unwrap().entry(channel.0.into()).or_default().push(json!({ "index": index, "message": message }));
        }
        true
    });
    let app = builder.build(mock_context(noop_assets())).unwrap();
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
    let listener = TcpListener::bind(("127.0.0.1", port)).unwrap();
    println!("ready");
    for stream in listener.incoming().flatten() {
        let (webview, origin) = (webview.clone(), origin.clone());
        std::thread::spawn(move || answer(stream, &webview, &origin));
    }
}

fn answer(mut stream: TcpStream, webview: &tauri::WebviewWindow<MockRuntime>, origin: &str) -> Option<()> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let (mut line, mut length, mut from) = (String::new(), 0, String::new());
    let mut first = String::new();
    reader.read_line(&mut first).ok()?;
    while reader.read_line(&mut line).ok()? > 2 {
        let (name, value) = line.trim().split_once(':')?;
        match name.to_lowercase().as_str() {
            "content-length" => length = value.trim().parse().ok()?,
            "origin" => from = value.trim().to_string(),
            _ => {}
        }
        line.clear();
    }
    let (status, body) = if from != origin {
        ("403 Forbidden", "{}".to_string())
    } else if first.starts_with("OPTIONS") {
        ("204 No Content", String::new())
    } else {
        let mut body = vec![0; length];
        reader.read_exact(&mut body).ok()?;
        ("200 OK", run(webview, &body)?)
    };
    write!(
        stream,
        "HTTP/1.1 {status}\r\nAccess-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Headers: content-type\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .ok()
}

fn run(webview: &tauri::WebviewWindow<MockRuntime>, body: &[u8]) -> Option<String> {
    let request: Value = serde_json::from_slice(body).ok()?;
    if request["cmd"] == "bridge|messages" {
        let messages = MESSAGES.lock().unwrap().remove(&request["args"]["channel"].as_u64()?);
        return Some(json!({ "ok": messages.unwrap_or_default() }).to_string());
    }
    let result = get_ipc_response(
        webview,
        InvokeRequest {
            cmd: request["cmd"].as_str()?.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" }.parse().unwrap(),
            body: InvokeBody::Json(request["args"].clone()),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    );
    let answer = match result {
        Ok(body) => json!({ "ok": body.deserialize::<Value>().ok()? }),
        Err(error) => json!({ "error": error }),
    };
    Some(answer.to_string())
}
