use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::discover::{inventory, is_next_project, read_text};
use crate::flow::FlowDraft;
use crate::model::{
    stable_hash, Edge, EdgeKind, Graph, LoadError, Node, NodeKind, StableId,
};
use crate::parse::{parse_file, ParsedFile, ParsedFn};
use crate::routes::{is_config_file, is_mdx, nearest_layout, parent_layout, structural_nodes};

pub fn load_project(root: &Path, previous: Option<&Graph>) -> Result<Graph, LoadError> {
    if !is_next_project(root) {
        return Err(LoadError::NotNext {
            path: root.display().to_string(),
        });
    }
    let files = inventory(root)?.files;
    let sources = files
        .iter()
        .filter(|path| is_code(path))
        .map(|path| {
            let source = read_text(&root.join(path)).unwrap_or_default();
            (path.clone(), source)
        })
        .collect::<Vec<_>>();
    let alias_text = read_text(&root.join("tsconfig.json")).unwrap_or_default();
    Ok(assemble(&files, &sources, &alias_text, previous))
}

pub fn assemble(
    files: &[String],
    sources: &[(String, String)],
    tsconfig: &str,
    previous: Option<&Graph>,
) -> Graph {
    let known: HashSet<&str> = files.iter().map(String::as_str).collect();
    let aliases = load_aliases(tsconfig);
    let parsed: Vec<ParsedFile> = sources
        .iter()
        .map(|(path, source)| parse_file(path, source))
        .collect();
    let parsed_by_path: HashMap<&str, &ParsedFile> = parsed
        .iter()
        .map(|file| (file.path.as_str(), file))
        .collect();

    let mut graph = Graph::default();
    for file in &parsed {
        graph.push_node(module_node(file));
    }
    for file in files {
        if is_config_file(file) {
            graph.push_node(simple_node(
                NodeKind::Config,
                format!("config:{file}"),
                file.clone(),
                Some(file.clone()),
                true,
            ));
        }
    }

    let structural = structural_nodes(files);
    let structural_files: HashSet<&str> = structural.iter().map(|item| item.file.as_str()).collect();
    for file in files {
        if is_mdx(file) && !structural_files.contains(file.as_str()) {
            graph.push_node(simple_node(
                NodeKind::Content,
                format!("content:{file}"),
                file.clone(),
                Some(file.clone()),
                true,
            ));
        }
    }
    let mut canvas_for_file: HashMap<String, StableId> = HashMap::new();
    let mut layouts: Vec<(String, String)> = Vec::new();
    for item in &structural {
        let parsed = parsed_by_path.get(item.file.as_str());
        let mut badges = runtime_badges(parsed.map(|file| file.client).unwrap_or(false));
        if item.kind == NodeKind::Endpoint {
            if let Some(file) = parsed {
                badges.extend(file.http_methods.iter().cloned());
            }
        }
        let node = Node {
            id: StableId(item.id.clone()),
            kind: item.kind,
            role: String::new(),
            label: item.label.clone(),
            file: Some(item.file.clone()),
            snippet: String::new(),
            badges,
            parent: None,
            span: None,
            lane: 0,
            depth: 0,
            show_on_app: true,
        };
        canvas_for_file.insert(item.file.clone(), node.id.clone());
        if item.layout {
            layouts.push((item.dir.clone(), item.id.clone()));
        }
        graph.push_node(node);
    }

    for item in &structural {
        if item.layout {
            if let Some(parent) = parent_layout(&item.dir, &layouts) {
                graph.push_edge(Edge {
                    kind: EdgeKind::Wraps,
                    from: StableId(parent.to_string()),
                    to: StableId(item.id.clone()),
                    label: String::new(),
                });
            }
        } else if let Some(layout) = nearest_layout(&item.dir, &layouts) {
            if layout != item.id {
                graph.push_edge(Edge {
                    kind: EdgeKind::Wraps,
                    from: StableId(layout.to_string()),
                    to: StableId(item.id.clone()),
                    label: String::new(),
                });
            }
        }
    }

    let mut resolved_imports: HashMap<String, Vec<String>> = HashMap::new();
    for file in &parsed {
        let resolved = file
            .imports
            .iter()
            .filter_map(|spec| resolve_import(&file.path, spec, &aliases, &known))
            .collect::<Vec<_>>();
        resolved_imports.insert(file.path.clone(), resolved);
    }

    for file in &structural_files {
        for target in resolved_imports.get(*file).into_iter().flatten() {
            if is_code(target) {
                if let Some(module) = graph.nodes.iter_mut().find(|node| node.id.0 == format!("file:{target}"))
                {
                    module.show_on_app = true;
                }
            }
        }
    }

    let shown_modules: HashSet<String> = graph
        .nodes
        .iter()
        .filter(|node| node.kind == NodeKind::Module && node.show_on_app)
        .filter_map(|node| node.file.clone())
        .collect();

    for file in &parsed {
        let show_styles = structural_files.contains(file.path.as_str()) || shown_modules.contains(&file.path);
        if !show_styles {
            continue;
        }
        let from = canvas_for_file
            .get(&file.path)
            .cloned()
            .unwrap_or_else(|| StableId(format!("file:{}", file.path)));
        for target in resolved_imports.get(&file.path).into_iter().flatten() {
            if is_style(target) {
                let id = StableId(format!("style:{target}"));
                graph.push_node(simple_node(
                    NodeKind::Style,
                    id.0.clone(),
                    target.rsplit('/').next().unwrap_or(target).to_string(),
                    Some(target.clone()),
                    true,
                ));
                graph.push_edge(Edge {
                    kind: EdgeKind::Styles,
                    from: from.clone(),
                    to: id,
                    label: String::new(),
                });
            } else if is_asset(target) {
                let id = StableId(format!("asset:{target}"));
                graph.push_node(simple_node(
                    NodeKind::Asset,
                    id.0.clone(),
                    target.rsplit('/').next().unwrap_or(target).to_string(),
                    Some(target.clone()),
                    true,
                ));
                graph.push_edge(Edge {
                    kind: EdgeKind::Imports,
                    from: from.clone(),
                    to: id,
                    label: String::new(),
                });
            } else if is_code(target) || is_mdx(target) {
                let to = canvas_for_file
                    .get(target)
                    .cloned()
                    .unwrap_or_else(|| StableId(format!("file:{target}")));
                if to != from {
                    graph.push_edge(Edge {
                        kind: EdgeKind::Imports,
                        from: from.clone(),
                        to,
                        label: String::new(),
                    });
                }
            }
        }
    }

    let mut functions: Vec<PlacedFn> = Vec::new();
    for file in &parsed {
        let mut seen: HashMap<(String, String), usize> = HashMap::new();
        let mut class_index: HashMap<String, usize> = HashMap::new();
        for class in &file.classes {
            let idx = class_index.entry(class.name.clone()).or_insert(0);
            let id = StableId(format!("class:{}:{}:{}", file.path, class.name, *idx));
            *idx += 1;
            graph.push_node(Node {
                id: id.clone(),
                kind: NodeKind::Class,
                role: String::new(),
                label: class.name.clone(),
                file: Some(file.path.clone()),
                snippet: class.signature.clone(),
                badges: vec!["class".into()],
                parent: Some(StableId(format!("file:{}", file.path))),
                span: Some(class.span),
                lane: 0,
                depth: 0,
                show_on_app: false,
            });
            graph.push_edge(Edge {
                kind: EdgeKind::Contains,
                from: StableId(format!("file:{}", file.path)),
                to: id,
                label: String::new(),
            });
        }
        for fun in &file.functions {
            let parent_name = fun.class_name.clone().unwrap_or_default();
            let key = (parent_name.clone(), fun.name.clone());
            let idx = seen.entry(key).or_insert(0);
            let id = StableId(format!(
                "fn:{}:{}:{}:{}",
                file.path, parent_name, fun.name, *idx
            ));
            *idx += 1;
            let parent = if let Some(class_name) = &fun.class_name {
                graph
                    .nodes
                    .iter()
                    .find(|node| {
                        node.kind == NodeKind::Class
                            && node.file.as_deref() == Some(file.path.as_str())
                            && node.label == *class_name
                    })
                    .map(|node| node.id.clone())
                    .unwrap_or_else(|| StableId(format!("file:{}", file.path)))
            } else {
                StableId(format!("file:{}", file.path))
            };
            functions.push(PlacedFn {
                id,
                parent,
                file: file.path.clone(),
                fun: fun.clone(),
            });
        }
    }

    for placed in &functions {
        let kind = if placed.fun.is_method {
            NodeKind::Method
        } else {
            NodeKind::Function
        };
        let mut badges = Vec::new();
        if placed.fun.name.chars().next().is_some_and(|ch| ch.is_uppercase()) {
            badges.push("component".into());
        }
        graph.push_node(Node {
            id: placed.id.clone(),
            kind,
            role: String::new(),
            label: placed.fun.name.clone(),
            file: Some(placed.file.clone()),
            snippet: placed.fun.signature.clone(),
            badges,
            parent: Some(placed.parent.clone()),
            span: Some(placed.fun.span),
            lane: 0,
            depth: 0,
            show_on_app: false,
        });
        graph.push_edge(Edge {
            kind: EdgeKind::Contains,
            from: placed.parent.clone(),
            to: placed.id.clone(),
            label: String::new(),
        });
        attach_flow(&mut graph, &placed.id, &placed.file, &placed.fun, previous);
    }

    let mut by_name: HashMap<String, Vec<(String, StableId)>> = HashMap::new();
    for placed in &functions {
        by_name
            .entry(placed.fun.name.clone())
            .or_default()
            .push((placed.file.clone(), placed.id.clone()));
    }
    for placed in &functions {
        for call in &placed.fun.calls {
            let Some(candidates) = by_name.get(call) else {
                continue;
            };
            let same_file: Vec<_> = candidates
                .iter()
                .filter(|(file, _)| file == &placed.file)
                .collect();
            let target = if same_file.len() == 1 {
                Some(same_file[0].1.clone())
            } else if same_file.is_empty() && candidates.len() == 1 {
                Some(candidates[0].1.clone())
            } else {
                None
            };
            if let Some(target) = target {
                if target != placed.id {
                    graph.push_edge(Edge {
                        kind: EdgeKind::Calls,
                        from: placed.id.clone(),
                        to: target,
                        label: String::new(),
                    });
                }
            }
        }
    }

    graph
}

