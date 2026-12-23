//! The least a Rust app needs to talk to the HyperSynapse service: one JSON object per line over stdin and stdout.
//!
//! It does not restart a service that has ended. An app that relies on the vault should, as the TypeScript and Python
//! clients do.
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const PROTOCOL: &str = "1.5.0";
type Answer = Result<Value, Value>;
/// The calls that wait for an answer, or None once the service has ended.
type Waiting = Arc<Mutex<Option<HashMap<u64, Sender<Answer>>>>>;

pub struct Vault {
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    waiting: Waiting,
    next: AtomicU64,
}

fn problem(message: impl Into<String>) -> Value {
    json!({ "code": -32603, "message": message.into() })
}

impl Vault {
    pub fn open(service: &Path, vault: &Path, app_id: &str) -> Result<Self, Value> {
        let mut command = Command::new(service);
        command.arg("--vault").arg(vault).args(["--app", app_id]);
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000); // no console window
        let mut child = command.spawn().map_err(|e| problem(format!("the service could not be started: {e}")))?;
        let stdin = child.stdin.take().expect("piped");
        let stdout = child.stdout.take().expect("piped");

        let waiting: Waiting = Arc::new(Mutex::new(Some(HashMap::new())));
        let answers = waiting.clone();
        std::thread::spawn(move || {
            let mut why = problem("the vault service exited");
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Ok(mut message) = serde_json::from_str::<Value>(&line) else { continue };
                if message.get("fatal").is_some() {
                    why = message["fatal"].take(); // it could not open the vault, and says why before it ends
                    continue;
                }
                let sender = message["id"].as_u64().and_then(|id| answers.lock().unwrap().as_mut()?.remove(&id));
                if let Some(sender) = sender {
                    let failed = message.get("error").is_some();
                    let _ = sender.send(if failed { Err(message["error"].take()) } else { Ok(message["result"].take()) });
                }
            }
            for (_, sender) in answers.lock().unwrap().take().unwrap_or_default() {
                let _ = sender.send(Err(why.clone()));
            }
        });

        let vault = Self { child: Mutex::new(child), stdin: Mutex::new(stdin), waiting, next: AtomicU64::new(1) };
        vault.call("hello", json!({ "clientProtocol": PROTOCOL }))?;
        Ok(vault)
    }

    pub fn call(&self, method: &str, params: Value) -> Answer {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sender, answer) = channel();
        self.waiting.lock().unwrap().as_mut().ok_or_else(|| problem("the vault service exited"))?.insert(id, sender);
        let line = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string() + "\n";
        self.stdin.lock().unwrap().write_all(line.as_bytes()).map_err(|_| problem("the vault service exited"))?;
        answer.recv_timeout(Duration::from_secs(30)).unwrap_or_else(|_| Err(problem(format!("{method} timed out"))))
    }

    /// Ask the service to end, and end it by force after two seconds.
    pub fn close(&self) {
        let _ = self.stdin.lock().unwrap().write_all(b"{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"shutdown\",\"params\":{}}\n");
        let mut child = self.child.lock().unwrap();
        for _ in 0..40 {
            if !matches!(child.try_wait(), Ok(None)) {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
    }
}
