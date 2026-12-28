//! The web server: the page itself, and the API behind it. Only this PC can reach it.

use std::collections::HashMap;
use std::convert::Infallible;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};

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
    ("Cross-Origin-Resource-Policy", "same-origin"),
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

async fn respond(api: Arc<Api>, port: u16, barred: bool, request: hyper::Request<Incoming>) -> Answer {
    if barred {
        return json_answer(403, &json!({ "error": "Programs in containers and virtual machines may not use Wharfkey" }));
    }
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
    let key = header("x-wharfkey-key");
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
            let mut r = Request { query, body, token, key, session: None };
            let asks_only = route.starts_with("GET ");
            let route = route.clone();
            let work = async move {
                let result = api.handle(&route, &mut r).await;
                (result, r.session)
            };
            if asks_only {
                work.await
            } else {
                // Closing the page drops this answer. What was started must still be finished: half a
                // project stopped, or Podman stopped and not started again, is worse than either.
                tokio::spawn(work).await.unwrap_or_else(|e| (Err(Error::new(format!("Something went wrong inside Wharfkey: {e}"))), None))
            }
        }
    };
    let mut response = match result {
        Ok(Some(mut value)) => {
            if let Some(s) = session.as_ref().filter(|s| !s.key.is_empty()) {
                value["key"] = json!(s.key);
            }
            json_answer(200, &value)
        }
        Ok(None) => json_answer(404, &json!({ "error": "not found" })),
        Err(e) => {
            if e.status == 500 {
                eprintln!("{} {route} {}", iso_time(now_ms()), e.message);
            }
            json_answer(e.status, &json!({ "error": e.message }))
        }
    };
    if let Some(s) = session {
        let ends = if s.token.is_empty() { "; Max-Age=0" } else { "" };
        if let Ok(value) = format!("{cookie}{}; Path=/; HttpOnly; SameSite=Strict{ends}", s.token).parse() {
            response.headers_mut().insert("Set-Cookie", value);
        }
    }
    response
}

async fn connection(api: Arc<Api>, port: u16, stream: TcpStream) {
    let (Ok(peer), Ok(own)) = (stream.peer_addr(), stream.local_addr()) else { return };
    let barred = crate::peer::from_container(peer, own).await;
    if barred {
        eprintln!("{} Refused a connection that comes out of a container or virtual machine", iso_time(now_ms()));
    }
    let service = service_fn(move |request| {
        let api = api.clone();
        async move { Ok::<_, Infallible>(respond(api, port, barred, request).await) }
    });
    // One that connects and then says nothing does not stay for ever.
    let _ = hyper::server::conn::http1::Builder::new().timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(75)).serve_connection(TokioIo::new(stream), service).await;
}

async fn accept(api: Arc<Api>, port: u16, listener: Option<TcpListener>) {
    let Some(listener) = listener else { return std::future::pending().await };
    loop {
        match listener.accept().await {
            Ok((stream, _)) => drop(tokio::spawn(connection(api.clone(), port, stream))),
            Err(_) => crate::util::pause(100).await, // out of handles, for example: trying at once again would only keep the PC busy
        }
    }
}

pub async fn serve(home: &Path, port: u16) -> Result<()> {
    crate::util::private_folder(home)?;
    let api = Arc::new(Api::new(home, port)?);
    let listener = TcpListener::bind(("127.0.0.1", port)).await.map_err(|e| match e.kind() {
        std::io::ErrorKind::AddrInUse => Error::new(format!("Port {port} is already in use.")),
        _ => Error::from(e),
    })?;
    // Browsers try this one first for "localhost". Without it they lose time on every new connection,
    // and another program could take it and pose as this page.
    let second = TcpListener::bind(("::1", port)).await;
    if let Err(e) = &second {
        eprintln!("{} Not listening on [::1]:{port}: {e}", iso_time(now_ms()));
    }
    println!("Wharfkey is on http://localhost:{port}");
    api.started();
    tokio::select! {
        () = accept(api.clone(), port, Some(listener)) => {}
        () = accept(api.clone(), port, second.ok()) => {}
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
