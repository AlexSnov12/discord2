//! Launch-time authentication of the local JSON-RPC bridge (`ipc.rs`), in both directions.
//!
//! The desktop shell (Electron) generates a random secret on every launch and hands it to the
//! engine on **stdin** (never in argv). Each WebSocket client must then run a mutual
//! challenge/response before it gets any event or may run any command:
//!
//! 1. The WebSocket handshake must offer the subprotocol [`SUBPROTOCOL`] (a page that does not
//!    know the protocol — an old web UI, an external browser — is refused right there and falls
//!    back to the shell's IPC path).
//! 2. client → `auth_hello { client_nonce }`; engine → `{ server_nonce, proof }` with
//!    `proof = HMAC-SHA256(secret, "discord2-ipc-v1|engine|<client_nonce>|<server_nonce>")`.
//!    The client checks it: a process that took the port without the secret cannot answer, so
//!    the shell never sends it room tokens or commands.
//! 3. client → `auth_finish { proof }` with
//!    `HMAC-SHA256(secret, "discord2-ipc-v1|shell|<server_nonce>|<client_nonce>")`.
//!
//! The secret itself never travels over the socket. Anything else before step 3 closes the
//! connection.
//!
//! Engine started by hand (development): pass the same secret to both sides with the
//! `DISCORD2_IPC_SECRET` environment variable (`npm start` in `desktop/` reads it too when the app
//! is not packaged). `DISCORD2_IPC_INSECURE=1` disables authentication entirely (only for
//! testing from an external browser with `?native=1`); the packaged shell refuses such an engine.

use std::io::BufRead;

use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use serde::Deserialize;
use serde_json::{json, Value};

/// WebSocket subprotocol every authenticated client must offer.
pub const SUBPROTOCOL: &str = "discord2-ipc.v1";
/// Env var: secret for an engine started by hand (development).
pub const SECRET_ENV: &str = "DISCORD2_IPC_SECRET";
/// Env var set by the shell: read the secret from the first line of stdin.
pub const SECRET_STDIN_ENV: &str = "DISCORD2_IPC_SECRET_STDIN";
/// Env var: `1` = no authentication (development only).
pub const INSECURE_ENV: &str = "DISCORD2_IPC_INSECURE";
/// JSON-RPC error code for every authentication failure.
pub const AUTH_ERROR_CODE: i32 = -32001;

const DOMAIN: &str = "discord2-ipc-v1";
const MIN_SECRET_LEN: usize = 32;
const NONCE_BYTES: usize = 32;

/// How the bridge authenticates its clients.
#[derive(Clone)]
pub enum IpcAuth {
    Secret(hmac::Key),
    /// Development only: every client is trusted.
    Insecure,
}

impl std::fmt::Debug for IpcAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never print the key.
        match self {
            Self::Secret(_) => f.write_str("IpcAuth::Secret(..)"),
            Self::Insecure => f.write_str("IpcAuth::Insecure"),
        }
    }
}

impl IpcAuth {
    pub fn from_secret(secret: &str) -> anyhow::Result<Self> {
        let secret = secret.trim();
        if secret.len() < MIN_SECRET_LEN {
            anyhow::bail!("IPC secret too short (need at least {MIN_SECRET_LEN} characters)");
        }
        Ok(Self::Secret(hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes())))
    }

    pub fn is_insecure(&self) -> bool {
        matches!(self, Self::Insecure)
    }

    /// Resolves the mode from the process environment (and stdin when the shell asks for it).
    /// Removes the secret from this process's environment so nothing it spawns inherits it.
    ///
    /// The second value is `true` when the secret came from the shell on stdin: the shell keeps
    /// that pipe open for as long as it lives, so EOF on stdin means the shell is gone and the
    /// engine must exit (see [`wait_for_parent_exit`]) instead of lingering on the port.
    pub fn from_process() -> anyhow::Result<(Self, bool)> {
        if std::env::var_os(SECRET_STDIN_ENV).is_some_and(|v| v == "1") {
            std::env::remove_var(SECRET_STDIN_ENV);
            let mut line = String::new();
            std::io::stdin()
                .lock()
                .read_line(&mut line)
                .map_err(|e| anyhow::anyhow!("Could not read the IPC secret from stdin: {e}"))?;
            return Ok((Self::from_secret(&line)?, true));
        }
        if let Ok(secret) = std::env::var(SECRET_ENV) {
            std::env::remove_var(SECRET_ENV);
            return Ok((Self::from_secret(&secret)?, false));
        }
        if std::env::var_os(INSECURE_ENV).is_some_and(|v| v == "1") {
            return Ok((Self::Insecure, false));
        }
        anyhow::bail!(
            "No IPC secret: the desktop app passes one on stdin. To start the engine by hand set \
             {SECRET_ENV} (and the same value when running the desktop app with `npm start`), or \
             {INSECURE_ENV}=1 to disable authentication for local testing"
        )
    }
}