struct PlacedFn {
    id: StableId,
    parent: StableId,
    file: String,
    fun: ParsedFn,
}

fn attach_flow(graph: &mut Graph, fn_id: &StableId, file: &str, fun: &ParsedFn, previous: Option<&Graph>) {
    let ids = assign_flow_ids(fn_id, &fun.flow_nodes, previous);
    for (draft, id) in fun.flow_nodes.iter().zip(ids.iter()) {
        graph.push_node(Node {
            id: id.clone(),
            kind: NodeKind::Flow,
            role: draft.role.clone(),
            label: flow_display_label(&draft.role, &draft.snippet),
            file: Some(file.to_string()),
            // Fingerprints / LCS reconciliation key off role+snippet — keep full text.
            snippet: draft.snippet.clone(),
            badges: Vec::new(),
            parent: Some(fn_id.clone()),
            span: Some(draft.span),
            lane: draft.lane,
            depth: draft.depth,
            show_on_app: false,
        });
        graph.push_edge(Edge {
            kind: EdgeKind::Contains,
            from: fn_id.clone(),
            to: id.clone(),
            label: String::new(),
        });
    }
    for link in &fun.flow_links {
        if let (Some(from), Some(to)) = (ids.get(link.from), ids.get(link.to)) {
            graph.push_edge(Edge {
                kind: EdgeKind::Control,
                from: from.clone(),
                to: to.clone(),
                label: link.label.clone(),
            });
        }
    }
}

