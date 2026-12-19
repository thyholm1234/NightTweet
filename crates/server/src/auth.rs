//! Tokens, sessions and the login rate limit.
//!
//! A user's token is `<id>.<32 random bytes in base32>`; only an Argon2id hash is stored. Logging in swaps a token
//! for a session cookie (the cookie value is random, only its SHA-256 is stored).

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const COOKIE: &str = "nattraek_session";
pub const SESSION_DAYS: i64 = 30;
pub const LOGIN_ATTEMPTS: usize = 5;
pub const LOGIN_WINDOW: Duration = Duration::from_secs(60);

const B32: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

pub fn base32(bytes: &[u8]) -> String {
    let mut out = String::new();
    let (mut buf, mut bits) = (0u32, 0u32);
    for &b in bytes {
        buf = (buf << 8) | b as u32;
        bits += 8;
        while bits >= 5 {
            out.push(B32[((buf >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
    }
    if bits > 0 {
        out.push(B32[((buf << (5 - bits)) & 31) as usize] as char);
    }
    out
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    rand::rng().fill_bytes(&mut b);
    b
}

/// New token for user `id`: returns (token to show once, Argon2id hash to store).
pub fn new_token(id: i64) -> (String, String) {
    let secret = base32(&random_bytes::<32>());
    (format!("{id}.{secret}"), hash_secret(&secret))
}

/// Argon2id hash in PHC format; an empty string (which never verifies) if hashing fails.
pub fn hash_secret(secret: &str) -> String {
    let Ok(salt) = SaltString::encode_b64(&random_bytes::<16>()) else {
        return String::new();
    };
    Argon2::default()
        .hash_password(secret.as_bytes(), &salt)
        .map(|h| h.to_string())
        .unwrap_or_default()
}

pub fn verify_secret(secret: &str, hash: &str) -> bool {
    PasswordHash::new(hash)
        .map(|h| Argon2::default().verify_password(secret.as_bytes(), &h).is_ok())
        .unwrap_or(false)
}

/// Splits `<id>.<secret>`.
pub fn split_token(t: &str) -> Option<(i64, &str)> {
    let (id, secret) = t.trim().split_once('.')?;
    if secret.is_empty() || secret.len() > 128 {
        return None;
    }
    Some((id.parse().ok()?, secret))
}

pub fn session_hash(cookie_value: &str) -> String {
    hex::encode(Sha256::digest(cookie_value.as_bytes()))
}

pub fn new_session_value() -> String {
    hex::encode(random_bytes::<32>())
}

pub fn cookie_from(header: Option<&str>) -> Option<String> {
    header?.split(';').find_map(|p| {
        let (k, v) = p.trim().split_once('=')?;
        (k == COOKIE && !v.is_empty() && v.len() <= 128).then(|| v.to_string())
    })
}

/// At most [`LOGIN_ATTEMPTS`] login attempts per IP per [`LOGIN_WINDOW`].
#[derive(Default)]
pub struct RateLimit(Mutex<HashMap<IpAddr, VecDeque<Instant>>>);

impl RateLimit {
    /// Records an attempt; false when the IP is over the limit.
    pub fn attempt(&self, ip: IpAddr) -> bool {
        let mut m = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if m.len() > 10_000 {
            m.retain(|_, q| q.back().is_some_and(|t| now.duration_since(*t) < LOGIN_WINDOW));
        }
        let q = m.entry(ip).or_default();
        while q.front().is_some_and(|t| now.duration_since(*t) >= LOGIN_WINDOW) {
            q.pop_front();
        }
        if q.len() >= LOGIN_ATTEMPTS {
            return false;
        }
        q.push_back(now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens() {
        let (t, h) = new_token(7);
        let (id, secret) = split_token(&t).expect("split");
        assert_eq!(id, 7);
        assert!(verify_secret(secret, &h));
        assert!(!verify_secret("nope", &h));
        assert!(split_token("x.y").is_none() && split_token("5.").is_none() && split_token("5").is_none());
        assert_eq!(secret.len(), 52);
    }

    #[test]
    fn base32_known() {
        assert_eq!(base32(b"foobar"), "mzxw6ytboi");
    }

    #[test]
    fn rate() {
        let r = RateLimit::default();
        let ip: IpAddr = "10.0.0.1".parse().expect("ip");
        for _ in 0..LOGIN_ATTEMPTS {
            assert!(r.attempt(ip));
        }
        assert!(!r.attempt(ip));
        assert!(r.attempt("10.0.0.2".parse().expect("ip")));
    }

    #[test]
    fn cookies() {
        assert_eq!(
            cookie_from(Some("a=b; nattraek_session=abc123; c=d")).as_deref(),
            Some("abc123")
        );
        assert_eq!(cookie_from(Some("a=b")), None);
    }
}
