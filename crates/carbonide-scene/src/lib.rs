//! Toolkit-free view of a project graph: which nodes are on screen, where
//! they sit, and which agent is touching them.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use carbonide_graph::{affected_nodes, Edge, EdgeKind, Graph, NodeKind, StableId};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Focus {
    App,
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
        self.display.retain(|id, _| self.graph.node(id).is_some());
        self.positions.retain(|id, _| self.graph.node(id).is_some());
        self.tints.retain(|id, _| self.graph.node(id).is_some());
    }

    pub fn visible_ids(&self) -> Vec<StableId> {
        match self.focus() {
            Focus::App => self
                .graph
                .nodes
                .iter()
                .filter(|node| node.show_on_app)
                .map(|node| node.id.clone())
                .collect(),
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
        let ids: HashSet<StableId> = self.visible_ids().into_iter().collect();
        let focus = self.focus().clone();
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
        let mut rows: HashMap<i32, i32> = HashMap::new();
        for id in ids {
            if self.positions.contains_key(id.as_str()) {
                continue;
            }
            let Some(node) = self.graph.node_by_id(&id).cloned() else {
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
            self.positions.insert(id.0, pos);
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
            Focus::File(id) | Focus::Function(id) => self.graph.node_by_id(id).is_some(),
        }
    }
}

fn edge_matches(focus: &Focus, kind: EdgeKind) -> bool {
    match focus {
        Focus::App => matches!(kind, EdgeKind::Wraps | EdgeKind::Imports | EdgeKind::Styles),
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
            scene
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
