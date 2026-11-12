use std::fs;
use std::path::{Path, PathBuf};

use carbonide_graph::{load_project, LoadError, NodeKind};

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/mini-next")
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let dest = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &dest);
        } else {
            fs::copy(entry.path(), dest).unwrap();
        }
    }
}

#[test]
fn projects_the_mini_next_app() {
    let graph = load_project(&fixture(), None).unwrap();
    let summary = graph.summary();

    let home = graph.node("route:/").expect(&summary);
    assert_eq!(home.kind, NodeKind::Route);
    assert!(home.badges.iter().any(|badge| badge == "server"), "{summary}");

    assert!(graph.node("route:/blog/[slug]").is_some(), "{summary}");
    assert!(graph.node("route:/about").is_some(), "{summary}");
    assert!(graph.node("slot:app/@modal").is_some(), "{summary}");
    assert!(summary.contains("@modal"));

    let endpoint = graph.node("endpoint:/api/hello").expect(&summary);
    assert!(endpoint.badges.iter().any(|badge| badge == "GET"), "{summary}");
    assert!(endpoint.badges.iter().any(|badge| badge == "POST"), "{summary}");

    assert!(graph.node("middleware:middleware.ts").is_some(), "{summary}");
    assert!(graph.node("config:next.config.ts").is_some(), "{summary}");

    let button = graph.node("file:components/Button.tsx").expect(&summary);
    assert!(button.show_on_app);
    assert!(button.badges.iter().any(|badge| badge == "client"), "{summary}");

    assert!(
        graph.edges.iter().any(|edge| {
            edge.kind == carbonide_graph::EdgeKind::Wraps
                && edge.from.as_str() == "layout:app/layout.tsx"
                && edge.to.as_str() == "route:/"
        }),
        "{summary}"
    );
    assert!(
        graph.edges.iter().any(|edge| {
            edge.kind == carbonide_graph::EdgeKind::Imports
                && edge.from.as_str() == "route:/"
                && edge.to.as_str() == "file:components/Button.tsx"
        }),
        "{summary}"
    );
    assert!(
        graph.edges.iter().any(|edge| {
            edge.kind == carbonide_graph::EdgeKind::Styles
                && edge.from.as_str() == "file:components/Button.tsx"
                && edge.to.as_str() == "style:components/button.module.css"
        }),
        "{summary}"
    );
    assert!(
        graph.edges.iter().any(|edge| {
            edge.kind == carbonide_graph::EdgeKind::Calls
                && edge.to.as_str().contains(":greet:")
        }),
        "{summary}"
    );

    let page = graph
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::Function && node.label == "Page")
        .expect(&summary);
    let if_node = graph
        .nodes
        .iter()
        .find(|node| node.role == "if" && node.parent.as_ref() == Some(&page.id))
        .expect(&summary);
    assert!(
        graph.nodes.iter().any(|node| {
            node.role == "loop" && node.parent.as_ref() == Some(&page.id)
        }),
        "{summary}"
    );
    assert!(!if_node.id.0.is_empty());
    assert_eq!(if_node.label, "if  (name)", "{summary}");
    assert_eq!(if_node.snippet, "(name)", "{summary}");
    let merge = graph
        .nodes
        .iter()
        .find(|node| node.role == "merge" && node.parent.as_ref() == Some(&page.id))
        .expect(&summary);
    assert_eq!(merge.label, "merge", "{summary}");
    assert!(
        graph.edges.iter().any(|edge| {
            edge.kind == carbonide_graph::EdgeKind::Control
                && edge.from == if_node.id
                && edge.label == "then"
        }),
        "expected then branch from if\n{summary}"
    );
    assert!(
        graph.edges.iter().any(|edge| {
            edge.kind == carbonide_graph::EdgeKind::Control
                && edge.from == if_node.id
                && edge.label == "else"
        }),
        "expected else branch from if\n{summary}"
    );
}

#[test]
fn inserted_statement_keeps_the_if_and_the_route() {
    let temp = tempfile::tempdir().unwrap();
    copy_dir(&fixture(), temp.path());
    let first = load_project(temp.path(), None).unwrap();
    let page = first
        .nodes
        .iter()
        .find(|node| node.kind == NodeKind::Function && node.label == "Page")
        .unwrap();
    let if_id = first
        .nodes
        .iter()
        .find(|node| node.role == "if" && node.parent.as_ref() == Some(&page.id))
        .unwrap()
        .id
        .clone();

    let page_path = temp.path().join("app/page.tsx");
    let mut source = fs::read_to_string(&page_path).unwrap();
    source = source.replace(
        "const name = \"world\";\n  if (name) {",
        "const name = \"world\";\n  const extra = 1;\n  if (name) {",
    );
    source = source.replace("greet(\"anon\")", "greet(\"other\")");
    fs::write(&page_path, source).unwrap();

    let second = load_project(temp.path(), Some(&first)).unwrap();
    assert!(second.node("route:/").is_some());
    assert!(
        second.node(if_id.as_str()).is_some(),
        "if node was recreated\n{}",
        second.summary()
    );
    assert!(
        second.nodes.iter().any(|node| node.snippet.contains("extra")),
        "{}",
        second.summary()
    );
}

#[test]
fn refuses_a_project_without_next() {
    let temp = tempfile::tempdir().unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{"dependencies":{"react":"19.0.0"}}"#,
    )
    .unwrap();
    let err = load_project(temp.path(), None).unwrap_err();
    assert!(matches!(err, LoadError::NotNext { .. }));
}

#[test]
fn pages_router_index_and_api() {
    let temp = tempfile::tempdir().unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{"dependencies":{"next":"15.0.0"}}"#,
    )
    .unwrap();
    fs::create_dir_all(temp.path().join("pages/api")).unwrap();
    fs::write(
        temp.path().join("pages/index.tsx"),
        "export default function Home() { return <p>home</p>; }\n",
    )
    .unwrap();
    fs::write(
        temp.path().join("pages/api/hello.ts"),
        "export function GET() { return new Response('ok'); }\n",
    )
    .unwrap();
    let graph = load_project(temp.path(), None).unwrap();
    assert!(graph.node("route:/").is_some(), "{}", graph.summary());
    assert!(
        graph.node("endpoint:/api/hello").is_some(),
        "{}",
        graph.summary()
    );
}
