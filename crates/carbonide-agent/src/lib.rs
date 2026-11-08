//! Claude Code is the only agent. Its hooks report who is reading or writing
//! which file. The canvas listens on localhost.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::Duration;

use notify::{Config, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PresenceEvent {
    pub agent_id: String,
    pub agent_type: String,
    pub phase: String,
    pub file: Option<String>,
}

pub struct PresenceServer {
    port: u16,
    rx: Receiver<PresenceEvent>,
    shutdown: Sender<()>,
}

impl PresenceServer {
    pub fn bind() -> std::io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let (tx, rx) = mpsc::channel();
        let (shutdown_tx, shutdown_rx) = mpsc::channel();
        thread::spawn(move || accept_loop(listener, tx, shutdown_rx));
        Ok(Self {
            port,
            rx,
            shutdown: shutdown_tx,
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn try_recv(&self) -> Option<PresenceEvent> {
        self.rx.try_recv().ok()
    }
}

impl Drop for PresenceServer {
    fn drop(&mut self) {
        let _ = self.shutdown.send(());
    }
}

pub fn write_port_file(project: &Path, port: u16) -> std::io::Result<()> {
    let dir = project.join(".carbonide");
    fs::create_dir_all(&dir)?;
    fs::write(dir.join("presence.port"), format!("{port}\n"))
}

pub fn install_hooks(project: &Path, exe: &Path) -> Result<(), String> {
    let command = shell_command(exe);
    let dir = project.join(".claude");
    fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    let path = dir.join("settings.json");
    let mut root = if path.exists() {
        let text = fs::read_to_string(&path).map_err(|err| err.to_string())?;
        serde_json::from_str::<Value>(&text).map_err(|err| {
            format!(
                "{} is not JSON, so Carbonide left it alone ({err})",
                path.display()
            )
        })?
    } else {
        Value::Object(serde_json::Map::new())
    };
    let hooks = root
        .as_object_mut()
        .ok_or("settings.json is not an object")?
        .entry("hooks")
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    add_hook(hooks, "SubagentStart", None, &command)?;
    add_hook(hooks, "SubagentStop", None, &command)?;
    add_hook(hooks, "PreToolUse", Some("Read"), &command)?;
    add_hook(hooks, "PostToolUse", Some("Edit|Write"), &command)?;
    let pretty = serde_json::to_vec_pretty(&root).map_err(|err| err.to_string())?;
    fs::write(path, pretty).map_err(|err| err.to_string())
}

pub fn run_hook() -> i32 {
    let mut stdin = String::new();
    if std::io::stdin().read_to_string(&mut stdin).is_err() {
        return 0;
    }
    let Ok(cwd) = std::env::current_dir() else {
        return 0;
    };
    let Some(project) = find_project(&cwd) else {
        return 0;
    };
    let Ok(port_text) = fs::read_to_string(project.join(".carbonide/presence.port")) else {
        return 0;
    };
    let Ok(port) = port_text.trim().parse::<u16>() else {
        return 0;
    };
    let Some(event) = parse_hook_payload(&stdin, &project) else {
        return 0;
    };
    if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) {
        if let Ok(line) = serde_json::to_string(&event) {
            let _ = stream.write_all(line.as_bytes());
            let _ = stream.write_all(b"\n");
        }
    }
    0
}

pub fn parse_hook_payload(text: &str, project: &Path) -> Option<PresenceEvent> {
    let value: Value = serde_json::from_str(text).ok()?;
    let event = value.get("hook_event_name")?.as_str()?;
    let phase = match event {
        "SubagentStart" => "active",
        "SubagentStop" => "stop",
        "PreToolUse" => {
            let tool = value.get("tool_name").and_then(|v| v.as_str()).unwrap_or("");
            if tool != "Read" {
                return None;
            }
            "reading"
        }
        "PostToolUse" => {
            let tool = value.get("tool_name").and_then(|v| v.as_str()).unwrap_or("");
            if tool != "Edit" && tool != "Write" {
                return None;
            }
            "writing"
        }
        _ => return None,
    };
    let session = value
        .get("session_id")
        .and_then(|v| v.as_str())
        .unwrap_or("main");
    let agent_id = value
        .get("agent_id")
        .and_then(|v| v.as_str())
        .filter(|id| !id.is_empty())
        .unwrap_or(session)
        .to_string();
    let agent_type = value
        .get("agent_type")
        .and_then(|v| v.as_str())
        .filter(|kind| !kind.is_empty())
        .unwrap_or(if agent_id == session { "main" } else { "agent" })
        .to_string();
    let file = value
        .pointer("/tool_input/file_path")
        .and_then(|v| v.as_str())
        .map(|path| relative_file(project, path));
    Some(PresenceEvent {
        agent_id,
        agent_type,
        phase: phase.to_string(),
        file,
    })
}

pub struct ProjectWatch {
    _watcher: RecommendedWatcher,
    rx: Receiver<()>,
}

impl ProjectWatch {
    pub fn try_recv(&self) -> bool {
        self.rx.try_recv().is_ok()
    }
}

pub fn watch_project(root: &Path) -> notify::Result<ProjectWatch> {
    let (raw_tx, raw_rx) = mpsc::channel::<()>();
    let (tx, rx) = mpsc::channel::<()>();
    thread::spawn(move || {
        while raw_rx.recv().is_ok() {
            thread::sleep(Duration::from_millis(180));
            while raw_rx.try_recv().is_ok() {}
            let _ = tx.send(());
        }
    });
    let mut watcher = RecommendedWatcher::new(
        move |result: Result<notify::Event, notify::Error>| {
            if let Ok(event) = result {
                if event.paths.iter().any(|path| !ignored(path)) {
                    let _ = raw_tx.send(());
                }
            }
        },
        Config::default(),
    )?;
    watcher.watch(root, RecursiveMode::Recursive)?;
    Ok(ProjectWatch {
        _watcher: watcher,
        rx,
    })
}

fn accept_loop(listener: TcpListener, tx: Sender<PresenceEvent>, shutdown: Receiver<()>) {
    loop {
        if shutdown.try_recv().is_ok() {
            break;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut reader = BufReader::new(stream);
                let mut line = String::new();
                if reader.read_line(&mut line).is_ok() {
                    if let Ok(event) = serde_json::from_str::<PresenceEvent>(&line) {
                        let _ = tx.send(event);
                    }
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(40));
            }
            Err(_) => break,
        }
    }
}

fn add_hook(hooks: &mut Value, event: &str, matcher: Option<&str>, command: &str) -> Result<(), String> {
    if !hooks.is_object() {
        return Err("hooks is not an object".into());
    }
    let groups = hooks
        .as_object_mut()
        .unwrap()
        .entry(event)
        .or_insert_with(|| Value::Array(Vec::new()));
    let groups = groups
        .as_array_mut()
        .ok_or_else(|| format!("{event} hooks are not an array"))?;
    if groups.iter().any(|group| hook_has_command(group, command)) {
        return Ok(());
    }
    let mut group = serde_json::json!({
        "hooks": [{ "type": "command", "command": command }]
    });
    if let Some(matcher) = matcher {
        group["matcher"] = Value::String(matcher.to_string());
    }
    groups.push(group);
    Ok(())
}

fn hook_has_command(group: &Value, command: &str) -> bool {
    group
        .get("hooks")
        .and_then(|hooks| hooks.as_array())
        .is_some_and(|hooks| {
            hooks
                .iter()
                .any(|hook| hook.get("command").and_then(|c| c.as_str()) == Some(command))
        })
}

fn shell_command(exe: &Path) -> String {
    let text = exe.display().to_string();
    if text.contains(' ') || text.contains('\'') {
        format!("'{}' hook", text.replace('\'', "'\\''"))
    } else {
        format!("{text} hook")
    }
}

fn find_project(start: &Path) -> Option<PathBuf> {
    let mut current = start.to_path_buf();
    for _ in 0..12 {
        if current.join(".carbonide/presence.port").is_file() {
            return Some(current);
        }
        if !current.pop() {
            break;
        }
    }
    None
}

fn relative_file(project: &Path, file: &str) -> String {
    let path = Path::new(file);
    path.strip_prefix(project)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn ignored(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component.as_os_str().to_str(),
            Some(
                "node_modules"
                    | ".git"
                    | ".next"
                    | ".carbonide"
                    | ".claude"
                    | "dist"
                    | "coverage"
                    | "out"
            )
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attributes_a_subagent_edit() {
        let project = Path::new("/work/app");
        let payload = r#"{
            "hook_event_name": "PostToolUse",
            "tool_name": "Edit",
            "tool_input": {"file_path": "/work/app/app/page.tsx"},
            "agent_id": "abc",
            "agent_type": "Explore",
            "session_id": "sess"
        }"#;
        let event = parse_hook_payload(payload, project).unwrap();
        assert_eq!(event.agent_id, "abc");
        assert_eq!(event.agent_type, "Explore");
        assert_eq!(event.phase, "writing");
        assert_eq!(event.file.as_deref(), Some("app/page.tsx"));
    }

    #[test]
    fn main_session_read_uses_the_session_id() {
        let payload = r#"{
            "hook_event_name": "PreToolUse",
            "tool_name": "Read",
            "tool_input": {"file_path": "app/page.tsx"},
            "session_id": "sess"
        }"#;
        let event = parse_hook_payload(payload, Path::new("/unused")).unwrap();
        assert_eq!(event.agent_id, "sess");
        assert_eq!(event.agent_type, "main");
        assert_eq!(event.phase, "reading");
    }

    #[test]
    fn hook_install_is_idempotent() {
        let temp = tempfile::tempdir().unwrap();
        let exe = Path::new("/usr/local/bin/carbonide");
        install_hooks(temp.path(), exe).unwrap();
        install_hooks(temp.path(), exe).unwrap();
        let text = fs::read_to_string(temp.path().join(".claude/settings.json")).unwrap();
        assert_eq!(text.matches("/usr/local/bin/carbonide hook").count(), 4);
        let json: Value = serde_json::from_str(&text).unwrap();
        assert!(json["hooks"]["PostToolUse"][0]["matcher"] == "Edit|Write");
    }

    #[test]
    fn presence_socket_delivers_one_line() {
        let server = PresenceServer::bind().unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", server.port())).unwrap();
        let event = PresenceEvent {
            agent_id: "abc".into(),
            agent_type: "Explore".into(),
            phase: "writing".into(),
            file: Some("app/page.tsx".into()),
        };
        let line = serde_json::to_string(&event).unwrap();
        stream.write_all(line.as_bytes()).unwrap();
        stream.write_all(b"\n").unwrap();
        drop(stream);
        let mut got = None;
        for _ in 0..50 {
            if let Some(event) = server.try_recv() {
                got = Some(event);
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(got.unwrap().agent_id, "abc");
    }
}
