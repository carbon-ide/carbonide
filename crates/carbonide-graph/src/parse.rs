use tree_sitter::{Language, Parser};

use crate::flow::{lower_function, FlowDraft, FlowLink};

#[derive(Clone, Debug)]
pub struct ParsedFile {
    pub path: String,
    pub client: bool,
    pub imports: Vec<String>,
    pub functions: Vec<ParsedFn>,
    pub classes: Vec<ParsedClass>,
    pub http_methods: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct ParsedFn {
    pub name: String,
    pub class_name: Option<String>,
    pub is_method: bool,
    pub signature: String,
    pub span: (usize, usize),
    pub calls: Vec<String>,
    pub flow_nodes: Vec<FlowDraft>,
    pub flow_links: Vec<FlowLink>,
}

#[derive(Clone, Debug)]
pub struct ParsedClass {
    pub name: String,
    pub signature: String,
    pub span: (usize, usize),
}

pub fn parse_file(path: &str, source: &str) -> ParsedFile {
    let mut parsed = ParsedFile {
        path: path.to_string(),
        client: is_client_directive(source),
        imports: Vec::new(),
        functions: Vec::new(),
        classes: Vec::new(),
        http_methods: http_methods(source),
    };
    let Some(language) = language_for(path) else {
        return parsed;
    };
    let mut parser = Parser::new();
    if parser.set_language(&language).is_err() {
        return parsed;
    }
    let Some(tree) = parser.parse(source, None) else {
        return parsed;
    };
    let root = tree.root_node();
    collect_program(source, root, &mut parsed);
    parsed
}

fn language_for(path: &str) -> Option<Language> {
    let ext = path.rsplit('.').next()?;
    match ext {
        "tsx" | "jsx" => Some(tree_sitter_typescript::LANGUAGE_TSX.into()),
        "ts" | "mts" | "cts" => Some(tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()),
        "js" | "mjs" | "cjs" => Some(tree_sitter_javascript::LANGUAGE.into()),
        _ => None,
    }
}

fn is_client_directive(source: &str) -> bool {
    let head: String = source.chars().take(400).collect();
    head.contains("\"use client\"") || head.contains("'use client'")
}

fn http_methods(source: &str) -> Vec<String> {
    const METHODS: &[&str] = &["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
    let mut found = Vec::new();
    for method in METHODS {
        let fn_form = format!("function {method}");
        let const_form = format!("const {method}");
        if source.contains(&fn_form) || source.contains(&const_form) {
            found.push((*method).to_string());
        }
    }
    found
}

fn collect_program(source: &str, root: tree_sitter::Node<'_>, parsed: &mut ParsedFile) {
    for child in named(root) {
        collect_item(source, child, None, parsed);
    }
}

fn collect_item(
    source: &str,
    node: tree_sitter::Node<'_>,
    class_name: Option<&str>,
    parsed: &mut ParsedFile,
) {
    match node.kind() {
        "import_statement" | "export_statement" => {
            if let Some(spec) = import_source(source, node) {
                parsed.imports.push(spec);
            }
            if node.kind() == "export_statement" {
                for child in named(node) {
                    if child.kind() != "string" {
                        collect_item(source, child, class_name, parsed);
                    }
                }
            }
        }
        "function_declaration" | "generator_function_declaration" => {
            push_function(source, node, class_name, false, parsed);
        }
        "lexical_declaration" | "variable_declaration" => {
            for child in named(node) {
                if child.kind() == "variable_declarator" {
                    collect_declarator(source, child, parsed);
                }
            }
        }
        "class_declaration" => collect_class(source, node, parsed),
        "expression_statement" => {}
        _ => {}
    }
}

fn collect_declarator(source: &str, node: tree_sitter::Node<'_>, parsed: &mut ParsedFile) {
    let Some(name_node) = node.child_by_field_name("name") else {
        return;
    };
    if name_node.kind() != "identifier" {
        return;
    }
    let Some(value) = node.child_by_field_name("value") else {
        return;
    };
    if !matches!(value.kind(), "arrow_function" | "function" | "function_expression") {
        return;
    }
    let name = text(source, name_node);
    let body = value.child_by_field_name("body");
    let (flow_nodes, flow_links, calls) = match body {
        Some(body) => lower_function(source, body),
        None => (Vec::new(), Vec::new(), Vec::new()),
    };
    parsed.functions.push(ParsedFn {
        name,
        class_name: None,
        is_method: false,
        signature: snippet(source, node),
        span: (node.start_byte(), node.end_byte()),
        calls,
        flow_nodes,
        flow_links,
    });
}

fn collect_class(source: &str, node: tree_sitter::Node<'_>, parsed: &mut ParsedFile) {
    let Some(name_node) = node.child_by_field_name("name") else {
        return;
    };
    let name = text(source, name_node);
    parsed.classes.push(ParsedClass {
        name: name.clone(),
        signature: snippet(source, node),
        span: (node.start_byte(), node.end_byte()),
    });
    let Some(body) = node.child_by_field_name("body") else {
        return;
    };
    for child in named(body) {
        if child.kind() == "method_definition" {
            push_function(source, child, Some(&name), true, parsed);
        }
    }
}

fn push_function(
    source: &str,
    node: tree_sitter::Node<'_>,
    class_name: Option<&str>,
    is_method: bool,
    parsed: &mut ParsedFile,
) {
    let name = node
        .child_by_field_name("name")
        .map(|child| text(source, child))
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "default".into());
    let body = node.child_by_field_name("body");
    let (flow_nodes, flow_links, calls) = match body {
        Some(body) => lower_function(source, body),
        None => (Vec::new(), Vec::new(), Vec::new()),
    };
    parsed.functions.push(ParsedFn {
        name,
        class_name: class_name.map(str::to_string),
        is_method,
        signature: snippet(source, node),
        span: (node.start_byte(), node.end_byte()),
        calls,
        flow_nodes,
        flow_links,
    });
}

fn import_source(source: &str, node: tree_sitter::Node<'_>) -> Option<String> {
    let raw = if let Some(src) = node.child_by_field_name("source") {
        text(source, src)
    } else {
        named(node)
            .into_iter()
            .find(|child| child.kind() == "string")
            .map(|child| text(source, child))?
    };
    Some(unquote(&raw))
}

fn unquote(raw: &str) -> String {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2
        && ((bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"')
            || (bytes[0] == b'\'' && bytes[bytes.len() - 1] == b'\''))
    {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}

fn named<'a>(node: tree_sitter::Node<'a>) -> Vec<tree_sitter::Node<'a>> {
    (0..node.named_child_count())
        .filter_map(|idx| node.named_child(idx))
        .collect()
}

fn text(source: &str, node: tree_sitter::Node<'_>) -> String {
    node.utf8_text(source.as_bytes())
        .unwrap_or("")
        .to_string()
}

fn snippet(source: &str, node: tree_sitter::Node<'_>) -> String {
    let text = text(source, node);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_control_flow_and_calls() {
        let source = r#"
            import { greet } from "@/lib/greet";
            export default function Page() {
              const name = "world";
              if (name) {
                greet(name);
              } else {
                greet("anon");
              }
              try {
                greet(name);
              } catch (error) {
                throw error;
              }
              return name;
            }
        "#;
        let parsed = parse_file("app/page.tsx", source);
        assert_eq!(parsed.imports, vec!["@/lib/greet".to_string()]);
        let page = parsed
            .functions
            .iter()
            .find(|fun| fun.name == "Page")
            .expect("Page");
        assert!(page.calls.iter().any(|call| call == "greet"));
        assert!(page.flow_nodes.iter().any(|node| node.role == "if"));
        assert!(page.flow_nodes.iter().any(|node| node.role == "try"));
        assert!(page.flow_nodes.iter().any(|node| node.role == "catch"));
        assert!(page.flow_nodes.iter().any(|node| node.role == "throw"));
        assert!(page.flow_nodes.iter().any(|node| node.role == "return"));
    }
}
