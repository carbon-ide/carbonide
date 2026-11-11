//! Interactive login shells attached to a PTY.

use std::io::{Read, Write};
use std::num::NonZeroU16;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread;

use portable_pty::{CommandBuilder, MasterPty, NativePtySystem, PtySize, PtySystem};
use vt100::Parser;

/// A live interactive shell sitting on a PTY.
pub struct ShellSession {
    parser: Arc<Mutex<Parser>>,
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    child: Mutex<Box<dyn portable_pty::Child + Send + Sync>>,
    rows: u16,
    cols: u16,
}

impl ShellSession {
    /// Spawn an interactive `$SHELL` (with a platform fallback) in `cwd`.
    pub fn spawn(cwd: &Path) -> std::io::Result<Self> {
        let shell = default_shell();
        // Prefer a plain interactive shell; `-l` can hang on slow/network profile scripts.
        match Self::spawn_program(cwd, &shell, &["-i"]) {
            Ok(session) => Ok(session),
            Err(_) => Self::spawn_program(cwd, &shell, &[]),
        }
    }

    /// Spawn `program` with `args` in `cwd` on a fresh PTY.
    pub fn spawn_program(cwd: &Path, program: &str, args: &[&str]) -> std::io::Result<Self> {
        let rows = 24;
        let cols = 80;
        let system = NativePtySystem::default();
        let pair = system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(to_io)?;

        let mut command = CommandBuilder::new(program);
        command.args(args);
        command.cwd(cwd);
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        // Keep UTF-8 prompts (oh-my-zsh / Powerlevel10k) from falling back to ASCII.
        if std::env::var_os("LANG").is_none() {
            command.env("LANG", "en_US.UTF-8");
        }
        if std::env::var_os("LC_ALL").is_none() && std::env::var_os("LC_CTYPE").is_none() {
            command.env("LC_CTYPE", "en_US.UTF-8");
        }
        let child = pair.slave.spawn_command(command).map_err(to_io)?;
        // Drop the slave so the master sees EOF when the child exits.
        drop(pair.slave);

        let reader = pair.master.try_clone_reader().map_err(to_io)?;
        let writer = pair.master.take_writer().map_err(to_io)?;
        let parser = Arc::new(Mutex::new(Parser::new(nz(rows), nz(cols), 0)));
        spawn_reader(reader, parser.clone());

        Ok(Self {
            parser,
            writer: Mutex::new(writer),
            master: Mutex::new(pair.master),
            child: Mutex::new(child),
            rows,
            cols,
        })
    }

    pub fn size(&self) -> (u16, u16) {
        (self.rows, self.cols)
    }

    pub fn with_screen<R>(&self, f: impl FnOnce(&vt100::Screen) -> R) -> R {
        let parser = self.parser.lock().expect("shell parser");
        f(parser.screen())
    }

    /// Plain-text snapshot of the visible screen (including trailing blank rows).
    pub fn contents(&self) -> String {
        self.with_screen(vt100::Screen::contents)
    }

    pub fn send_input(&self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        if let Ok(mut writer) = self.writer.lock() {
            let _ = writer.write_all(bytes);
            let _ = writer.flush();
        }
    }

    pub fn resize(&mut self, rows: u16, cols: u16) {
        let rows = rows.max(1);
        let cols = cols.max(1);
        if rows == self.rows && cols == self.cols {
            return;
        }
        if let Ok(master) = self.master.lock() {
            let _ = master.resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            });
        }
        if let Ok(mut parser) = self.parser.lock() {
            parser.screen_mut().set_size(nz(rows), nz(cols));
        }
        self.rows = rows;
        self.cols = cols;
    }

    pub fn alive(&self) -> bool {
        match self.child.lock() {
            Ok(mut child) => match child.try_wait() {
                Ok(None) => true,
                _ => false,
            },
            Err(_) => false,
        }
    }
}

impl Drop for ShellSession {
    fn drop(&mut self) {
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn default_shell() -> String {
    if let Ok(shell) = std::env::var("SHELL") {
        if !shell.is_empty() {
            return shell;
        }
    }
    if cfg!(target_os = "macos") {
        "/bin/zsh".into()
    } else {
        "/bin/sh".into()
    }
}

fn spawn_reader(mut reader: Box<dyn Read + Send>, parser: Arc<Mutex<Parser>>) {
    thread::spawn(move || {
        let mut buffer = [0u8; 8 * 1024];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    if let Ok(mut parser) = parser.lock() {
                        parser.process(&buffer[..count]);
                    }
                }
            }
        }
    });
}

fn nz(value: u16) -> NonZeroU16 {
    NonZeroU16::new(value.max(1)).expect("non-zero terminal size")
}

fn to_io(err: impl std::fmt::Display) -> std::io::Error {
    std::io::Error::other(err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn spawn_program_runs_echo() {
        let temp = tempfile::tempdir().unwrap();
        let session = ShellSession::spawn_program(temp.path(), "echo", &["carbonide-shell"])
            .expect("spawn echo");
        for _ in 0..50 {
            if session.contents().contains("carbonide-shell") {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
        panic!("echo output never appeared: {:?}", session.contents());
    }
}
