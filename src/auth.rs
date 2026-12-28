//! Optional sign-in. The password is never stored, only a salted scrypt hash of it.
//!
//! A session has two halves. The browser sends the cookie to every port of localhost, so also to an app
//! in a container that you open there. The key is kept by the page itself, which no other port can
//! read. One without the other is worth nothing.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use crate::store::{LoginHash, Store};
use crate::util::{hex, now_ms, random, text, Error, Result};

const DAY: i64 = 24 * 60 * 60_000;

#[derive(Default)]
struct Tries {
    sessions: HashMap<String, Known>, // by token
    misses: u32,
    blocked_until: i64,
}

struct Known {
    used: i64,
    key: String,
}

/// Both halves of a new session. Empty: the session ended.
#[derive(Debug, Default, PartialEq)]
pub struct Session {
    pub token: String,
    pub key: String,
}

pub struct Auth {
    store: Arc<Store>,
    state: Mutex<Tries>,
    /// One password at a time. Otherwise many sent at once are all looked at before the first counts as
    /// wrong, and each takes 32 MB of memory.
    checking: tokio::sync::Mutex<()>,
    now: fn() -> i64,
}

async fn hash(password: &str, salt: &str) -> Result<String> {
    let password: String = password.nfkc().collect();
    let salt: Vec<u8> = (0..salt.len() / 2).filter_map(|i| u8::from_str_radix(salt.get(i * 2..i * 2 + 2)?, 16).ok()).collect();
    let work = move || {
        let params = scrypt::Params::new(15, 8, 1, 32).expect("the parameters are fixed");
        let mut out = [0u8; 32];
        scrypt::scrypt(password.as_bytes(), &salt, &params, &mut out).expect("the length is fixed");
        hex(&out)
    };
    tokio::task::spawn_blocking(work).await.map_err(|e| Error::new(e.to_string()))
}

