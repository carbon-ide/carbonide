use crate::model::NodeKind;

#[derive(Clone, Debug)]
pub struct Structural {
    pub kind: NodeKind,
    pub id: String,
    pub label: String,
    pub file: String,
    /// Directory that contains the file, using forward slashes.
    pub dir: String,
    pub layout: bool,
}

pub fn structural_nodes(files: &[String]) -> Vec<Structural> {
    let mut out = Vec::new();
    if let Some(root) = app_root(files) {
        for file in files {
            if let Some(node) = classify_app(&root, file) {
                out.push(node);
            }
        }
    }
    if let Some(root) = pages_root(files) {
        for file in files {
            if let Some(node) = classify_pages(&root, file) {
                out.push(node);
            }
        }
    }
    for file in files {
        if is_middleware(file) {
            out.push(Structural {
                kind: NodeKind::Middleware,
                id: format!("middleware:{file}"),
                label: "middleware".into(),
                file: file.clone(),
                dir: parent_dir(file),
                layout: false,
            });
        }
    }
    out
}

pub fn is_config_file(path: &str) -> bool {
    if path.contains('/') {
        return false;
    }
    matches!(
        path,
        "next.config.ts"
            | "next.config.js"
            | "next.config.mjs"
            | "next.config.cjs"
            | "tailwind.config.ts"
            | "tailwind.config.js"
            | "tailwind.config.mjs"
            | "tailwind.config.cjs"
            | "postcss.config.ts"
            | "postcss.config.js"
            | "postcss.config.mjs"
            | "postcss.config.cjs"
    )
}

pub fn is_mdx(path: &str) -> bool {
    path.ends_with(".mdx")
}

fn app_root(files: &[String]) -> Option<String> {
    if files.iter().any(|p| p == "app" || p.starts_with("app/")) {
        Some("app".into())
    } else if files.iter().any(|p| p.starts_with("src/app/")) {
        Some("src/app".into())
    } else {
        None
    }
}

fn pages_root(files: &[String]) -> Option<String> {
    if files.iter().any(|p| p.starts_with("pages/")) {
        Some("pages".into())
    } else if files.iter().any(|p| p.starts_with("src/pages/")) {
        Some("src/pages".into())
    } else {
        None
    }
}

fn classify_app(root: &str, file: &str) -> Option<Structural> {
    let rel = file.strip_prefix(&format!("{root}/"))?;
    let (dir, name) = split_file(rel);
    let stem = special_stem(name)?;
    if let Some(slot) = slot_dir(dir) {
        if stem == "page" {
            let slot_name = slot.rsplit('/').next().unwrap_or(slot.as_str());
            return Some(Structural {
                kind: NodeKind::Slot,
                id: format!("slot:{root}/{slot}"),
                label: slot_name.to_string(),
                file: file.to_string(),
                dir: format!("{root}/{dir}"),
                layout: false,
            });
        }
    }
    let full_dir = if dir.is_empty() {
        root.to_string()
    } else {
        format!("{root}/{dir}")
    };
    let url = url_from_dir(dir);
    let (kind, id, label, layout) = match stem {
        "page" => (NodeKind::Route, format!("route:{url}"), url, false),
        "layout" => (
            NodeKind::Layout,
            format!("layout:{file}"),
            format!("layout {url}"),
            true,
        ),
        "route" => (
            NodeKind::Endpoint,
            format!("endpoint:{url}"),
            url,
            false,
        ),
        other => (
            NodeKind::Convention,
            format!("conv:{file}"),
            format!("{other} {url}"),
            false,
        ),
    };
    Some(Structural {
        kind,
        id,
        label,
        file: file.to_string(),
        dir: full_dir,
        layout,
    })
}

