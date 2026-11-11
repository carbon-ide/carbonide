//! Toolkit-free view of a project graph: which nodes are on screen, where
//! they sit, and which agent is touching them.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;

use carbonide_graph::{affected_nodes, Edge, EdgeKind, Graph, Node, NodeKind, StableId};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Focus {
    App,
    /// Path prefix such as `api` or `api/admin` (no leading slash).
    Folder(String),
    File(StableId),
    Function(StableId),
}

#[derive(Clone, Debug)]
pub struct Agent {
    pub id: String,
    pub kind: String,
    pub phase: String,
    pub file: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Tint {
    pub agent_id: String,
    pub phase: String,
}

#[derive(Clone, Debug)]
pub struct Crumb {
    pub index: usize,
    pub label: String,
}

/// Synthetic folder node shown on App / Folder canvases.
#[derive(Clone, Debug)]
pub struct FolderInfo {
    pub id: StableId,
    pub path: String,
    pub label: String,
    pub leaf_count: usize,
    pub tint_agent: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Scene {
    pub graph: Graph,
    pub stack: Vec<Focus>,
    pub positions: HashMap<String, [f32; 2]>,
    pub display: HashMap<String, [f32; 2]>,
    pub tints: HashMap<String, Tint>,
    pub agents: HashMap<String, Agent>,
}

impl Default for Scene {
    fn default() -> Self {
        Self {
            graph: Graph::default(),
            stack: vec![Focus::App],
            positions: HashMap::new(),
            display: HashMap::new(),
            tints: HashMap::new(),
            agents: HashMap::new(),
        }
    }
}

impl Scene {
    pub fn from_graph(graph: Graph) -> Self {
        Self {
            graph,
            ..Self::default()
        }
    }

    pub fn focus(&self) -> &Focus {
        self.stack.last().expect("zoom stack")
    }

    pub fn replace_graph(&mut self, graph: Graph) {
        self.graph = graph;
        while self.stack.len() > 1 && !self.focus_exists(self.stack.last().unwrap()) {
            self.stack.pop();
        }
        self.display
            .retain(|id, _| self.graph.node(id).is_some() || is_folder_id(id));
        self.positions
            .retain(|id, _| self.graph.node(id).is_some() || is_folder_id(id));
        self.tints.retain(|id, _| self.graph.node(id).is_some());
    }

    pub fn visible_ids(&self) -> Vec<StableId> {
        match self.focus() {
            Focus::App => self.children_at(""),
            Focus::Folder(path) => self.children_at(path),
            Focus::File(file_id) => self.file_symbols(file_id),
            Focus::Function(fn_id) => self
                .graph
                .nodes
                .iter()
                .filter(|node| node.kind == NodeKind::Flow && node.parent.as_ref() == Some(fn_id))
                .map(|node| node.id.clone())
                .collect(),
        }
    }

    pub fn visible_edges(&self) -> Vec<Edge> {
        let focus = self.focus().clone();
        if matches!(focus, Focus::App | Focus::Folder(_)) {
            return Vec::new();
        }
        let ids: HashSet<StableId> = self.visible_ids().into_iter().collect();
        self.graph
            .edges
            .iter()
            .filter(|edge| {
                ids.contains(&edge.from)
                    && ids.contains(&edge.to)
                    && edge_matches(&focus, edge.kind)
            })
            .cloned()
            .collect()
    }

    pub fn drill(&mut self, id: &StableId) {
        if let Some(path) = folder_path(id.as_str()) {
            self.stack.push(Focus::Folder(path.to_string()));
            return;
        }
        let Some(node) = self.graph.node_by_id(id).cloned() else {
            return;
        };
        match node.kind {
            NodeKind::Route
            | NodeKind::Layout
            | NodeKind::Endpoint
            | NodeKind::Middleware
            | NodeKind::Slot
            | NodeKind::Convention
            | NodeKind::Module
            | NodeKind::Content => {
                if let Some(file) = node.file {
                    let file_id = StableId(format!("file:{file}"));
                    if self.graph.node_by_id(&file_id).is_some() {
                        self.stack.push(Focus::File(file_id));
                    }
                }
            }
            NodeKind::Function | NodeKind::Method => {
                self.stack.push(Focus::Function(id.clone()));
            }
            _ => {}
        }
    }