/// Takes equally long whether the texts differ early or late.
fn same(a: &str, b: &str) -> bool {
    let (a, b) = (Sha256::digest(a), Sha256::digest(b));
    a.iter().zip(b.iter()).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

impl Auth {
    pub fn new(store: Arc<Store>) -> Auth {
        Auth { store, state: Mutex::default(), checking: Default::default(), now: now_ms }
    }

    fn login(&self) -> Option<LoginHash> {
        self.store.settings().login
    }
    pub fn required(&self) -> bool {
        self.login().is_some()
    }

    async fn matches(&self, user: &str, password: &str) -> Result<bool> {
        let _one_at_a_time = self.checking.lock().await;
        let Some(login) = self.login() else { return Ok(false) };
        let left = self.state.lock().unwrap().blocked_until - (self.now)();
        if left > 0 {
            return Err(Error::with(429, format!("Too many tries. Wait {} seconds.", (left + 999) / 1000)));
        }
        let ok = password.len() <= 4000 && same(&hash(password, &login.salt).await?, &login.hash) & same(&user.trim().to_lowercase(), &login.user.to_lowercase());
        let mut state = self.state.lock().unwrap();
        state.misses = if ok { 0 } else { state.misses + 1 };
        if state.misses >= 5 {
            state.misses = 0;
            state.blocked_until = (self.now)() + 30_000;
        }
        Ok(ok)
    }

    fn new_session(&self) -> Session {
        let secret = || base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random::<32>());
        let (token, key) = (secret(), secret());
        let mut state = self.state.lock().unwrap();
        if state.sessions.len() >= 100 {
            if let Some(oldest) = state.sessions.iter().min_by_key(|(_, known)| known.used).map(|(t, _)| t.clone()) {
                state.sessions.remove(&oldest);
            }
        }
        state.sessions.insert(token.clone(), Known { used: (self.now)(), key: key.clone() });
        Session { token, key }
    }

    /// Every use keeps a session alive for another day.
    pub fn allows(&self, token: &str, key: &str) -> bool {
        if !self.required() {
            return true;
        }
        let now = (self.now)();
        match self.state.lock().unwrap().sessions.get_mut(token) {
            Some(known) if now - known.used <= DAY && same(&known.key, key) => {
                known.used = now;
                true
            }
            _ => false,
        }
    }

    pub async fn sign_in(&self, body: &Value) -> Result<Session> {
        if !self.required() {
            return Err(Error::bad("Sign-in is off"));
        }
        if !self.matches(&text(body, "user"), &text(body, "password")).await? {
            return Err(Error::with(401, "Wrong ID or password"));
        }
        Ok(self.new_session())
    }

    pub fn sign_out(&self, token: &str) {
        self.state.lock().unwrap().sessions.remove(token);
    }

    /// Turns sign-in on, changes it, or turns it off (no user). Needs the current password once one is set.
    pub async fn change(&self, body: &Value) -> Result<Session> {
        if let Some(login) = self.login() {
            if !self.matches(&login.user, &text(body, "current")).await? {
                return Err(Error::with(403, "The current password is wrong"));
            }
        }
        let (user, password) = (text(body, "user").trim().to_string(), text(body, "password"));
        if user.is_empty() {
            self.store.change_settings(|s| s.login = None)?;
            self.state.lock().unwrap().sessions.clear();
            return Ok(Session::default());
        }
        if user.chars().count() > 100 {
            return Err(Error::bad("That ID is too long"));
        }
        if password.chars().count() < 8 {
            return Err(Error::bad("Use a password of at least 8 characters"));
        }
        let salt = hex(&random::<16>());
        let hash = hash(&password, &salt).await?;
        self.store.change_settings(|s| s.login = Some(LoginHash { user, salt, hash }))?;
        self.state.lock().unwrap().sessions.clear(); // signs out everyone else
        Ok(self.new_session())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::Temp;
    use serde_json::json;
    use std::sync::atomic::{AtomicI64, Ordering};

    static CLOCK: AtomicI64 = AtomicI64::new(1_000_000);

    #[tokio::test]
    async fn sign_in_right_wrong_too_often_changed_and_off() {
        let t = Temp::new();
        let mut auth = Auth::new(Arc::new(Store::open(&t.0).unwrap()));
        auth.now = || CLOCK.load(Ordering::Relaxed);
        assert!(auth.allows("", ""), "off by default");
        assert!(auth.change(&json!({ "user": "me", "password": "short" })).await.unwrap_err().message.contains("at least 8"));
        let Session { token, key } = auth.change(&json!({ "user": "me", "password": "correct horse" })).await.unwrap();
        assert!(!std::fs::read_to_string(t.0.join("settings.json")).unwrap().contains("correct horse"));
        assert!(!auth.allows("", "") && !auth.allows("guess", &key) && auth.allows(&token, &key));
        let other = auth.sign_in(&json!({ "user": "ME", "password": "correct horse" })).await.unwrap();
        assert!(auth.allows(&other.token, &other.key));
        assert!(!auth.allows(&token, "") && !auth.allows(&token, &other.key), "the cookie alone, as an app on another port gets it");
        for _ in 0..5 {
            assert_eq!(auth.sign_in(&json!({ "user": "me", "password": "wrong" })).await.unwrap_err().status, 401);
        }
        assert_eq!(auth.sign_in(&json!({ "user": "me", "password": "correct horse" })).await.unwrap_err().status, 429);
        CLOCK.fetch_add(31_000, Ordering::Relaxed);
        assert_eq!(auth.change(&json!({ "user": "", "current": "wrong" })).await.unwrap_err().status, 403);
        CLOCK.fetch_add(25 * 3_600_000, Ordering::Relaxed);
        assert!(!auth.allows(&token, &key), "unused for a day");
        assert_eq!(auth.change(&json!({ "user": "", "current": "correct horse" })).await.unwrap(), Session::default());
        assert!(auth.allows("", ""));
    }

    #[tokio::test]
    async fn passwords_sent_at_once_are_counted_like_any_other() {
        let t = Temp::new();
        let auth = Auth::new(Arc::new(Store::open(&t.0).unwrap()));
        auth.change(&json!({ "user": "me", "password": "correct horse" })).await.unwrap();
        let wrong = json!({ "user": "me", "password": "wrong" });
        let answers = futures_util::future::join_all((0..12).map(|_| auth.sign_in(&wrong))).await;
        let count = |status: u16| answers.iter().filter(|a| a.as_ref().err().is_some_and(|e| e.status == status)).count();
        assert_eq!((count(401), count(429)), (5, 7));
    }

    #[tokio::test]
    async fn a_password_set_in_version_1_still_works() {
        // made with Node: scryptSync('Pässword-1'.normalize('NFKC'), Buffer.from('000102030405060708090a0b0c0d0e0f','hex'), 32, { N: 32768 })
        assert_eq!(hash("Pässword-1", "000102030405060708090a0b0c0d0e0f").await.unwrap(), include_str!("../test/node-hash.txt").trim());
    }
}
