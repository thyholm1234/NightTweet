//! Security headers and the same-origin checks.

use axum::extract::Request;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue};
use axum::middleware::Next;
use axum::response::Response;

/// Is `host` a plausible `host[:port]` (letters, digits, `.`, `-`, `:`, `[` `]`)? It goes into the CSP header.
pub fn clean_host(host: &str) -> bool {
    !host.is_empty() && host.len() <= 255 && host.bytes().all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b))
}

pub fn csp(host: Option<&str>) -> String {
    let ws = match host.filter(|h| clean_host(h)) {
        Some(h) => format!(" ws://{h} wss://{h}"),
        None => String::new(),
    };
    format!(
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; \
         style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; \
         connect-src 'self'{ws}; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; \
         form-action 'self'"
    )
}

pub async fn headers(req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .map(str::to_string);
    let path = req.uri().path().to_string();
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    let set = |h: &mut HeaderMap, k: HeaderName, v: &str| {
        if let Ok(v) = HeaderValue::from_str(v) {
            h.insert(k, v);
        }
    };
    set(h, HeaderName::from_static("cross-origin-opener-policy"), "same-origin");
    set(
        h,
        HeaderName::from_static("cross-origin-embedder-policy"),
        "require-corp",
    );
    set(
        h,
        HeaderName::from_static("cross-origin-resource-policy"),
        "same-origin",
    );
    set(h, header::CONTENT_SECURITY_POLICY, &csp(host.as_deref()));
    set(h, header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    set(h, header::REFERRER_POLICY, "no-referrer");
    set(
        h,
        HeaderName::from_static("permissions-policy"),
        "camera=(), geolocation=(self), microphone=(self)",
    );
    if !h.contains_key(header::CACHE_CONTROL) {
        let cc = if path.starts_with("/api/") || path == "/healthz" {
            "no-store"
        } else if path.starts_with("/assets/models/") || path.starts_with("/assets/vendor/") {
            "public, max-age=86400"
        } else {
            // pages and scripts: always revalidate (Last-Modified / ETag from the static handler)
            "no-cache"
        };
        set(h, header::CACHE_CONTROL, cc);
    }
    res
}

/// Origin of a mutating or WebSocket request must be this server (CSRF / cross-site WebSocket hijacking).
pub fn same_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return true; // not a browser cross-site request; cookies are SameSite=Strict anyway
    };
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    let o = origin.split_once("://").map(|(_, rest)| rest).unwrap_or(origin);
    !host.is_empty() && o == host
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, HeaderValue::from_static("nas.local:8765"));
        assert!(same_origin(&h));
        h.insert(header::ORIGIN, HeaderValue::from_static("http://nas.local:8765"));
        assert!(same_origin(&h));
        h.insert(header::ORIGIN, HeaderValue::from_static("http://evil.example"));
        assert!(!same_origin(&h));
        h.insert(header::ORIGIN, HeaderValue::from_static("null"));
        assert!(!same_origin(&h));
    }

    #[test]
    fn host_in_csp() {
        assert!(csp(Some("a.b:1")).contains("ws://a.b:1"));
        assert!(!csp(Some("a;b")).contains("a;b"));
    }
}