    pub fn jump(&mut self, index: usize) {
        if index < self.stack.len() {
            self.stack.truncate(index + 1);
        }
    }

    pub fn crumbs(&self) -> Vec<Crumb> {
        self.stack
            .iter()
            .enumerate()
            .map(|(index, focus)| {
                let label = match focus {
                    Focus::App => "App".to_string(),
                    Focus::Folder(path) => path
                        .rsplit('/')
                        .next()
                        .unwrap_or(path)
                        .to_string(),
                    Focus::File(id) | Focus::Function(id) => self
                        .graph
                        .node_by_id(id)
                        .map(|node| node.label.clone())
                        .unwrap_or_else(|| id.as_str().to_string()),
                };
                Crumb { index, label }
            })
            .collect()
    }

    pub fn ensure_layout(&mut self) {
        let ids = self.visible_ids();
        match self.focus() {
            Focus::App | Focus::Folder(_) => self.ensure_folder_layout(&ids),
            Focus::File(_) | Focus::Function(_) => self.ensure_kind_layout(&ids),
        }
    }

    pub fn tick(&mut self, dt: f32) {
        let blend = 1.0 - (-dt * 10.0).exp();
        let ids: Vec<String> = self.positions.keys().cloned().collect();
        for id in ids {
            let target = self.positions[&id];
            let display = self
                .display
                .entry(id)
                .or_insert([target[0], target[1] - 40.0]);
            display[0] += (target[0] - display[0]) * blend;
            display[1] += (target[1] - display[1]) * blend;
            if (display[0] - target[0]).abs() < 0.4 && (display[1] - target[1]).abs() < 0.4 {
                *display = target;
            }
        }
    }

    pub fn display_of(&self, id: &str) -> [f32; 2] {
        self.display
            .get(id)
            .copied()
            .or_else(|| self.positions.get(id).copied())
            .unwrap_or([0.0, 0.0])
    }

    pub fn commit_drag(&mut self, id: &str, pos: [f32; 2]) {
        self.positions.insert(id.to_string(), pos);
        self.display.insert(id.to_string(), pos);
    }

    pub fn apply_presence(
        &mut self,
        agent_id: &str,
        agent_type: &str,
        phase: &str,
        file: Option<&str>,
        previous: Option<&Graph>,
    ) {
        if phase == "stop" {
            self.agents.remove(agent_id);
            self.tints.retain(|_, tint| tint.agent_id != agent_id);
            return;
        }
        self.agents.insert(
            agent_id.to_string(),
            Agent {
                id: agent_id.to_string(),
                kind: agent_type.to_string(),
                phase: phase.to_string(),
                file: file.map(str::to_string),
            },
        );
        if phase != "reading" && phase != "writing" {
            return;
        }
        let Some(file) = file else {
            return;
        };
        self.tints.retain(|_, tint| tint.agent_id != agent_id);
        for id in affected_nodes(previous, &self.graph, file, phase == "writing") {
            self.tints.insert(
                id.0,
                Tint {
                    agent_id: agent_id.to_string(),
                    phase: phase.to_string(),
                },
            );
        }
    }

    pub fn save_layout(&self, root: &Path) -> std::io::Result<()> {
        let dir = root.join(".carbonide");
        fs::create_dir_all(&dir)?;
        let file = LayoutFile {
            positions: self.positions.clone(),
        };
        fs::write(dir.join("layout.json"), serde_json::to_vec_pretty(&file)?)?;
        Ok(())
    }

    pub fn load_layout(&mut self, root: &Path) -> std::io::Result<()> {
        let text = fs::read_to_string(root.join(".carbonide/layout.json"))?;
        let file: LayoutFile = serde_json::from_str(&text)?;
        self.positions = file.positions;
        self.display.clone_from(&self.positions);
        Ok(())
    }

    pub fn folder_info(&self, id: &StableId) -> Option<FolderInfo> {
        let path = folder_path(id.as_str())?.to_string();
        let label = path.rsplit('/').next().unwrap_or(&path).to_string();
        let prefix = split_path(&path);
        let leaf_count = self
            .tree_nodes()
            .filter(|node| {
                node_path_segments(node)
                    .map(|segs| segs.starts_with(&prefix) && !segs.is_empty())
                    .unwrap_or(false)
            })
            .count();
        let tint_agent = self.folder_tint_agent(&prefix);
        Some(FolderInfo {
            id: id.clone(),
            path,
            label,
            leaf_count,
            tint_agent,
        })
    }