/// Short logic-oriented card title. Does not change `snippet` (id fingerprints).
fn flow_display_label(role: &str, snippet: &str) -> String {
    let glance = truncate_chars(snippet, 48);
    match role {
        "merge" => "merge".into(),
        "statement" => {
            if glance.is_empty() {
                "do".into()
            } else {
                glance
            }
        }
        "if" | "loop" | "try" | "catch" | "finally" | "return" | "throw" => {
            if glance.is_empty() || glance == role {
                role.into()
            } else if glance.starts_with(role)
                || (role == "loop"
                    && (glance.starts_with("for")
                        || glance.starts_with("while")
                        || glance.starts_with("do")))
                || ((role == "return" || role == "throw") && glance.starts_with(role))
            {
                glance
            } else {
                format!("{role}  {glance}")
            }
        }
        _ => {
            if glance.is_empty() {
                role.into()
            } else {
                glance
            }
        }
    }
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let end = text
        .char_indices()
        .nth(max.saturating_sub(3))
        .map(|(idx, _)| idx)
        .unwrap_or(text.len());
    format!("{}...", &text[..end])
}

fn assign_flow_ids(fn_id: &StableId, drafts: &[FlowDraft], previous: Option<&Graph>) -> Vec<StableId> {
    let old: Vec<&Node> = previous
        .into_iter()
        .flat_map(|graph| graph.nodes.iter())
        .filter(|node| node.kind == NodeKind::Flow && node.parent.as_ref() == Some(fn_id))
        .collect();
    let new_fp: Vec<String> = drafts.iter().map(fingerprint).collect();
    let old_fp: Vec<String> = old.iter().map(|node| format!("{}:{}", node.role, node.snippet)).collect();
    let pairs = lcs(&old_fp, &new_fp);
    let mut assigned: Vec<Option<StableId>> = vec![None; drafts.len()];
    let mut used = HashSet::new();
    for (old_idx, new_idx) in pairs {
        assigned[new_idx] = Some(old[old_idx].id.clone());
        used.insert(old[old_idx].id.0.clone());
    }
    let mut ordinals: HashMap<String, usize> = HashMap::new();
    for (idx, draft) in drafts.iter().enumerate() {
        if assigned[idx].is_some() {
            continue;
        }
        let fp = &new_fp[idx];
        let ordinal = ordinals.entry(fp.clone()).or_insert(0);
        let mut id = format!(
            "flow:{}:{}:{:x}:{}",
            fn_id.0,
            draft.role,
            stable_hash(fp),
            *ordinal
        );
        *ordinal += 1;
        while used.contains(&id) {
            id = format!("{id}:x");
        }
        used.insert(id.clone());
        assigned[idx] = Some(StableId(id));
    }
    assigned.into_iter().flatten().collect()
}

