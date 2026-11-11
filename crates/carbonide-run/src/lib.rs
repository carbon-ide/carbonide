//! Start and stop `next dev`, and clone an existing repo onto disk.

mod shell;

pub use shell::ShellSession;

use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PackageManager {
    Npm,
    Pnpm,
    Yarn,
    Bun,
}

impl PackageManager {
    pub fn program(self) -> &'static str {
        match self {
            Self::Npm => "npm",
            Self::Pnpm => "pnpm",
            Self::Yarn => "yarn",
            Self::Bun => "bun",
        }
    }
}

pub fn package_manager(root: &Path) -> PackageManager {
    if root.join("pnpm-lock.yaml").exists() {
        PackageManager::Pnpm
    } else if root.join("yarn.lock").exists() {
        PackageManager::Yarn
    } else if root.join("bun.lock").exists() || root.join("bun.lockb").exists() {
        PackageManager::Bun
    } else {
        PackageManager::Npm
    }
}

pub fn find_local_url(text: &str) -> Option<String> {
    let mut rest = text;
    while let Some(start) = rest.find("http://").or_else(|| rest.find("https://")) {
        let slice = &rest[start..];
        let end = slice
            .find(|ch: char| ch.is_whitespace())
            .unwrap_or(slice.len());
        let url = slice[..end].trim_end_matches(|ch: char| matches!(ch, ')' | ',' | '"' | '\'' | ']'));
        if url.contains("localhost") || url.contains("127.0.0.1") || url.contains("0.0.0.0") {
            return Some(url.to_string());
        }
        rest = &slice[end..];
    }
    None
}

pub fn validate_git_url(url: &str) -> Result<(), String> {
    let url = url.trim();
    if url.is_empty() {
        return Err("enter a git URL".into());
    }
    if url.starts_with('-') || url.contains('\n') || url.contains('\0') {
        return Err("that git URL is not usable".into());
    }
    Ok(())
}

pub fn clone_repo(url: &str, dest: &Path) -> Result<(), String> {
    validate_git_url(url)?;
    if dest.exists() {
        let empty = std::fs::read_dir(dest)
            .map_err(|err| err.to_string())?
            .next()
            .is_none();
        if !empty {
            return Err(format!("{} is not empty", dest.display()));
        }
    }
    let status = Command::new("git")
        .arg("clone")
        .arg("--")
        .arg(url.trim())
        .arg(dest)
        .status()
        .map_err(|err| format!("git clone failed to start: {err}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("git clone exited with {status}"))
    }
}

pub struct DevProcess {
    child: Option<Child>,
    output: Arc<Mutex<String>>,
    url: Arc<Mutex<Option<String>>>,
}

impl DevProcess {
    pub fn start(root: &Path) -> std::io::Result<Self> {
        let manager = package_manager(root);
        spawn_command(root, manager.program(), &["run", "dev"])
    }

    pub fn id(&self) -> Option<u32> {
        self.child.as_ref().map(Child::id)
    }

    pub fn output(&self) -> String {
        self.output.lock().unwrap().clone()
    }

    pub fn url(&self) -> Option<String> {
        self.url.lock().unwrap().clone()
    }

    pub fn stop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        signal_tree(child.id());
        thread::spawn(move || {
            for _ in 0..20 {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return;
                }
                thread::sleep(Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
        });
    }
}

impl Drop for DevProcess {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn spawn_command(root: &Path, program: &str, args: &[&str]) -> std::io::Result<DevProcess> {
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn()?;
    let output = Arc::new(Mutex::new(String::new()));
    let url = Arc::new(Mutex::new(None));
    if let Some(stdout) = child.stdout.take() {
        spawn_reader(stdout, output.clone(), url.clone());
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_reader(stderr, output.clone(), url.clone());
    }
    Ok(DevProcess {
        child: Some(child),
        output,
        url,
    })
}

fn spawn_reader<R>(reader: R, output: Arc<Mutex<String>>, url: Arc<Mutex<Option<String>>>)
where
    R: Read + Send + 'static,
{
    thread::spawn(move || {
        let mut lines = BufReader::new(reader);
        let mut buf = String::new();
        loop {
            buf.clear();
            match lines.read_line(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => absorb(&buf, &output, &url),
            }
        }
    });
}

fn absorb(chunk: &str, output: &Mutex<String>, url: &Mutex<Option<String>>) {
    let mut log = output.lock().unwrap();
    log.push_str(chunk);
    if log.len() > 200_000 {
        let drain = log.len() - 160_000;
        log.drain(..drain);
    }
    let found = if url.lock().unwrap().is_none() {
        find_local_url(&log)
    } else {
        None
    };
    drop(log);
    if let Some(found) = found {
        let mut slot = url.lock().unwrap();
        if slot.is_none() {
            *slot = Some(found);
        }
    }
}

fn signal_tree(pid: u32) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(pid as i32), libc::SIGTERM);
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn lockfile_picks_the_package_manager() {
        let temp = tempfile::tempdir().unwrap();
        assert_eq!(package_manager(temp.path()), PackageManager::Npm);
        fs::write(temp.path().join("pnpm-lock.yaml"), "").unwrap();
        assert_eq!(package_manager(temp.path()), PackageManager::Pnpm);
    }

    #[test]
    fn reads_the_local_url_next_prints() {
        let log = "▲ Next.js 15\n- Local: http://localhost:3000\n- Network: http://192.168.1.5:3000\n";
        assert_eq!(find_local_url(log).as_deref(), Some("http://localhost:3000"));
    }

    #[test]
    fn rejects_flag_like_git_urls() {
        assert!(validate_git_url("--upload-pack=touch").is_err());
        assert!(validate_git_url("https://github.com/vercel/next.js").is_ok());
    }

    #[test]
    fn clones_a_local_repository() {
        let src = tempfile::tempdir().unwrap();
        let dest = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let status = Command::new("git")
                .args(args)
                .current_dir(src.path())
                .env("GIT_AUTHOR_NAME", "Carbonide")
                .env("GIT_AUTHOR_EMAIL", "carbonide@example.com")
                .env("GIT_COMMITTER_NAME", "Carbonide")
                .env("GIT_COMMITTER_EMAIL", "carbonide@example.com")
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        git(&["init"]);
        fs::write(src.path().join("package.json"), r#"{"dependencies":{"next":"15.0.0"}}"#).unwrap();
        git(&["add", "package.json"]);
        git(&["commit", "-m", "init"]);
        clone_repo(src.path().to_str().unwrap(), dest.path()).unwrap();
        assert!(dest.path().join("package.json").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn stop_ends_the_process() {
        let temp = tempfile::tempdir().unwrap();
        let mut process = spawn_command(temp.path(), "sleep", &["30"]).unwrap();
        let pid = process.id().unwrap();
        process.stop();
        thread::sleep(Duration::from_millis(400));
        let alive = unsafe { libc::kill(pid as i32, 0) } == 0;
        assert!(!alive, "sleep {pid} is still running");
    }
}
