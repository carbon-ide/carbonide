use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct StableId(pub String);

impl StableId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for StableId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum NodeKind {
    Route,
    Layout,
    Endpoint,
    Middleware,
    Slot,
    Convention,
    Module,
    Content,
    Function,
    Class,
    Method,
    Style,
    Config,
    Asset,
    Flow,
}

impl NodeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Route => "route",
            Self::Layout => "layout",
            Self::Endpoint => "endpoint",
            Self::Middleware => "middleware",
            Self::Slot => "slot",
            Self::Convention => "convention",
            Self::Module => "module",
            Self::Content => "content",
            Self::Function => "function",
            Self::Class => "class",
            Self::Method => "method",
            Self::Style => "style",
            Self::Config => "config",
            Self::Asset => "asset",
            Self::Flow => "flow",
        }
    }

    pub fn is_file_level(self) -> bool {
        matches!(
            self,
            Self::Route
                | Self::Layout
                | Self::Endpoint
                | Self::Middleware
                | Self::Slot
                | Self::Convention
                | Self::Module
                | Self::Content
                | Self::Style
                | Self::Config
                | Self::Asset
        )
    }

    pub fn is_symbol(self) -> bool {
        matches!(self, Self::Function | Self::Method | Self::Class | Self::Flow)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum EdgeKind {
    Wraps,
    Imports,
    Calls,
    Styles,
    Control,
    Contains,
}

impl EdgeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Wraps => "wraps",
            Self::Imports => "imports",
            Self::Calls => "calls",
            Self::Styles => "styles",
            Self::Control => "control",
            Self::Contains => "contains",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Node {
    pub id: StableId,
    pub kind: NodeKind,
    pub role: String,
    pub label: String,
    pub file: Option<String>,
    pub snippet: String,
    pub badges: Vec<String>,
    pub parent: Option<StableId>,
    pub span: Option<(usize, usize)>,
    pub lane: i32,
    pub depth: i32,
    pub show_on_app: bool,
}

#[derive(Clone, Debug)]
pub struct Edge {
    pub kind: EdgeKind,
    pub from: StableId,
    pub to: StableId,
    pub label: String,
}

#[derive(Clone, Debug, Default)]
pub struct Graph {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
}

impl Graph {
    pub fn node(&self, id: &str) -> Option<&Node> {
        self.nodes.iter().find(|n| n.id.0 == id)
    }

    pub fn node_by_id(&self, id: &StableId) -> Option<&Node> {
        self.nodes.iter().find(|n| &n.id == id)
    }

    pub fn edges_of(&self, kind: EdgeKind) -> impl Iterator<Item = &Edge> {
        self.edges.iter().filter(move |e| e.kind == kind)
    }

    pub fn summary(&self) -> String {
        let mut lines: Vec<String> = self
            .nodes
            .iter()
            .map(|n| {
                format!(
                    "{} {} {} role={} file={} badges={}",
                    n.kind.as_str(),
                    n.id,
                    n.label,
                    n.role,
                    n.file.as_deref().unwrap_or("-"),
                    n.badges.join(",")
                )
            })
            .collect();
        lines.extend(self.edges.iter().map(|e| {
            format!("{} {} -{}-> {}", e.kind.as_str(), e.from, e.label, e.to)
        }));
        lines.join("\n")
    }

    pub fn push_node(&mut self, node: Node) {
        if self.node_by_id(&node.id).is_none() {
            self.nodes.push(node);
        }
    }

    pub fn push_edge(&mut self, edge: Edge) {
        let exists = self.edges.iter().any(|e| {
            e.kind == edge.kind && e.from == edge.from && e.to == edge.to && e.label == edge.label
        });
        if !exists {
            self.edges.push(edge);
        }
    }
}

#[derive(Debug)]
pub enum LoadError {
    NotNext { path: String },
    Io(std::io::Error),
}

impl fmt::Display for LoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotNext { path } => {
                write!(f, "{path} is not a Next.js project (no next dependency)")
            }
            Self::Io(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for LoadError {}

impl From<std::io::Error> for LoadError {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}

pub fn stable_hash(text: &str) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// File-level nodes for `file`, plus symbols in that file whose text changed.
pub fn affected_nodes(old: Option<&Graph>, new: &Graph, file: &str, writing: bool) -> Vec<StableId> {
    let mut ids = Vec::new();
    for node in &new.nodes {
        let Some(node_file) = node.file.as_deref() else {
            continue;
        };
        if node_file != file {
            continue;
        }
        if node.kind.is_file_level() {
            ids.push(node.id.clone());
            continue;
        }
        if !writing || !node.kind.is_symbol() {
            continue;
        }
        let changed = match old.and_then(|graph| graph.node_by_id(&node.id)) {
            None => true,
            Some(prev) => prev.snippet != node.snippet || prev.span != node.span,
        };
        if changed {
            ids.push(node.id.clone());
        }
    }
    ids
}
