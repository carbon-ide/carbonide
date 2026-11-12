//! Toolkit-free view of a project graph: which nodes are on screen, where
//! they sit, and which agent is touching them.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;

use carbonide_graph::{affected_nodes, Edge, EdgeKind, Graph, Node, NodeKind, StableId};
use serde::{Deserialize, Serialize};

const LAYOUT_VERSION: u32 = 3;
const ROOT_FEATURE: &str = "(root)";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CapKind {
    Pages,
    Api,
    Shared,
}

impl CapKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pages => "pages",
            Self::Api => "api",
            Self::Shared => "shared",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Pages => "Pages",
            Self::Api => "API",
            Self::Shared => "Shared",
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pages" => Some(Self::Pages),
            "api" => Some(Self::Api),
            "shared" => Some(Self::Shared),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Focus {
    App,
    Cap(CapKind),
    Feature { cap: CapKind, key: String },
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

/// Synthetic capability or feature chip on App / Cap canvases.
#[derive(Clone, Debug)]
pub struct GroupInfo {
    pub id: StableId,
    pub kind: &'static str,
    pub label: String,
    pub leaf_count: usize,
    pub tint_agent: Option<String>,
    pub snippet: String,
}

#[derive(Clone, Debug)]
pub struct Scene {
    pub graph: Graph,
    pub stack: Vec<Focus>,
    /// Working positions for the active canvas only.
    pub positions: HashMap<String, [f32; 2]>,
    pub display: HashMap<String, [f32; 2]>,
    /// Saved layouts keyed by [`Self::canvas_key`].
    pub canvases: HashMap<String, HashMap<String, [f32; 2]>>,
    active_canvas: String,
    /// Group ids (`cap:*` / `feat:*`) fanned out horizontally on the current canvas.
    expanded: HashSet<String>,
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
            canvases: HashMap::new(),
            active_canvas: "app".into(),
            expanded: HashSet::new(),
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
        let keep = |id: &str| self.graph.node(id).is_some() || is_group_id(id);
        self.display.retain(|id, _| keep(id));
        self.positions.retain(|id, _| keep(id));
        for canvas in self.canvases.values_mut() {
            canvas.retain(|id, _| keep(id));
        }
        self.tints.retain(|id, _| self.graph.node(id).is_some());
    }

    /// Stable id for the current drill stack (one layout canvas).
    pub fn canvas_key(&self) -> String {
        self.stack
            .iter()
            .map(|focus| match focus {
                Focus::App => "app".to_string(),
                Focus::Cap(cap) => format!("cap:{}", cap.as_str()),
                Focus::Feature { cap, key } => format!("feat:{}:{key}", cap.as_str()),
                Focus::File(id) | Focus::Function(id) => id.0.clone(),
            })
            .collect::<Vec<_>>()
            .join("/")
    }

    pub fn any_expanded(&self) -> bool {
        !self.expanded.is_empty()
    }

    /// Fan out every group on this canvas (recursively) so children sit to the right with links.
    pub fn expand_all(&mut self) {
        loop {
            let mut added = false;
            for id in self.visible_ids() {
                if !is_group_id(id.as_str()) {
                    continue;
                }
                if self.expanded.insert(id.0.clone()) {
                    added = true;
                    for child in self.group_children(id.as_str()) {
                        self.positions.remove(child.as_str());
                        self.display.remove(child.as_str());
                    }
                }
            }
            if !added {
                break;
            }
        }
    }

    pub fn collapse_all(&mut self) {
        let groups: Vec<String> = self.expanded.drain().collect();
        for group in groups {
            for child in self.group_children(&group) {
                self.positions.remove(child.as_str());
                self.display.remove(child.as_str());
            }
        }
    }

    /// Switch to a canvas: stash the current layout, load the target (or empty), clear display.
    pub fn activate_canvas(&mut self, key: &str) {
        if key == self.active_canvas {
            return;
        }
        self.canvases
            .insert(self.active_canvas.clone(), self.positions.clone());
        self.active_canvas = key.to_string();
        self.positions = self
            .canvases
            .get(key)
            .cloned()
            .unwrap_or_default();
        self.display.clear();
        self.expanded.clear();
    }

    pub fn visible_ids(&self) -> Vec<StableId> {
        let mut seen: HashSet<String> = HashSet::new();
        let mut ids = Vec::new();
        for id in self.base_ids() {
            if seen.insert(id.0.clone()) {
                ids.push(id);
            }
        }
        let mut i = 0;
        while i < ids.len() {
            let id = ids[i].0.clone();
            if self.expanded.contains(&id) {
                for child in self.group_children(&id) {
                    if seen.insert(child.0.clone()) {
                        ids.push(child);
                    }
                }
            }
            i += 1;
        }
        ids
    }

    pub fn visible_edges(&self) -> Vec<Edge> {
        let focus = self.focus().clone();
        let ids: HashSet<StableId> = self.visible_ids().into_iter().collect();
        let mut edges: Vec<Edge> = self
            .graph
            .edges
            .iter()
            .filter(|edge| {
                ids.contains(&edge.from)
                    && ids.contains(&edge.to)
                    && edge_matches(&focus, edge.kind)
            })
            .cloned()
            .collect();
        for group in &self.expanded {
            if !ids.iter().any(|id| id.as_str() == group) {
                continue;
            }
            for child in self.group_children(group) {
                if !ids.contains(&child) {
                    continue;
                }
                edges.push(Edge {
                    kind: EdgeKind::Contains,
                    from: StableId(group.clone()),
                    to: child,
                    label: String::new(),
                });
            }
        }
        edges
    }

    pub fn drill(&mut self, id: &StableId) {
        if let Some(cap) = parse_cap_id(id.as_str()) {
            self.stack.push(Focus::Cap(cap));
            return;
        }
        if let Some((cap, key)) = parse_feat_id(id.as_str()) {
            self.stack.push(Focus::Feature { cap, key });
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
            | NodeKind::Content
            | NodeKind::Style
            | NodeKind::Config
            | NodeKind::Asset => {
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
                    Focus::Cap(cap) => cap.label().to_string(),
                    Focus::Feature { key, .. } => key.clone(),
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
            Focus::App | Focus::Cap(_) | Focus::Feature { .. } => {
                self.ensure_group_layout(&ids);
                self.layout_expanded_children();
            }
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
        self.canvases
            .entry(self.active_canvas.clone())
            .or_default()
            .insert(id.to_string(), pos);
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
        let mut canvases = self.canvases.clone();
        canvases.insert(self.active_canvas.clone(), self.positions.clone());
        let file = LayoutFile {
            version: LAYOUT_VERSION,
            canvases,
        };
        fs::write(dir.join("layout.json"), serde_json::to_vec_pretty(&file)?)?;
        Ok(())
    }

    pub fn load_layout(&mut self, root: &Path) -> std::io::Result<()> {
        let text = fs::read_to_string(root.join(".carbonide/layout.json"))?;
        let file: LayoutFile = serde_json::from_str(&text)?;
        if file.version != LAYOUT_VERSION {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "layout version mismatch",
            ));
        }
        self.canvases = file.canvases;
        let key = self.canvas_key();
        self.active_canvas = key.clone();
        self.positions = self.canvases.get(&key).cloned().unwrap_or_default();
        self.display.clone_from(&self.positions);
        Ok(())
    }

    pub fn group_info(&self, id: &StableId) -> Option<GroupInfo> {
        if let Some(cap) = parse_cap_id(id.as_str()) {
            let leaf_count = self.cap_members(cap).count();
            return Some(GroupInfo {
                id: id.clone(),
                kind: "cap",
                label: cap.label().to_string(),
                leaf_count,
                tint_agent: self.group_tint_agent(cap, None),
                snippet: cap.as_str().to_string(),
            });
        }
        if let Some((cap, key)) = parse_feat_id(id.as_str()) {
            let leaf_count = self.feature_leaves(cap, &key).len();
            return Some(GroupInfo {
                id: id.clone(),
                kind: "feat",
                label: key.clone(),
                leaf_count,
                tint_agent: self.group_tint_agent(cap, Some(&key)),
                snippet: format!("{}/{}", cap.as_str(), key),
            });
        }
        None
    }

    pub fn tint_agent_for(&self, id: &str) -> Option<String> {
        if let Some(cap) = parse_cap_id(id) {
            return self.group_tint_agent(cap, None);
        }
        if let Some((cap, key)) = parse_feat_id(id) {
            return self.group_tint_agent(cap, Some(&key));
        }
        self.tints.get(id).map(|tint| tint.agent_id.clone())
    }

    fn base_ids(&self) -> Vec<StableId> {
        match self.focus() {
            Focus::App => self.cap_ids(),
            Focus::Cap(cap) => self.feature_ids(*cap),
            Focus::Feature { cap, key } => self.feature_leaves(*cap, key),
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

    fn group_children(&self, id: &str) -> Vec<StableId> {
        if let Some(cap) = parse_cap_id(id) {
            return self.feature_ids(cap);
        }
        if let Some((cap, key)) = parse_feat_id(id) {
            return self.feature_leaves(cap, &key);
        }
        Vec::new()
    }

    fn cap_ids(&self) -> Vec<StableId> {
        [CapKind::Pages, CapKind::Api, CapKind::Shared]
            .into_iter()
            .filter(|cap| self.cap_members(*cap).next().is_some())
            .map(cap_id)
            .collect()
    }

    fn feature_ids(&self, cap: CapKind) -> Vec<StableId> {
        let mut features: BTreeMap<String, usize> = BTreeMap::new();
        for node in self.cap_members(cap) {
            let key = feature_key(cap, node);
            *features.entry(key).or_insert(0) += 1;
        }
        features
            .into_keys()
            .map(|key| feat_id(cap, &key))
            .collect()
    }

    fn feature_leaves(&self, cap: CapKind, key: &str) -> Vec<StableId> {
        let mut leaves: BTreeMap<String, StableId> = BTreeMap::new();
        for node in self.cap_members(cap) {
            if feature_key(cap, node) == key {
                leaves.insert(node.id.0.clone(), node.id.clone());
            }
        }
        leaves.into_values().collect()
    }

    fn cap_members(&self, cap: CapKind) -> impl Iterator<Item = &Node> {
        self.graph.nodes.iter().filter(move |node| node_cap(node) == Some(cap))
    }

    fn group_tint_agent(&self, cap: CapKind, key: Option<&str>) -> Option<String> {
        for node in self.cap_members(cap) {
            if let Some(want) = key {
                if feature_key(cap, node) != want {
                    continue;
                }
            }
            if let Some(tint) = self.tints.get(node.id.as_str()) {
                return Some(tint.agent_id.clone());
            }
        }
        None
    }

    fn ensure_group_layout(&mut self, ids: &[StableId]) {
        // Only pack the base (non-expanded-child) column; expanded kids are anchored later.
        let base: HashSet<String> = self.base_ids().into_iter().map(|id| id.0).collect();
        let mut groups = Vec::new();
        let mut leaves = Vec::new();
        for id in ids {
            if !base.contains(id.as_str()) {
                continue;
            }
            if is_group_id(id.as_str()) {
                groups.push(id.clone());
            } else {
                leaves.push(id.clone());
            }
        }
        groups.sort_by(|a, b| a.as_str().cmp(b.as_str()));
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

        let mut next_row = 0i32;
        for id in groups.into_iter().chain(leaves) {
            if self.positions.contains_key(id.as_str()) {
                continue;
            }
            let column = if is_group_id(id.as_str()) { 0 } else { 1 };
            let pos = [column as f32 * 320.0, next_row as f32 * 130.0];
            self.positions.insert(id.0.clone(), pos);
            next_row += 1;
        }
    }

    fn layout_expanded_children(&mut self) {
        loop {
            let mut placed = false;
            let groups: Vec<String> = self.expanded.iter().cloned().collect();
            for group in groups {
                let Some(parent) = self.positions.get(&group).copied() else {
                    continue;
                };
                let children = self.group_children(&group);
                for (index, child) in children.into_iter().enumerate() {
                    if self.positions.contains_key(child.as_str()) {
                        continue;
                    }
                    let pos = [parent[0] + 360.0, parent[1] + index as f32 * 110.0];
                    self.positions.insert(child.0, pos);
                    placed = true;
                }
            }
            if !placed {
                break;
            }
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
                // Slightly tighter than file-symbol spacing so branches read top-down.
                [node.lane as f32 * 260.0, node.depth as f32 * 110.0]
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
            Focus::Cap(cap) => self.cap_members(*cap).next().is_some(),
            Focus::Feature { cap, key } => !self.feature_leaves(*cap, key).is_empty(),
            Focus::File(id) | Focus::Function(id) => self.graph.node_by_id(id).is_some(),
        }
    }
}

pub fn is_group_id(id: &str) -> bool {
    id.starts_with("cap:") || id.starts_with("feat:")
}

fn cap_id(cap: CapKind) -> StableId {
    StableId(format!("cap:{}", cap.as_str()))
}

fn feat_id(cap: CapKind, key: &str) -> StableId {
    StableId(format!("feat:{}:{key}", cap.as_str()))
}

fn parse_cap_id(id: &str) -> Option<CapKind> {
    CapKind::parse(id.strip_prefix("cap:")?)
}

fn parse_feat_id(id: &str) -> Option<(CapKind, String)> {
    let rest = id.strip_prefix("feat:")?;
    let (cap_raw, key) = rest.split_once(':')?;
    Some((CapKind::parse(cap_raw)?, key.to_string()))
}

fn node_cap(node: &Node) -> Option<CapKind> {
    match node.kind {
        NodeKind::Route | NodeKind::Layout | NodeKind::Convention | NodeKind::Slot => {
            Some(CapKind::Pages)
        }
        NodeKind::Endpoint | NodeKind::Middleware => Some(CapKind::Api),
        NodeKind::Module
        | NodeKind::Content
        | NodeKind::Style
        | NodeKind::Config
        | NodeKind::Asset
            if node.show_on_app =>
        {
            Some(CapKind::Shared)
        }
        _ => None,
    }
}

fn feature_key(cap: CapKind, node: &Node) -> String {
    match cap {
        CapKind::Pages => pages_feature_key(node),
        CapKind::Api => api_feature_key(node),
        CapKind::Shared => shared_feature_key(node),
    }
}

fn pages_feature_key(node: &Node) -> String {
    match node.kind {
        NodeKind::Route => {
            let segs = url_segments(&node.label);
            segs.first().cloned().unwrap_or_else(|| ROOT_FEATURE.to_string())
        }
        NodeKind::Layout | NodeKind::Convention | NodeKind::Slot => node
            .file
            .as_deref()
            .and_then(file_app_segments)
            .and_then(|segs| segs.first().cloned())
            .unwrap_or_else(|| ROOT_FEATURE.to_string()),
        _ => ROOT_FEATURE.to_string(),
    }
}

fn api_feature_key(node: &Node) -> String {
    match node.kind {
        NodeKind::Endpoint => {
            let segs = url_segments(&node.label);
            // `/api/chat/...` → `chat`; bare `/api` → `(root)`.
            if segs.first().map(String::as_str) == Some("api") {
                segs.get(1)
                    .cloned()
                    .unwrap_or_else(|| ROOT_FEATURE.to_string())
            } else {
                segs.first()
                    .cloned()
                    .unwrap_or_else(|| ROOT_FEATURE.to_string())
            }
        }
        NodeKind::Middleware => ROOT_FEATURE.to_string(),
        _ => ROOT_FEATURE.to_string(),
    }
}

fn shared_feature_key(node: &Node) -> String {
    let Some(file) = node.file.as_deref() else {
        return ROOT_FEATURE.to_string();
    };
    let path = Path::new(file);
    path.components()
        .next()
        .and_then(|seg| seg.as_os_str().to_str())
        .filter(|seg| !seg.is_empty() && *seg != ".")
        .map(str::to_string)
        .unwrap_or_else(|| ROOT_FEATURE.to_string())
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
    Some(segs)
}

fn is_route_group(seg: &str) -> bool {
    seg.starts_with('(') && seg.ends_with(')') && !seg.starts_with("(.")
}

fn edge_matches(focus: &Focus, kind: EdgeKind) -> bool {
    match focus {
        Focus::App | Focus::Cap(_) => matches!(kind, EdgeKind::Wraps | EdgeKind::Imports),
        Focus::Feature { .. } => matches!(kind, EdgeKind::Wraps | EdgeKind::Imports),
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
    #[serde(default)]
    version: u32,
    #[serde(default)]
    canvases: HashMap<String, HashMap<String, [f32; 2]>>,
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
        assert!(scene
            .visible_ids()
            .iter()
            .any(|id| id.as_str() == "cap:pages"));

        scene.drill(&StableId("cap:pages".into()));
        assert!(matches!(scene.focus(), Focus::Cap(CapKind::Pages)));
        scene.drill(&StableId(format!("feat:pages:{ROOT_FEATURE}")));
        assert!(scene
            .visible_ids()
            .iter()
            .any(|id| id.as_str() == "route:/"));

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
        assert_eq!(scene.crumbs().len(), 5);
        scene.jump(0);
        assert!(matches!(scene.focus(), Focus::App));
    }

    #[test]
    fn app_shows_caps_then_features_not_nested_endpoints() {
        let graph = load_project(&fixture(), None).unwrap();
        let mut scene = Scene::from_graph(graph);
        let ids: Vec<_> = scene
            .visible_ids()
            .into_iter()
            .map(|id| id.0)
            .collect();
        assert!(ids.iter().any(|id| id == "cap:pages"));
        assert!(ids.iter().any(|id| id == "cap:api"));
        assert!(ids.iter().any(|id| id == "cap:shared"));
        assert!(!ids.iter().any(|id| id == "endpoint:/api/hello"));
        assert!(!ids.iter().any(|id| id.starts_with("file:")));
        assert!(!ids.iter().any(|id| id.starts_with("folder:")));

        scene.drill(&StableId("cap:api".into()));
        assert!(matches!(scene.focus(), Focus::Cap(CapKind::Api)));
        let api_feats: Vec<_> = scene
            .visible_ids()
            .into_iter()
            .map(|id| id.0)
            .collect();
        assert!(api_feats.iter().any(|id| id == "feat:api:hello"));
        assert!(!api_feats.iter().any(|id| id == "endpoint:/api/hello"));

        scene.drill(&StableId("feat:api:hello".into()));
        let leaves: Vec<_> = scene
            .visible_ids()
            .into_iter()
            .map(|id| id.0)
            .collect();
        assert!(leaves.iter().any(|id| id == "endpoint:/api/hello"));
        assert_eq!(scene.crumbs().len(), 3);
        assert_eq!(scene.crumbs()[1].label, "API");
        assert_eq!(scene.crumbs()[2].label, "hello");
    }

    #[test]
    fn pages_groups_blog_and_shared_groups_components() {
        let graph = load_project(&fixture(), None).unwrap();
        let mut scene = Scene::from_graph(graph);

        scene.drill(&StableId("cap:pages".into()));
        let feats: Vec<_> = scene.visible_ids().into_iter().map(|id| id.0).collect();
        assert!(feats.iter().any(|id| id == "feat:pages:blog"));
        assert!(feats.iter().any(|id| id.as_str() == format!("feat:pages:{ROOT_FEATURE}")));
        assert!(feats.iter().any(|id| id == "feat:pages:about"));

        scene.jump(0);
        scene.drill(&StableId("cap:shared".into()));
        let shared: Vec<_> = scene.visible_ids().into_iter().map(|id| id.0).collect();
        assert!(shared.iter().any(|id| id == "feat:shared:components"));
        assert!(shared.iter().any(|id| id == "feat:shared:lib"));
    }

    #[test]
    fn feature_view_shows_wraps_or_imports_edges() {
        let graph = load_project(&fixture(), None).unwrap();
        let mut scene = Scene::from_graph(graph);
        scene.drill(&StableId("cap:pages".into()));
        scene.drill(&StableId(format!("feat:pages:{ROOT_FEATURE}")));
        let kinds: HashSet<_> = scene
            .visible_edges()
            .into_iter()
            .map(|edge| edge.kind)
            .collect();
        assert!(
            kinds.contains(&EdgeKind::Wraps) || kinds.contains(&EdgeKind::Imports),
            "expected wraps/imports among {:?}",
            kinds
        );
    }

    #[test]
    fn new_nodes_animate_toward_their_slot() {
        let graph = load_project(&fixture(), None).unwrap();
        let mut scene = Scene::from_graph(graph);
        scene.ensure_layout();
        let id = "cap:pages".to_string();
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
        scene.commit_drag("cap:pages", [12.0, 34.0]);
        scene.save_layout(&temp).unwrap();
        scene.positions.clear();
        scene.canvases.clear();
        scene.load_layout(&temp).unwrap();
        assert_eq!(scene.positions["cap:pages"], [12.0, 34.0]);

        scene.apply_presence("agent-1", "Explore", "writing", Some("app/page.tsx"), None);
        assert!(scene.tints.contains_key("route:/"));
        scene.apply_presence("agent-1", "Explore", "stop", None, None);
        assert!(scene.tints.is_empty());
    }

    #[test]
    fn rejects_stale_layout_version() {
        let temp = tempfile_dir();
        fs::create_dir_all(temp.join(".carbonide")).unwrap();
        fs::write(
            temp.join(".carbonide/layout.json"),
            r#"{"version":2,"positions":{"route:/":[0.0,4400.0]}}"#,
        )
        .unwrap();
        let graph = load_project(&fixture(), None).unwrap();
        let mut scene = Scene::from_graph(graph);
        assert!(scene.load_layout(&temp).is_err());
    }

    #[test]
    fn drill_opens_a_fresh_canvas_near_origin() {
        let graph = load_project(&fixture(), None).unwrap();
        let mut scene = Scene::from_graph(graph);
        scene.ensure_layout();
        scene.commit_drag("cap:pages", [0.0, 5000.0]);

        scene.drill(&StableId("cap:pages".into()));
        scene.activate_canvas(&scene.canvas_key());
        scene.ensure_layout();
        for id in scene.visible_ids() {
            let pos = scene.positions[id.as_str()];
            assert!(
                pos[1] < 2000.0,
                "{} placed far away at {:?}",
                id.as_str(),
                pos
            );
        }
    }

    #[test]
    fn expand_all_fans_features_out_with_contains_edges() {
        let graph = load_project(&fixture(), None).unwrap();
        let mut scene = Scene::from_graph(graph);
        scene.drill(&StableId("cap:api".into()));
        scene.activate_canvas(&scene.canvas_key());
        scene.ensure_layout();
        scene.expand_all();
        scene.ensure_layout();

        assert!(scene.any_expanded());
        assert!(scene
            .visible_ids()
            .iter()
            .any(|id| id.as_str() == "feat:api:hello"));
        assert!(scene
            .visible_ids()
            .iter()
            .any(|id| id.as_str() == "endpoint:/api/hello"));

        let parent = scene.positions["feat:api:hello"];
        let child = scene.positions["endpoint:/api/hello"];
        assert!(child[0] > parent[0], "child should sit to the right of feat");

        assert!(scene.visible_edges().iter().any(|edge| {
            edge.kind == EdgeKind::Contains
                && edge.from.as_str() == "feat:api:hello"
                && edge.to.as_str() == "endpoint:/api/hello"
        }));

        scene.collapse_all();
        assert!(!scene.any_expanded());
        assert!(!scene
            .visible_ids()
            .iter()
            .any(|id| id.as_str() == "endpoint:/api/hello"));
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