fn fingerprint(draft: &FlowDraft) -> String {
    format!("{}:{}", draft.role, draft.snippet)
}

fn lcs(left: &[String], right: &[String]) -> Vec<(usize, usize)> {
    let rows = left.len();
    let cols = right.len();
    let mut dp = vec![vec![0u32; cols + 1]; rows + 1];
    for row in 1..=rows {
        for col in 1..=cols {
            if left[row - 1] == right[col - 1] {
                dp[row][col] = dp[row - 1][col - 1] + 1;
            } else {
                dp[row][col] = dp[row - 1][col].max(dp[row][col - 1]);
            }
        }
    }
    let mut pairs = Vec::new();
    let mut row = rows;
    let mut col = cols;
    while row > 0 && col > 0 {
        if left[row - 1] == right[col - 1] {
            pairs.push((row - 1, col - 1));
            row -= 1;
            col -= 1;
        } else if dp[row - 1][col] >= dp[row][col - 1] {
            row -= 1;
        } else {
            col -= 1;
        }
    }
    pairs.reverse();
    pairs
}

fn module_node(file: &ParsedFile) -> Node {
    Node {
        id: StableId(format!("file:{}", file.path)),
        kind: NodeKind::Module,
        role: String::new(),
        label: file.path.rsplit('/').next().unwrap_or(&file.path).to_string(),
        file: Some(file.path.clone()),
        snippet: String::new(),
        badges: runtime_badges(file.client),
        parent: None,
        span: None,
        lane: 0,
        depth: 0,
        show_on_app: false,
    }
}

fn simple_node(
    kind: NodeKind,
    id: String,
    label: String,
    file: Option<String>,
    show: bool,
) -> Node {
    Node {
        id: StableId(id),
        kind,
        role: String::new(),
        label,
        file,
        snippet: String::new(),
        badges: Vec::new(),
        parent: None,
        span: None,
        lane: 0,
        depth: 0,
        show_on_app: show,
    }
}

fn runtime_badges(client: bool) -> Vec<String> {
    vec![if client { "client" } else { "server" }.into()]
}

fn resolve_import(
    from: &str,
    spec: &str,
    aliases: &[(String, String)],
    known: &HashSet<&str>,
) -> Option<String> {
    let raw = if spec.starts_with('.') {
        normalize_path(&join_path(parent(from), spec))
    } else if let Some(rest) = alias_rest(spec, aliases) {
        normalize_path(&rest)
    } else {
        return None;
    };
    probe(&raw, known)
}

fn alias_rest(spec: &str, aliases: &[(String, String)]) -> Option<String> {
    for (prefix, replacement) in aliases {
        if let Some(rest) = spec.strip_prefix(prefix) {
            return Some(format!("{replacement}{rest}"));
        }
    }
    None
}

