//! The web server: the page itself, and the API behind it. Listens on 127.0.0.1 only.

use std::collections::HashMap;
use std::convert::Infallible;
use std::path::Path;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};

use crate::api::{Api, Request};
use crate::util::{dec, iso_time, now_ms, Error, Result};

macro_rules! page {
    ($($path:literal => $kind:literal),* $(,)?) => {
        &[$((concat!("/", $path), $kind, include_bytes!(concat!("../public/", $path)) as &[u8])),*]
    };
}

/// The page is part of the program, so there is nothing to install next to it.
const FILES: &[(&str, &str, &[u8])] = page! {
    "index.html" => "text/html; charset=utf-8",
    "style.css" => "text/css; charset=utf-8",
    "favicon.svg" => "image/svg+xml",
    "wharfkey.ico" => "image/x-icon",
    "js/app.js" => "text/javascript; charset=utf-8",
    "js/gate.js" => "text/javascript; charset=utf-8",
    "js/icons.js" => "text/javascript; charset=utf-8",
    "js/manage.js" => "text/javascript; charset=utf-8",
    "js/model.js" => "text/javascript; charset=utf-8",
    "js/theme.js" => "text/javascript; charset=utf-8",
    "js/ui.js" => "text/javascript; charset=utf-8",
};

const HEADERS: &[(&str, &str)] = &[
    ("Cache-Control", "no-store"),
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "no-referrer"),
    ("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"),
];

type Answer = Response<Full<Bytes>>;

fn answer(status: u16, kind: &str, body: impl Into<Bytes>) -> Answer {
    let mut response = Response::new(Full::new(body.into()));
    *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let headers = response.headers_mut();
    for (name, value) in HEADERS {
        headers.insert(*name, hyper::header::HeaderValue::from_static(value));
    }
    if let Ok(kind) = kind.parse() {
        headers.insert("Content-Type", kind);
    }
    response
}

fn json_answer(status: u16, body: &Value) -> Answer {
    answer(status, "application/json; charset=utf-8", body.to_string())
}

async fn read_body(body: Incoming, limit: usize) -> Result<Value> {
    let wrong = || Error::bad("invalid JSON");
    let bytes = http_body_util::Limited::new(body, limit).collect().await.map_err(|e| {
        if e.is::<http_body_util::LengthLimitError>() { Error::with(413, "That is too much data") } else { wrong() }
    })?;
    let bytes = bytes.to_bytes();
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice::<Value>(&bytes).ok().filter(Value::is_object).ok_or_else(wrong)
}

async fn respond(api: Arc<Api>, port: u16, request: hyper::Request<Incoming>) -> Answer {
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    // Only answer to our own address, and only to our own page: blocks other websites and DNS rebinding.
    let ours = |host: &str| host == format!("localhost:{port}") || host == format!("127.0.0.1:{port}");
    if !ours(&header("host").to_lowercase()) {
        return answer(421, "text/plain", "Misdirected request");
    }
    let path = request.uri().path().to_string();
    if !path.starts_with("/api/") {
        if request.method() != "GET" {
            return answer(405, "text/plain", "Method not allowed");
        }
        let wanted = if path == "/" { "/index.html" } else { &path };
        return match FILES.iter().find(|(name, ..)| *name == wanted) {
            Some((_, kind, bytes)) => answer(200, kind, Bytes::from_static(bytes)),
            None => answer(404, "text/plain", "Not found"),
        };
    }
    let origin = header("origin");
    if (!origin.is_empty() && !origin.strip_prefix("http://").is_some_and(ours)) || header("x-portal") != "1" {
        return json_answer(403, &json!({ "error": "forbidden" }));
    }

    let cookie = format!("wharfkey_{port}=");
    let token = header("cookie").split(';').find_map(|c| c.trim().strip_prefix(&cookie).map(String::from)).unwrap_or_default();
    let query: HashMap<String, String> = request.uri().query().unwrap_or_default().split('&').filter_map(|p| p.split_once('=')).map(|(k, v)| (dec(k), dec(v))).collect();
    let route = format!("{} {path}", request.method());
    let limit = match route.as_str() {
        "POST /api/backup" => 5 << 20,
        "POST /api/stacks/save" => 700_000,
        _ => 64 << 10,
    };
    let (result, session) = match read_body(request.into_body(), limit).await {
        Err(e) => (Err(e), None),
        Ok(body) => {
            let mut r = Request { query, body, token, session: None };
            let result = api.handle(&route, &mut r).await;
            (result, r.session)
        }
    };
    let mut response = match result {
        Ok(Some(value)) => json_answer(200, &value),
        Ok(None) => json_answer(404, &json!({ "error": "not found" })),
        Err(e) => {
            if e.status == 500 {
                eprintln!("{} {route} {}", iso_time(now_ms()), e.message);
            }
            json_answer(e.status, &json!({ "error": e.message }))
        }
    };
    if let Some(token) = session {
        let ends = if token.is_empty() { "; Max-Age=0" } else { "" };
        if let Ok(value) = format!("{cookie}{token}; Path=/; HttpOnly; SameSite=Strict{ends}").parse() {
            response.headers_mut().insert("Set-Cookie", value);
        }
    }
    response
}

pub async fn serve(home: &Path, port: u16) -> Result<()> {
    std::fs::create_dir_all(home)?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.map_err(|e| match e.kind() {
        std::io::ErrorKind::AddrInUse => Error::new(format!("Port {port} is already in use.")),
        _ => Error::from(e),
    })?;
    println!("Wharfkey is on http://localhost:{port}");
    let api = Arc::new(Api::new(home, port));
    api.started();
    let accept = async {
        loop {
            let Ok((stream, _)) = listener.accept().await else { continue };
            let api = api.clone();
            tokio::spawn(async move {
                let service = service_fn(move |request| {
                    let api = api.clone();
                    async move { Ok::<_, Infallible>(respond(api, port, request).await) }
                });
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
            });
        }
    };
    tokio::select! {
        () = accept => {}
        () = asked_to_stop() => {}
    }
    api.stop();
    crate::util::pause(200).await; // lets the programs it started end first
    Ok(())
}

pub async fn asked_to_stop() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut end = signal(SignalKind::terminate()).expect("signals work");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = end.recv() => {}
        }
    }
    #[cfg(windows)]
    {
        let mut close = tokio::signal::windows::ctrl_break().expect("signals work");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = close.recv() => {}
        }
    }
}