    pub fn tint_agent_for(&self, id: &str) -> Option<String> {
        if let Some(path) = folder_path(id) {
            return self.folder_tint_agent(&split_path(path));
        }
        self.tints.get(id).map(|tint| tint.agent_id.clone())
    }

    fn children_at(&self, prefix: &str) -> Vec<StableId> {
        let prefix_segs = split_path(prefix);
        let mut folders: BTreeMap<String, usize> = BTreeMap::new();
        let mut leaves: BTreeMap<String, StableId> = BTreeMap::new();

        for node in self.tree_nodes() {
            let Some(segs) = node_path_segments(node) else {
                continue;
            };
            if !segs.starts_with(&prefix_segs) {
                continue;
            }
            let rest = &segs[prefix_segs.len()..];
            match rest {
                [] => {
                    // Path equals this prefix exactly (e.g. `/` at App, or
                    // `app/blog/layout.tsx` inside folder `blog`).
                    leaves.insert(node.id.0.clone(), node.id.clone());
                }
                [_] => {
                    leaves.insert(node.id.0.clone(), node.id.clone());
                }
                [next, ..] => {
                    let child_path = if prefix_segs.is_empty() {
                        next.clone()
                    } else {
                        format!("{prefix}/{next}")
                    };
                    *folders.entry(child_path).or_insert(0) += 1;
                }
            }
        }

        let mut ids: Vec<StableId> = folders
            .into_keys()
            .map(|path| folder_id(&path))
            .collect();
        ids.extend(leaves.into_values());
        ids
    }

    fn tree_nodes(&self) -> impl Iterator<Item = &Node> {
        self.graph.nodes.iter().filter(|node| is_tree_kind(node.kind))
    }

    fn folder_tint_agent(&self, prefix: &[String]) -> Option<String> {
        for node in self.tree_nodes() {
            let Some(segs) = node_path_segments(node) else {
                continue;
            };
            if !segs.starts_with(prefix) {
                continue;
            }
            if let Some(tint) = self.tints.get(node.id.as_str()) {
                return Some(tint.agent_id.clone());
            }
        }
        None
    }

    fn ensure_folder_layout(&mut self, ids: &[StableId]) {
        let mut folders = Vec::new();
        let mut leaves = Vec::new();
        for id in ids {
            if is_folder_id(id.as_str()) {
                folders.push(id.clone());
            } else {
                leaves.push(id.clone());
            }
        }
        folders.sort_by(|a, b| a.as_str().cmp(b.as_str()));
        leaves.sort_by(|a, b| {
            let la = self
                .graph
                .node_by_id(a)
                .map(|node| node.label.as_str())
                .unwrap_or(a.as_str());
            let lb = self
                .graph
                .node_by_id(b)
                .map(|node| node.label.as_str())
                .unwrap_or(b.as_str());
            la.cmp(lb)
        });

        let mut row = 0i32;
        for id in folders.into_iter().chain(leaves) {
            if self.positions.contains_key(id.as_str()) {
                continue;
            }
            let column = if is_folder_id(id.as_str()) { 0 } else { 1 };
            let pos = [column as f32 * 320.0, row as f32 * 130.0];
            self.positions.insert(id.0.clone(), pos);
            row += 1;
        }
    }

    fn ensure_kind_layout(&mut self, ids: &[StableId]) {
        let mut rows: HashMap<i32, i32> = HashMap::new();
        for id in ids {
            if self.positions.contains_key(id.as_str()) {
                continue;
            }
            let Some(node) = self.graph.node_by_id(id).cloned() else {
                continue;
            };
            let pos = if node.kind == NodeKind::Flow {
                [node.lane as f32 * 280.0, node.depth as f32 * 120.0]
            } else {
                let column = kind_column(node.kind);
                let row = rows.entry(column).or_insert(0);
                let pos = [column as f32 * 300.0, *row as f32 * 130.0];
                *row += 1;
                pos
            };
            self.positions.insert(id.0.clone(), pos);
        }
    }