/// Blocks until stdin reaches EOF (or fails): the desktop shell that holds the other end of the
/// pipe has exited. Run it on its own thread.
pub fn wait_for_parent_exit() {
    use std::io::Read;
    let mut stdin = std::io::stdin();
    let mut buf = [0u8; 256];
    loop {
        match stdin.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
    }
}

/// Picks the subprotocol to echo in the handshake, or refuses the client.
/// `offered` is the raw `Sec-WebSocket-Protocol` request header (comma separated), if any.
pub fn negotiate_subprotocol(offered: Option<&str>, auth: &IpcAuth) -> Result<Option<&'static str>, &'static str> {
    let has = offered
        .map(|h| h.split(',').any(|p| p.trim() == SUBPROTOCOL))
        .unwrap_or(false);
    match (has, auth.is_insecure()) {
        (true, _) => Ok(Some(SUBPROTOCOL)),
        (false, true) => Ok(None),
        (false, false) => Err("Authentication required: offer the discord2-ipc.v1 subprotocol"),
    }
}

fn sign(key: &hmac::Key, role: &str, a: &str, b: &str) -> String {
    hex(hmac::sign(key, format!("{DOMAIN}|{role}|{a}|{b}").as_bytes()).as_ref())
}

fn verify(key: &hmac::Key, role: &str, a: &str, b: &str, proof: &str) -> bool {
    let Some(raw) = unhex(proof) else { return false };
    hmac::verify(key, format!("{DOMAIN}|{role}|{a}|{b}").as_bytes(), &raw).is_ok()
}

/// Proof the engine sends back for `client_nonce` (exposed for tests / tools).
pub fn engine_proof(key: &hmac::Key, client_nonce: &str, server_nonce: &str) -> String {
    sign(key, "engine", client_nonce, server_nonce)
}

