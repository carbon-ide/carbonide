use tree_sitter::Node;

#[derive(Clone, Debug)]
pub struct FlowDraft {
    pub role: String,
    pub snippet: String,
    pub lane: i32,
    pub depth: i32,
    pub span: (usize, usize),
}

#[derive(Clone, Debug)]
pub struct FlowLink {
    pub from: usize,
    pub to: usize,
    pub label: String,
}

struct Built {
    nodes: Vec<FlowDraft>,
    links: Vec<FlowLink>,
}

struct Port {
    entry: usize,
    exit: usize,
}

pub fn lower_function(source: &str, body: Node<'_>) -> (Vec<FlowDraft>, Vec<FlowLink>, Vec<String>) {
    let mut calls = Vec::new();
    collect_calls(source, body, true, &mut calls);
    calls.sort();
    calls.dedup();

    let mut built = Built {
        nodes: Vec::new(),
        links: Vec::new(),
    };
    if body.kind() == "statement_block" {
        let _ = lower_list(source, named(body), 0, 0, &mut built);
    } else {
        let _ = push_statement(source, body, "statement", 0, 0, true, &mut built);
    }
    (built.nodes, built.links, calls)
}

fn lower_list(
    source: &str,
    stmts: Vec<Node<'_>>,
    lane: i32,
    mut depth: i32,
    built: &mut Built,
) -> Option<Port> {
    let mut first = None;
    let mut prev: Option<Port> = None;
    for stmt in stmts {
        let Some(port) = lower_statement(source, stmt, lane, depth, built) else {
            continue;
        };
        if first.is_none() {
            first = Some(port.entry);
        }
        if let Some(prev) = &prev {
            if built.nodes[prev.exit].role != "return" && built.nodes[prev.exit].role != "throw" {
                link(built, prev.exit, port.entry, "next");
            }
        }
        depth = built.nodes[port.exit].depth + 1;
        prev = Some(port);
    }
    Some(Port {
        entry: first?,
        exit: prev?.exit,
    })
}

fn lower_statement(
    source: &str,
    node: Node<'_>,
    lane: i32,
    depth: i32,
    built: &mut Built,
) -> Option<Port> {
    match node.kind() {
        "statement_block" => lower_list(source, named(node), lane, depth, built),
        "else_clause" => {
            let inner = named(node).into_iter().find(|child| child.kind() != "comment")?;
            lower_statement(source, inner, lane, depth, built)
        }
        "if_statement" => lower_if(source, node, lane, depth, built),
        "try_statement" => lower_try(source, node, lane, depth, built),
        "for_statement" | "for_in_statement" | "while_statement" | "do_statement" => {
            lower_loop(source, node, lane, depth, built)
        }
        "return_statement" => {
            let idx = push_statement(source, node, "return", lane, depth, false, built);
            Some(Port {
                entry: idx,
                exit: idx,
            })
        }
        "throw_statement" => {
            let idx = push_statement(source, node, "throw", lane, depth, false, built);
            Some(Port {
                entry: idx,
                exit: idx,
            })
        }
        "empty_statement" | "comment" => None,
        "export_statement" => {
            let inner = named(node);
            if inner.len() == 1 {
                lower_statement(source, inner[0], lane, depth, built)
            } else {
                let idx = push_statement(source, node, "statement", lane, depth, true, built);
                Some(Port {
                    entry: idx,
                    exit: idx,
                })
            }
        }
        _ => {
            let idx = push_statement(source, node, "statement", lane, depth, true, built);
            Some(Port {
                entry: idx,
                exit: idx,
            })
        }
    }
}

fn lower_if(
    source: &str,
    node: Node<'_>,
    lane: i32,
    depth: i32,
    built: &mut Built,
) -> Option<Port> {
    let condition = node
        .child_by_field_name("condition")
        .map(|child| snippet(source, child))
        .unwrap_or_else(|| "if".into());
    let if_idx = push_raw(source, node, "if", condition, lane, depth, built);
    let consequence = node.child_by_field_name("consequence");
    let alternative = node.child_by_field_name("alternative");
    let then_port = consequence.and_then(|child| lower_statement(source, child, lane - 1, depth + 1, built));
    let else_port = alternative.and_then(|child| lower_statement(source, child, lane + 1, depth + 1, built));
    let merge_depth = 1 + then_port
        .as_ref()
        .map(|port| built.nodes[port.exit].depth)
        .unwrap_or(depth)
        .max(
            else_port
                .as_ref()
                .map(|port| built.nodes[port.exit].depth)
                .unwrap_or(depth),
        );
    let merge = push_raw(source, node, "merge", String::new(), lane, merge_depth, built);
    if let Some(port) = &then_port {
        link(built, if_idx, port.entry, "then");
        if falls_through(&built.nodes[port.exit]) {
            link(built, port.exit, merge, "next");
        }
    } else {
        link(built, if_idx, merge, "then");
    }
    if let Some(port) = &else_port {
        link(built, if_idx, port.entry, "else");
        if falls_through(&built.nodes[port.exit]) {
            link(built, port.exit, merge, "next");
        }
    } else {
        link(built, if_idx, merge, "else");
    }
    Some(Port {
        entry: if_idx,
        exit: merge,
    })
}

