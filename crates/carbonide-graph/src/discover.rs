use std::fs;
use std::path::Path;

use walkdir::WalkDir;

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".next",
    ".carbonide",
    ".claude",
    "dist",
    "coverage",
    "out",
    ".turbo",
    ".vercel",
];

#[derive(Clone, Debug)]
pub struct Inventory {
    pub files: Vec<String>,
}

pub fn inventory(root: &Path) -> std::io::Result<Inventory> {
    let mut files = Vec::new();
    for entry in WalkDir::new(root).into_iter().filter_entry(|entry| {
        let name = entry.file_name().to_string_lossy();
        !(entry.file_type().is_dir() && SKIP_DIRS.contains(&name.as_ref()))
    }) {
        let entry = entry?;
        if !entry.file_type().is_file() {
            continue;
        }
        let rel = entry.path().strip_prefix(root).unwrap_or(entry.path());
        let rel = rel.to_string_lossy().replace('\\', "/");
        if rel.starts_with(".env") || rel.contains("/.env") {
            continue;
        }
        files.push(rel);
    }
    files.sort();
    Ok(Inventory { files })
}

pub fn is_next_project(root: &Path) -> bool {
    let path = root.join("package.json");
    let Ok(text) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
        return false;
    };
    for key in ["dependencies", "devDependencies", "peerDependencies"] {
        if json
            .get(key)
            .and_then(|v| v.get("next"))
            .is_some()
        {
            return true;
        }
    }
    false
}

pub fn read_text(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    String::from_utf8(bytes).ok()
}