/// Proof the shell must send in `auth_finish`.
pub fn shell_proof(key: &hmac::Key, server_nonce: &str, client_nonce: &str) -> String {
    sign(key, "shell", server_nonce, client_nonce)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 || s.len() > 256 {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

fn is_valid_nonce(s: &str) -> bool {
    (32..=128).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn random_nonce() -> String {
    let mut buf = [0u8; NONCE_BYTES];
    SystemRandom::new()
        .fill(&mut buf)
        .expect("system random number generator unavailable");
    hex(&buf)
}

#[derive(Debug, Deserialize)]
struct AuthRequest {
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

/// What to do after one message of the handshake.
#[derive(Debug, PartialEq, Eq)]
pub enum AuthStep {
    /// Send `reply` and keep waiting.
    Continue(String),
    /// Send `reply`; the client is authenticated.
    Done(String),
    /// Send `reply` and close the connection.
    Reject(String),
}

/// Per-connection state of the challenge/response.
pub struct AuthSession {
    key: hmac::Key,
    nonces: Option<(String, String)>,
}

impl AuthSession {
    pub fn new(key: hmac::Key) -> Self {
        Self { key, nonces: None }
    }

    pub fn handle(&mut self, raw: &str) -> AuthStep {
        let req: AuthRequest = match serde_json::from_str(raw) {
            Ok(r) => r,
            Err(_) => return AuthStep::Reject(auth_error(Value::Null, "Authentication required")),
        };
        let id = req.id.unwrap_or(Value::Null);
        match (req.method.as_str(), &self.nonces) {
            ("auth_hello", None) => {
                let Some(client_nonce) = req.params.get("client_nonce").and_then(Value::as_str) else {
                    return AuthStep::Reject(auth_error(id, "Invalid auth_hello"));
                };
                if !is_valid_nonce(client_nonce) {
                    return AuthStep::Reject(auth_error(id, "Invalid auth_hello"));
                }
                let server_nonce = random_nonce();
                let proof = engine_proof(&self.key, client_nonce, &server_nonce);
                let reply = ok_reply(id, json!({ "server_nonce": server_nonce, "proof": proof }));
                self.nonces = Some((client_nonce.to_string(), server_nonce));
                AuthStep::Continue(reply)
            }
            ("auth_finish", Some((client_nonce, server_nonce))) => {
                let proof = req.params.get("proof").and_then(Value::as_str).unwrap_or("");
                if verify(&self.key, "shell", server_nonce, client_nonce, proof) {
                    AuthStep::Done(ok_reply(id, json!({ "ok": true })))
                } else {
                    AuthStep::Reject(auth_error(id, "Authentication failed"))
                }
            }
            _ => AuthStep::Reject(auth_error(id, "Authentication required")),
        }
    }
}

fn ok_reply(id: Value, result: Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string()
}

fn auth_error(id: Value, message: &str) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": AUTH_ERROR_CODE, "message": message } })
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "0123456789abcdef0123456789abcdef";

    fn key() -> hmac::Key {
        match IpcAuth::from_secret(SECRET).unwrap() {
            IpcAuth::Secret(k) => k,
            IpcAuth::Insecure => unreachable!(),
        }
    }

    #[test]
    fn rejects_short_secrets() {
        assert!(IpcAuth::from_secret("short").is_err());
        assert!(IpcAuth::from_secret(&format!("{SECRET}\n")).is_ok());
    }

    #[test]
    fn subprotocol_is_required_unless_insecure() {
        let auth = IpcAuth::from_secret(SECRET).unwrap();
        assert!(negotiate_subprotocol(None, &auth).is_err());
        assert!(negotiate_subprotocol(Some("chat, other"), &auth).is_err());
        assert_eq!(negotiate_subprotocol(Some("x, discord2-ipc.v1"), &auth), Ok(Some(SUBPROTOCOL)));
        assert_eq!(negotiate_subprotocol(None, &IpcAuth::Insecure), Ok(None));
    }

    #[test]
    fn hex_roundtrip_and_garbage() {
        assert_eq!(unhex(&hex(&[0, 1, 254, 255])), Some(vec![0, 1, 254, 255]));
        assert_eq!(unhex("zz"), None);
        assert_eq!(unhex("abc"), None);
    }

    fn hello(session: &mut AuthSession, cn: &str) -> (String, String) {
        let step = session.handle(&json!({ "id": 1, "method": "auth_hello", "params": { "client_nonce": cn } }).to_string());
        let AuthStep::Continue(reply) = step else { panic!("expected Continue, got {step:?}") };
        let v: Value = serde_json::from_str(&reply).unwrap();
        (
            v["result"]["server_nonce"].as_str().unwrap().to_string(),
            v["result"]["proof"].as_str().unwrap().to_string(),
        )
    }

    #[test]
    fn full_mutual_handshake() {
        let cn = "ab".repeat(32);
        let mut s = AuthSession::new(key());
        let (sn, proof) = hello(&mut s, &cn);
        assert!(verify(&key(), "engine", &cn, &sn, &proof), "engine proof must verify");
        let finish = json!({ "id": 2, "method": "auth_finish", "params": { "proof": shell_proof(&key(), &sn, &cn) } });
        assert!(matches!(s.handle(&finish.to_string()), AuthStep::Done(_)));
    }

    #[test]
    fn wrong_secret_or_order_is_rejected() {
        let cn = "cd".repeat(32);
        // A command before authenticating.
        let mut s = AuthSession::new(key());
        assert!(matches!(s.handle(r#"{"id":1,"method":"get_status"}"#), AuthStep::Reject(_)));
        // auth_finish without hello.
        let mut s = AuthSession::new(key());
        assert!(matches!(s.handle(r#"{"id":1,"method":"auth_finish","params":{"proof":"00"}}"#), AuthStep::Reject(_)));
        // A client with another secret.
        let other = hmac::Key::new(hmac::HMAC_SHA256, b"another-secret-another-secret-xx");
        let mut s = AuthSession::new(key());
        let (sn, _) = hello(&mut s, &cn);
        let finish = json!({ "id": 2, "method": "auth_finish", "params": { "proof": shell_proof(&other, &sn, &cn) } });
        assert!(matches!(s.handle(&finish.to_string()), AuthStep::Reject(_)));
        // Replaying the engine's own proof as the shell proof.
        let mut s = AuthSession::new(key());
        let (_, engine) = hello(&mut s, &cn);
        let finish = json!({ "id": 2, "method": "auth_finish", "params": { "proof": engine } });
        assert!(matches!(s.handle(&finish.to_string()), AuthStep::Reject(_)));
        // Bad nonce.
        let mut s = AuthSession::new(key());
        assert!(matches!(
            s.handle(r#"{"id":1,"method":"auth_hello","params":{"client_nonce":"xyz"}}"#),
            AuthStep::Reject(_)
        ));
    }
}