    fn file_symbols(&self, file_id: &StableId) -> Vec<StableId> {
        let mut ids = Vec::new();
        for node in &self.graph.nodes {
            if node.parent.as_ref() == Some(file_id)
                && matches!(node.kind, NodeKind::Function | NodeKind::Class)
            {
                ids.push(node.id.clone());
            }
            if node.kind == NodeKind::Method {
                if let Some(class_id) = &node.parent {
                    if self
                        .graph
                        .node_by_id(class_id)
                        .and_then(|class| class.parent.as_ref())
                        == Some(file_id)
                    {
                        ids.push(node.id.clone());
                    }
                }
            }
        }
        let mut extra = Vec::new();
        for edge in self.graph.edges_of(EdgeKind::Calls) {
            if ids.iter().any(|id| id == &edge.from) && !ids.iter().any(|id| id == &edge.to) {
                extra.push(edge.to.clone());
            }
        }
        ids.extend(extra);
        ids
    }

    fn focus_exists(&self, focus: &Focus) -> bool {
        match focus {
            Focus::App => true,
            Focus::Folder(path) => {
                let prefix = split_path(path);
                self.tree_nodes().any(|node| {
                    node_path_segments(node)
                        .map(|segs| segs.starts_with(&prefix))
                        .unwrap_or(false)
                })
            }
            Focus::File(id) | Focus::Function(id) => self.graph.node_by_id(id).is_some(),
        }
    }
}

pub fn is_folder_id(id: &str) -> bool {
    id.starts_with("folder:")
}

fn folder_id(path: &str) -> StableId {
    StableId(format!("folder:{path}"))
}

fn folder_path(id: &str) -> Option<&str> {
    id.strip_prefix("folder:")
}

fn is_tree_kind(kind: NodeKind) -> bool {
    matches!(
        kind,
        NodeKind::Route
            | NodeKind::Endpoint
            | NodeKind::Layout
            | NodeKind::Convention
            | NodeKind::Slot
            | NodeKind::Middleware
    )
}

fn node_path_segments(node: &Node) -> Option<Vec<String>> {
    match node.kind {
        NodeKind::Route | NodeKind::Endpoint => Some(url_segments(&node.label)),
        NodeKind::Layout
        | NodeKind::Convention
        | NodeKind::Slot
        | NodeKind::Middleware => node.file.as_deref().and_then(file_app_segments),
        _ => None,
    }
}

fn url_segments(label: &str) -> Vec<String> {
    label
        .trim_matches('/')
        .split('/')
        .filter(|seg| !seg.is_empty())
        .map(str::to_string)
        .collect()
}

fn file_app_segments(file: &str) -> Option<Vec<String>> {
    let rest = file
        .strip_prefix("src/app/")
        .or_else(|| file.strip_prefix("app/"))
        .or_else(|| file.strip_prefix("src/pages/"))
        .or_else(|| file.strip_prefix("pages/"))?;
    let path = Path::new(rest);
    let dir = path.parent().unwrap_or_else(|| Path::new(""));
    let mut segs = Vec::new();
    for seg in dir.components() {
        let name = seg.as_os_str().to_str()?;
        if name.is_empty() || name == "." {
            continue;
        }
        if is_route_group(name) {
            continue;
        }
        segs.push(name.to_string());
    }
    // Parallel route slots keep the @segment as a path part.
    Some(segs)
}

fn is_route_group(seg: &str) -> bool {
    seg.starts_with('(') && seg.ends_with(')') && !seg.starts_with("(.")
}

fn split_path(path: &str) -> Vec<String> {
    path.split('/')
        .filter(|seg| !seg.is_empty())
        .map(str::to_string)
        .collect()
}

fn edge_matches(focus: &Focus, kind: EdgeKind) -> bool {
    match focus {
        Focus::App | Focus::Folder(_) => false,
        Focus::File(_) => matches!(kind, EdgeKind::Calls | EdgeKind::Contains),
        Focus::Function(_) => kind == EdgeKind::Control,
    }
}

fn kind_column(kind: NodeKind) -> i32 {
    match kind {
        NodeKind::Layout => 0,
        NodeKind::Route
        | NodeKind::Endpoint
        | NodeKind::Slot
        | NodeKind::Convention
        | NodeKind::Middleware => 1,
        NodeKind::Module | NodeKind::Content => 2,
        NodeKind::Style | NodeKind::Asset => 3,
        NodeKind::Config => 4,
        _ => 5,
    }
}

#[derive(Serialize, Deserialize)]
struct LayoutFile {
    positions: HashMap<String, [f32; 2]>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use carbonide_graph::load_project;
    use std::path::PathBuf;