fn classify_pages(root: &str, file: &str) -> Option<Structural> {
    let rel = file.strip_prefix(&format!("{root}/"))?;
    let (dir, name) = split_file(rel);
    let (stem, _ext) = name.rsplit_once('.').unwrap_or((name, ""));
    if !is_code_ext(name) && !name.ends_with(".mdx") {
        return None;
    }
    if matches!(stem, "_app" | "_document") {
        return Some(Structural {
            kind: NodeKind::Layout,
            id: format!("layout:{file}"),
            label: stem.to_string(),
            file: file.to_string(),
            dir: root.to_string(),
            layout: true,
        });
    }
    if stem.starts_with('_') {
        return None;
    }
    let route_path = if dir.is_empty() {
        stem.to_string()
    } else {
        format!("{dir}/{stem}")
    };
    let endpoint = route_path == "api" || route_path.starts_with("api/");
    let url = pages_url(&route_path);
    let full_dir = if dir.is_empty() {
        root.to_string()
    } else {
        format!("{root}/{dir}")
    };
    if endpoint {
        Some(Structural {
            kind: NodeKind::Endpoint,
            id: format!("endpoint:{url}"),
            label: url,
            file: file.to_string(),
            dir: full_dir,
            layout: false,
        })
    } else {
        Some(Structural {
            kind: NodeKind::Route,
            id: format!("route:{url}"),
            label: url,
            file: file.to_string(),
            dir: full_dir,
            layout: false,
        })
    }
}

fn pages_url(route_path: &str) -> String {
    let trimmed = route_path.strip_suffix("/index").unwrap_or(route_path);
    if trimmed.is_empty() || trimmed == "index" {
        "/".into()
    } else {
        format!("/{trimmed}")
    }
}

fn url_from_dir(dir: &str) -> String {
    let parts: Vec<&str> = dir
        .split('/')
        .filter(|seg| !seg.is_empty() && !is_route_group(seg))
        .collect();
    if parts.is_empty() {
        "/".into()
    } else {
        format!("/{}", parts.join("/"))
    }
}

fn is_route_group(seg: &str) -> bool {
    seg.starts_with('(') && seg.ends_with(')') && !seg.starts_with("(.")
}

fn slot_dir(dir: &str) -> Option<String> {
    let mut acc = String::new();
    for seg in dir.split('/') {
        if seg.is_empty() {
            continue;
        }
        if !acc.is_empty() {
            acc.push('/');
        }
        acc.push_str(seg);
        if seg.starts_with('@') {
            return Some(acc);
        }
    }
    None
}

fn special_stem(name: &str) -> Option<&str> {
    let stem = name.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(name);
    if !is_code_ext(name) && !name.ends_with(".mdx") {
        return None;
    }
    matches!(
        stem,
        "page" | "layout" | "template" | "loading" | "error" | "not-found" | "default" | "route"
    )
    .then_some(stem)
}

fn is_code_ext(name: &str) -> bool {
    matches!(
        name.rsplit_once('.').map(|(_, ext)| ext),
        Some("ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs")
    )
}

fn is_middleware(path: &str) -> bool {
    matches!(
        path,
        "middleware.ts"
            | "middleware.tsx"
            | "middleware.js"
            | "middleware.jsx"
            | "src/middleware.ts"
            | "src/middleware.tsx"
            | "src/middleware.js"
            | "src/middleware.jsx"
    )
}

fn split_file(rel: &str) -> (&str, &str) {
    match rel.rfind('/') {
        Some(idx) => (&rel[..idx], &rel[idx + 1..]),
        None => ("", rel),
    }
}

fn parent_dir(path: &str) -> String {
    match path.rfind('/') {
        Some(idx) => path[..idx].to_string(),
        None => String::new(),
    }
}

pub fn nearest_layout<'a>(dir: &str, layouts: &'a [(String, String)]) -> Option<&'a str> {
    layouts
        .iter()
        .filter(|(layout_dir, _)| dir == layout_dir || dir.starts_with(&format!("{layout_dir}/")))
        .max_by_key(|(layout_dir, _)| layout_dir.len())
        .map(|(_, id)| id.as_str())
}

pub fn parent_layout<'a>(dir: &str, layouts: &'a [(String, String)]) -> Option<&'a str> {
    layouts
        .iter()
        .filter(|(layout_dir, _)| {
            layout_dir != dir && dir.starts_with(&format!("{layout_dir}/"))
        })
        .max_by_key(|(layout_dir, _)| layout_dir.len())
        .map(|(_, id)| id.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_groups_and_keeps_dynamic_segments() {
        assert_eq!(url_from_dir(""), "/");
        assert_eq!(url_from_dir("(marketing)/about"), "/about");
        assert_eq!(url_from_dir("blog/[slug]"), "/blog/[slug]");
    }

    #[test]
    fn slot_page_is_not_a_url() {
        let files = vec!["app/@modal/page.tsx".into()];
        let nodes = structural_nodes(&files);
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].kind, NodeKind::Slot);
        assert_eq!(nodes[0].label, "@modal");
    }
}
