//! A Next.js project projected into a stable graph.
//!
//! Source files stay the source of truth. Routes, components, styles, and
//! control-flow nodes are derived, then reconciled with the previous graph so
//! an inserted statement does not recreate the nodes around it.

mod assemble;
mod discover;
mod flow;
mod model;
mod parse;
mod routes;

pub use assemble::{assemble, load_project};
pub use discover::is_next_project;
pub use model::{
    affected_nodes, Edge, EdgeKind, Graph, LoadError, Node, NodeKind, StableId,
};