    fn fixture() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../carbonide-graph/fixtures/mini-next")
    }

    #[test]
    fn drills_from_the_route_into_the_if() {
        let graph = load_project(&fixture(), None).unwrap();
        let mut scene = Scene::from_graph(graph);
        assert!(scene.visible_ids().iter().any(|id| id.as_str() == "route:/"));
        assert!(scene.visible_ids().iter().all(|id| {
            is_folder_id(id.as_str())
                || scene
                    .graph
                    .node_by_id(id)
                    .is_some_and(|node| node.kind != NodeKind::Flow)
        }));

        scene.drill(&StableId("route:/".into()));
        assert!(matches!(scene.focus(), Focus::File(_)));
        assert!(scene
            .visible_ids()
            .iter()
            .any(|id| scene.graph.node_by_id(id).is_some_and(|node| node.label == "Page")));

        let page = scene
            .visible_ids()
            .into_iter()
            .find(|id| scene.graph.node_by_id(id).is_some_and(|node| node.label == "Page"))
            .unwrap();
        scene.drill(&page);
        assert!(scene
            .visible_ids()
            .iter()
            .any(|id| scene.graph.node_by_id(id).is_some_and(|node| node.role == "if")));
        assert_eq!(scene.crumbs().len(), 3);
        scene.jump(0);
        assert!(matches!(scene.focus(), Focus::App));
    }

    #[test]
    fn app_shows_path_folders_not_nested_endpoints() {
        let graph = load_project(&fixture(), None).unwrap();
        let mut scene = Scene::from_graph(graph);
        let ids: Vec<_> = scene
            .visible_ids()
            .into_iter()
            .map(|id| id.0)
            .collect();
        assert!(ids.iter().any(|id| id == "route:/"));
        assert!(ids.iter().any(|id| id == "folder:api"));
        assert!(ids.iter().any(|id| id == "folder:blog"));
        assert!(!ids.iter().any(|id| id == "endpoint:/api/hello"));
        assert!(!ids.iter().any(|id| id.starts_with("file:")));

        scene.drill(&StableId("folder:api".into()));
        assert!(matches!(scene.focus(), Focus::Folder(path) if path == "api"));
        let api_ids: Vec<_> = scene
            .visible_ids()
            .into_iter()
            .map(|id| id.0)
            .collect();
        assert!(api_ids.iter().any(|id| id == "endpoint:/api/hello"));
        assert_eq!(scene.crumbs().len(), 2);
        assert_eq!(scene.crumbs()[1].label, "api");
    }

    #[test]
    fn new_nodes_animate_toward_their_slot() {
        let graph = load_project(&fixture(), None).unwrap();
        let mut scene = Scene::from_graph(graph);
        scene.ensure_layout();
        let id = "route:/".to_string();
        let target = scene.positions[&id];
        scene.tick(0.05);
        let display = scene.display[&id];
        assert!(display[1] < target[1]);
        for _ in 0..40 {
            scene.tick(0.1);
        }
        assert_eq!(scene.display[&id], target);
    }

    #[test]
    fn layout_round_trip_and_presence() {
        let temp = tempfile_dir();
        let graph = load_project(&fixture(), None).unwrap();
        let mut scene = Scene::from_graph(graph);
        scene.ensure_layout();
        scene.commit_drag("route:/", [12.0, 34.0]);
        scene.save_layout(&temp).unwrap();
        scene.positions.clear();
        scene.load_layout(&temp).unwrap();
        assert_eq!(scene.positions["route:/"], [12.0, 34.0]);

        scene.apply_presence("agent-1", "Explore", "writing", Some("app/page.tsx"), None);
        assert!(scene.tints.contains_key("route:/"));
        scene.apply_presence("agent-1", "Explore", "stop", None, None);
        assert!(scene.tints.is_empty());
    }

    fn tempfile_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "carbonide-scene-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }
}