fn probe(raw: &str, known: &HashSet<&str>) -> Option<String> {
    let mut candidates = vec![raw.to_string()];
    const EXTS: &[&str] = &[
        ".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".mdx", ".css", ".module.css", ".scss",
        ".sass", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif",
    ];
    if !raw.rsplit('/').next().unwrap_or(raw).contains('.') {
        for ext in EXTS {
            candidates.push(format!("{raw}{ext}"));
        }
        for ext in [".tsx", ".ts", ".jsx", ".js"] {
            candidates.push(format!("{raw}/index{ext}"));
        }
    }
    candidates.into_iter().find(|path| known.contains(path.as_str()))
}

fn load_aliases(tsconfig: &str) -> Vec<(String, String)> {
    if tsconfig.is_empty() {
        return Vec::new();
    }
    let cleaned = strip_jsonc(tsconfig);
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&cleaned) else {
        return Vec::new();
    };
    let options = json.get("compilerOptions");
    let base = options
        .and_then(|opts| opts.get("baseUrl"))
        .and_then(|v| v.as_str())
        .unwrap_or(".");
    let Some(paths) = options.and_then(|opts| opts.get("paths")).and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let mut aliases = Vec::new();
    for (pattern, targets) in paths {
        let Some(prefix) = pattern.strip_suffix("/*") else {
            continue;
        };
        let Some(target) = targets.as_array().and_then(|arr| arr.first()).and_then(|v| v.as_str())
        else {
            continue;
        };
        let Some(target_prefix) = target.strip_suffix("/*") else {
            continue;
        };
        let replacement = normalize_path(&join_path(base, target_prefix));
        let replacement = match replacement.as_str() {
            "" | "." => String::new(),
            other => format!("{other}/"),
        };
        aliases.push((format!("{prefix}/"), replacement));
    }
    aliases
}

fn strip_jsonc(text: &str) -> String {
    let mut out = String::new();
    let chars: Vec<char> = text.chars().collect();
    let mut idx = 0;
    let mut in_string = false;
    while idx < chars.len() {
        let ch = chars[idx];
        if in_string {
            out.push(ch);
            if ch == '\\' && idx + 1 < chars.len() {
                idx += 1;
                out.push(chars[idx]);
            } else if ch == '"' {
                in_string = false;
            }
        } else if ch == '"' {
            in_string = true;
            out.push(ch);
        } else if ch == '/' && idx + 1 < chars.len() && chars[idx + 1] == '/' {
            idx += 2;
            while idx < chars.len() && chars[idx] != '\n' {
                idx += 1;
            }
            continue;
        } else if ch == '/' && idx + 1 < chars.len() && chars[idx + 1] == '*' {
            idx += 2;
            while idx + 1 < chars.len() && !(chars[idx] == '*' && chars[idx + 1] == '/') {
                idx += 1;
            }
            idx += 2;
            continue;
        } else {
            out.push(ch);
        }
        idx += 1;
    }
    let chars: Vec<char> = out.chars().collect();
    let mut cleaned = String::new();
    let mut idx = 0;
    while idx < chars.len() {
        if chars[idx] == ',' {
            let mut look = idx + 1;
            while look < chars.len() && chars[look].is_whitespace() {
                look += 1;
            }
            if look < chars.len() && (chars[look] == '}' || chars[look] == ']') {
                idx += 1;
                continue;
            }
        }
        cleaned.push(chars[idx]);
        idx += 1;
    }
    cleaned
}

fn parent(path: &str) -> &str {
    match path.rfind('/') {
        Some(idx) => &path[..idx],
        None => "",
    }
}

fn join_path(left: &str, right: &str) -> String {
    if left.is_empty() || left == "." {
        right.trim_start_matches("./").to_string()
    } else if right.is_empty() {
        left.to_string()
    } else {
        format!("{}/{}", left.trim_end_matches('/'), right.trim_start_matches("./"))
    }
}

fn normalize_path(path: &str) -> String {
    let mut stack: Vec<&str> = Vec::new();
    for part in path.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            stack.pop();
        } else {
            stack.push(part);
        }
    }
    stack.join("/")
}

fn is_code(path: &str) -> bool {
    matches!(
        path.rsplit('.').next(),
        Some("ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs")
    )
}

fn is_style(path: &str) -> bool {
    path.ends_with(".css") || path.ends_with(".scss") || path.ends_with(".sass")
}

fn is_asset(path: &str) -> bool {
    matches!(
        path.rsplit('.').next(),
        Some("svg" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "ico")
    )
}