fn lower_try(
    source: &str,
    node: Node<'_>,
    lane: i32,
    depth: i32,
    built: &mut Built,
) -> Option<Port> {
    let try_idx = push_raw(source, node, "try", "try".into(), lane, depth, built);
    let body = node.child_by_field_name("body");
    let body_port = body.and_then(|child| lower_statement(source, child, lane, depth + 1, built));
    if let Some(port) = &body_port {
        link(built, try_idx, port.entry, "try");
    }
    let mut exit = body_port.as_ref().map(|port| port.exit).unwrap_or(try_idx);
    let mut next_depth = built.nodes[exit].depth + 1;
    if let Some(catch) = named(node).into_iter().find(|child| child.kind() == "catch_clause") {
        let param = catch
            .child_by_field_name("parameter")
            .map(|child| snippet(source, child))
            .unwrap_or_default();
        let label = if param.is_empty() {
            "catch".into()
        } else {
            format!("catch ({param})")
        };
        let catch_idx = push_raw(source, catch, "catch", label, lane, next_depth, built);
        link(built, try_idx, catch_idx, "catch");
        if falls_through(&built.nodes[exit]) && exit != try_idx {
            link(built, exit, catch_idx, "next");
        }
        let catch_body = catch.child_by_field_name("body");
        if let Some(body) = catch_body.and_then(|child| lower_statement(source, child, lane, next_depth + 1, built))
        {
            link(built, catch_idx, body.entry, "next");
            exit = body.exit;
            next_depth = built.nodes[exit].depth + 1;
        } else {
            exit = catch_idx;
            next_depth = built.nodes[exit].depth + 1;
        }
    }
    if let Some(finally) = named(node)
        .into_iter()
        .find(|child| child.kind() == "finally_clause")
    {
        let finally_idx = push_raw(source, finally, "finally", "finally".into(), lane, next_depth, built);
        link(built, exit, finally_idx, "finally");
        let finally_body = finally.child_by_field_name("body");
        if let Some(body) =
            finally_body.and_then(|child| lower_statement(source, child, lane, next_depth + 1, built))
        {
            link(built, finally_idx, body.entry, "next");
            exit = body.exit;
        } else {
            exit = finally_idx;
        }
    }
    Some(Port {
        entry: try_idx,
        exit,
    })
}

fn lower_loop(
    source: &str,
    node: Node<'_>,
    lane: i32,
    depth: i32,
    built: &mut Built,
) -> Option<Port> {
    let header = header_snippet(source, node);
    let loop_idx = push_raw(source, node, "loop", header, lane, depth, built);
    if let Some(body) = node.child_by_field_name("body") {
        if let Some(port) = lower_statement(source, body, lane, depth + 1, built) {
            link(built, loop_idx, port.entry, "body");
            if falls_through(&built.nodes[port.exit]) {
                link(built, port.exit, loop_idx, "back");
            }
        }
    }
    Some(Port {
        entry: loop_idx,
        exit: loop_idx,
    })
}

fn push_statement(
    source: &str,
    node: Node<'_>,
    role: &str,
    lane: i32,
    depth: i32,
    _falls: bool,
    built: &mut Built,
) -> usize {
    push_raw(source, node, role, snippet(source, node), lane, depth, built)
}

fn push_raw(
    source: &str,
    node: Node<'_>,
    role: &str,
    snippet: String,
    lane: i32,
    depth: i32,
    built: &mut Built,
) -> usize {
    let mut snippet = snippet;
    if node.has_error() && !snippet.contains("draft") {
        snippet = format!("draft {snippet}");
    }
    let idx = built.nodes.len();
    built.nodes.push(FlowDraft {
        role: role.into(),
        snippet,
        lane,
        depth,
        span: (node.start_byte(), node.end_byte()),
    });
    let _ = source;
    idx
}

fn link(built: &mut Built, from: usize, to: usize, label: &str) {
    if from == to && label != "back" {
        return;
    }
    built.links.push(FlowLink {
        from,
        to,
        label: label.into(),
    });
}

fn falls_through(node: &FlowDraft) -> bool {
    node.role != "return" && node.role != "throw"
}

fn named<'a>(node: Node<'a>) -> Vec<Node<'a>> {
    (0..node.named_child_count())
        .filter_map(|idx| node.named_child(idx))
        .collect()
}

fn snippet(source: &str, node: Node<'_>) -> String {
    let text = node.utf8_text(source.as_bytes()).unwrap_or("");
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > 80 {
        let end = collapsed
            .char_indices()
            .nth(77)
            .map(|(idx, _)| idx)
            .unwrap_or(collapsed.len());
        format!("{}...", &collapsed[..end])
    } else {
        collapsed
    }
}

fn header_snippet(source: &str, node: Node<'_>) -> String {
    let text = node.utf8_text(source.as_bytes()).unwrap_or("");
    let header = text.split('{').next().unwrap_or(text);
    snippet_str(header)
}

fn snippet_str(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > 80 {
        let end = collapsed
            .char_indices()
            .nth(77)
            .map(|(idx, _)| idx)
            .unwrap_or(collapsed.len());
        format!("{}...", &collapsed[..end])
    } else {
        collapsed
    }
}

fn collect_calls(source: &str, node: Node<'_>, root: bool, out: &mut Vec<String>) {
    if !root && is_nested_function(node.kind()) {
        return;
    }
    if node.kind() == "call_expression" {
        if let Some(name) = callee_name(source, node) {
            out.push(name);
        }
    }
    for child in named(node) {
        collect_calls(source, child, false, out);
    }
}

fn is_nested_function(kind: &str) -> bool {
    matches!(
        kind,
        "function_declaration"
            | "function"
            | "arrow_function"
            | "generator_function_declaration"
            | "method_definition"
            | "class_declaration"
    )
}

fn callee_name(source: &str, call: Node<'_>) -> Option<String> {
    let function = call.child_by_field_name("function")?;
    let name = match function.kind() {
        "identifier" => function.utf8_text(source.as_bytes()).ok()?.to_string(),
        "member_expression" => function
            .child_by_field_name("property")?
            .utf8_text(source.as_bytes())
            .ok()?
            .to_string(),
        _ => return None,
    };
    if name.is_empty() {
        None
    } else {
        Some(name)
    }
}
