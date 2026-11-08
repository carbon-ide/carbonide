//! Carbonide opens an existing Next.js repo, draws it as a zoomable graph,
//! tints the file Claude Code is editing, and can start `next dev`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant};

use carbonide_agent::{
    install_hooks, watch_project, write_port_file, PresenceEvent, PresenceServer, ProjectWatch,
    run_hook,
};
use carbonide_graph::{is_next_project, load_project, Graph, LoadError, StableId};
use carbonide_run::{clone_repo, DevProcess};
use carbonide_scene::{Focus, Scene};
use eframe::egui;
use egui_graph::{edge::Edge, node::Node, Graph as GraphView, NodeId, View};

fn main() -> eframe::Result {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() == Some("hook") {
        std::process::exit(run_hook());
    }

    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([1440.0, 900.0])
            .with_title("Carbonide"),
        ..Default::default()
    };
    eframe::run_native(
        "Carbonide",
        options,
        Box::new(|_cc| Ok(Box::new(CarbonideApp::new()))),
    )
}

struct Touch {
    agent_id: String,
    agent_type: String,
    phase: String,
    file: String,
}

struct DrawNode {
    id: String,
    title: String,
    badges: String,
    snippet: String,
    tint: Option<String>,
}

struct CarbonideApp {
    scene: Scene,
    view: View,
    focus_key: String,
    root: Option<PathBuf>,
    open_path: String,
    git_url: String,
    clone_dest: String,
    status: String,
    dev: Option<DevProcess>,
    watch: Option<ProjectWatch>,
    presence: Option<PresenceServer>,
    graph_tx: Sender<Result<Graph, String>>,
    graph_rx: Receiver<Result<Graph, String>>,
    clone_tx: Sender<Result<PathBuf, String>>,
    clone_rx: Receiver<Result<PathBuf, String>>,
    reloading: bool,
    reload_queued: bool,
    cloning: bool,
    previous: Graph,
    touches: HashMap<String, Touch>,
    edge_flags: HashMap<String, bool>,
    layout_dirty: bool,
    last_save: Instant,
}

impl CarbonideApp {
    fn new() -> Self {
        let (graph_tx, graph_rx) = mpsc::channel();
        let (clone_tx, clone_rx) = mpsc::channel();
        Self {
            scene: Scene::default(),
            view: fresh_view(),
            focus_key: "app".into(),
            root: None,
            open_path: String::new(),
            git_url: String::new(),
            clone_dest: String::new(),
            status: "Open a Next.js checkout, or clone one.".into(),
            dev: None,
            watch: None,
            presence: None,
            graph_tx,
            graph_rx,
            clone_tx,
            clone_rx,
            reloading: false,
            reload_queued: false,
            cloning: false,
            previous: Graph::default(),
            touches: HashMap::new(),
            edge_flags: HashMap::new(),
            layout_dirty: false,
            last_save: Instant::now(),
        }
    }

    fn open_root(&mut self, root: PathBuf) {
        if !is_next_project(&root) {
            self.status = format!(
                "{} is not a Next.js project (package.json has no next dependency)",
                root.display()
            );
            return;
        }
        let graph = match load_project(&root, None) {
            Ok(graph) => graph,
            Err(LoadError::NotNext { path }) => {
                self.status = format!("{path} is not a Next.js project");
                return;
            }
            Err(LoadError::Io(err)) => {
                self.status = err.to_string();
                return;
            }
        };
        self.dev = None;
        self.scene = Scene::from_graph(graph);
        if self.scene.load_layout(&root).is_err() {
            self.scene.ensure_layout();
        }
        self.view = fresh_view();
        self.focus_key = focus_key(&self.scene);
        self.previous = self.scene.graph.clone();
        self.touches.clear();
        self.edge_flags.clear();

        match PresenceServer::bind() {
            Ok(server) => {
                if let Err(err) = write_port_file(&root, server.port()) {
                    self.status = format!("presence port file: {err}");
                }
                self.presence = Some(server);
            }
            Err(err) => {
                self.presence = None;
                self.status = format!("presence socket: {err}");
            }
        }
        match std::env::current_exe() {
            Ok(exe) => {
                if let Err(err) = install_hooks(&root, &exe) {
                    self.status = err;
                }
            }
            Err(err) => self.status = format!("could not find this binary for the Claude hook: {err}"),
        }
        match watch_project(&root) {
            Ok(watch) => self.watch = Some(watch),
            Err(err) => self.status = format!("file watcher: {err}"),
        }
        self.root = Some(root);
        if !self.status.starts_with("presence")
            && !self.status.starts_with("file watcher")
            && !self.status.contains("settings.json")
            && !self.status.starts_with("could not find")
        {
            self.status = "Project open. Claude Code hooks will tint the file being edited.".into();
        }
    }

    fn start_clone(&mut self) {
        let url = self.git_url.trim().to_string();
        let dest = PathBuf::from(self.clone_dest.trim());
        if dest.as_os_str().is_empty() {
            self.status = "Pick a destination folder for the clone.".into();
            return;
        }
        self.cloning = true;
        self.status = format!("Cloning {url}...");
        let tx = self.clone_tx.clone();
        thread::spawn(move || {
            let result = clone_repo(&url, &dest).map(|()| dest);
            let _ = tx.send(result);
        });
    }

    fn kick_reload(&mut self) {
        let Some(root) = self.root.clone() else {
            return;
        };
        if self.reloading {
            self.reload_queued = true;
            return;
        }
        self.reloading = true;
        let previous = self.scene.graph.clone();
        let tx = self.graph_tx.clone();
        thread::spawn(move || {
            let result = load_project(&root, Some(&previous)).map_err(|err| err.to_string());
            let _ = tx.send(result);
        });
    }

    fn note_presence(&mut self, event: PresenceEvent) {
        if event.phase == "stop" {
            self.touches
                .retain(|_, touch| touch.agent_id != event.agent_id);
        } else if let Some(file) = event.file.clone() {
            self.touches.insert(
                file.clone(),
                Touch {
                    agent_id: event.agent_id.clone(),
                    agent_type: event.agent_type.clone(),
                    phase: event.phase.clone(),
                    file,
                },
            );
        }
        self.scene.apply_presence(
            &event.agent_id,
            &event.agent_type,
            &event.phase,
            event.file.as_deref(),
            Some(&self.previous),
        );
    }

    fn reapply_touches(&mut self) {
        let touches: Vec<Touch> = self.touches.values().cloned().collect();
        for touch in touches {
            self.scene.apply_presence(
                &touch.agent_id,
                &touch.agent_type,
                &touch.phase,
                Some(&touch.file),
                Some(&self.previous),
            );
        }
    }

    fn poll_background(&mut self) {
        if let Ok(result) = self.clone_rx.try_recv() {
            self.cloning = false;
            match result {
                Ok(path) => self.open_root(path),
                Err(err) => self.status = err,
            }
        }
        if let Some(watch) = &self.watch {
            let mut dirty = false;
            while watch.try_recv() {
                dirty = true;
            }
            if dirty {
                self.kick_reload();
            }
        }
        let events: Vec<_> = self
            .presence
            .as_ref()
            .map(|server| {
                let mut events = Vec::new();
                while let Some(event) = server.try_recv() {
                    events.push(event);
                }
                events
            })
            .unwrap_or_default();
        for event in events {
            self.note_presence(event);
        }
        if let Ok(result) = self.graph_rx.try_recv() {
            self.reloading = false;
            match result {
                Ok(graph) => {
                    let old = self.scene.graph.clone();
                    self.scene.replace_graph(graph);
                    self.scene.ensure_layout();
                    self.previous = old;
                    self.reapply_touches();
                }
                Err(err) => self.status = err,
            }
            if self.reload_queued {
                self.reload_queued = false;
                self.kick_reload();
            }
        }
        if self.layout_dirty && self.last_save.elapsed() > Duration::from_millis(400) {
            if let Some(root) = &self.root {
                if self.scene.save_layout(root).is_ok() {
                    self.layout_dirty = false;
                    self.last_save = Instant::now();
                }
            }
        }
    }
}

impl eframe::App for CarbonideApp {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        self.poll_background();
        self.scene.tick(ctx.input(|input| input.stable_dt));
        let key = focus_key(&self.scene);
        if key != self.focus_key {
            self.focus_key = key;
            let layout = std::mem::take(&mut self.view.layout);
            self.view = fresh_view();
            self.view.layout = layout;
        }

        egui::Panel::top("toolbar").show_inside(ui, |ui| {
            ui.horizontal_wrapped(|ui| {
                ui.label("Folder");
                ui.add(egui::TextEdit::singleline(&mut self.open_path).desired_width(280.0));
                if ui.button("Browse").clicked() {
                    if let Some(path) = rfd::FileDialog::new().pick_folder() {
                        self.open_path = path.display().to_string();
                    }
                }
                if ui.button("Open").clicked() && !self.open_path.trim().is_empty() {
                    self.open_root(PathBuf::from(self.open_path.trim()));
                }
                ui.separator();
                ui.label("Git URL");
                ui.add(egui::TextEdit::singleline(&mut self.git_url).desired_width(260.0));
                ui.label("Dest");
                ui.add(egui::TextEdit::singleline(&mut self.clone_dest).desired_width(200.0));
                if ui.button("Browse dest").clicked() {
                    if let Some(path) = rfd::FileDialog::new().pick_folder() {
                        self.clone_dest = path.display().to_string();
                    }
                }
                if ui
                    .add_enabled(!self.cloning, egui::Button::new("Clone"))
                    .clicked()
                {
                    self.start_clone();
                }
            });
            ui.horizontal(|ui| {
                for crumb in self.scene.crumbs() {
                    if ui.button(&crumb.label).clicked() {
                        self.scene.jump(crumb.index);
                    }
                    ui.label("/");
                }
                ui.separator();
                let running = self.dev.is_some();
                if ui
                    .add_enabled(self.root.is_some(), egui::Button::new(if running { "Stop" } else { "Run" }))
                    .clicked()
                {
                    if running {
                        self.dev = None;
                    } else if let Some(root) = &self.root {
                        match DevProcess::start(root) {
                            Ok(process) => self.dev = Some(process),
                            Err(err) => self.status = format!("dev server: {err}"),
                        }
                    }
                }
                if let Some(process) = &self.dev {
                    if let Some(url) = process.url() {
                        ui.hyperlink_to(&url, &url);
                    } else {
                        ui.weak("starting next dev...");
                    }
                }
            });
            ui.weak(&self.status);
        });

        egui::Panel::bottom("log").show_inside(ui, |ui| {
            let text = self
                .dev
                .as_ref()
                .map(|process| process.output())
                .unwrap_or_default();
            egui::ScrollArea::vertical()
                .max_height(160.0)
                .stick_to_bottom(true)
                .show(ui, |ui| {
                    ui.monospace(if text.is_empty() {
                        "Dev server output will show up here.".to_string()
                    } else {
                        text
                    });
                });
        });

        egui::Panel::right("agents").show_inside(ui, |ui| {
            ui.heading("Agents");
            if self.scene.agents.is_empty() {
                ui.weak("Claude Code has not reported in yet.");
            }
            let mut agents: Vec<_> = self.scene.agents.values().cloned().collect();
            agents.sort_by(|a, b| a.id.cmp(&b.id));
            for agent in agents {
                let color = agent_color(&agent.id);
                ui.horizontal(|ui| {
                    let (rect, _) = ui.allocate_exact_size(egui::vec2(10.0, 10.0), egui::Sense::hover());
                    ui.painter().circle_filled(rect.center(), 5.0, color);
                    ui.label(format!("{} {}", agent.kind, short_id(&agent.id)));
                });
                ui.weak(format!(
                    "{} {}",
                    agent.phase,
                    agent.file.unwrap_or_default()
                ));
            }
        });

        egui::CentralPanel::default().show_inside(ui, |ui| {
            if self.root.is_none() {
                ui.centered_and_justified(|ui| {
                    ui.label("Import a Next.js project to see its routes, components, and functions.");
                });
                return;
            }
            if let Some(clicked) = draw_graph(ui, self) {
                self.scene.drill(&StableId(clicked));
            }
        });

        let animating = self.scene.positions.iter().any(|(id, target)| {
            self.scene
                .display
                .get(id)
                .is_some_and(|display| display != target)
        });
        if animating || self.dev.is_some() || self.reloading || self.cloning {
            ctx.request_repaint();
        } else if self.root.is_some() {
            ctx.request_repaint_after(Duration::from_millis(150));
        }
    }
}

fn draw_graph(ui: &mut egui::Ui, app: &mut CarbonideApp) -> Option<String> {
    app.scene.ensure_layout();
    app.view.layout.clear();
    let ids = app.scene.visible_ids();
    for id in &ids {
        let pos = app.scene.display_of(id.as_str());
        app.view
            .layout
            .insert(NodeId::new(id.as_str()), egui::pos2(pos[0], pos[1]));
    }
    let draw: Vec<DrawNode> = ids
        .iter()
        .filter_map(|id| {
            let node = app.scene.graph.node_by_id(id)?;
            let tint = app
                .scene
                .tints
                .get(id.as_str())
                .map(|tint| tint.agent_id.clone());
            Some(DrawNode {
                id: id.0.clone(),
                title: format!("{}  {}", node.kind.as_str(), node.label),
                badges: node.badges.join("  "),
                snippet: node.snippet.clone(),
                tint,
            })
        })
        .collect();
    let edges = app.scene.visible_edges();
    let mut flags = std::mem::take(&mut app.edge_flags);
    let mut clicked = None;

    GraphView::new("carbonide")
        .snap(None)
        .zoom_range(0.12..=2.8)
        .show(&mut app.view, ui, |ui, show| {
            show.nodes(ui, |nctx, ui| {
                for node in &draw {
                    let response = Node::new(node.id.as_str())
                        .inputs(1)
                        .outputs(1)
                        .flow(egui::Direction::TopDown)
                        .show(nctx, ui, |node_ctx| {
                            node_ctx.framed_with(node_frame(node.tint.as_deref()), |ui, _| {
                                ui.label(&node.title);
                                if !node.badges.is_empty() {
                                    ui.weak(&node.badges);
                                }
                                if !node.snippet.is_empty() {
                                    ui.small(&node.snippet);
                                }
                            })
                        });
                    if response.clicked() {
                        clicked = Some(node.id.clone());
                    }
                }
            })
            .edges(ui, |ectx, ui| {
                for edge in &edges {
                    let key = format!(
                        "{}:{}:{}:{}",
                        edge.kind.as_str(),
                        edge.from,
                        edge.label,
                        edge.to
                    );
                    let selected = flags.entry(key).or_insert(false);
                    Edge::new(
                        (NodeId::new(edge.from.as_str()), 0),
                        (NodeId::new(edge.to.as_str()), 0),
                        selected,
                    )
                    .show(ectx, ui);
                }
            });
        });

    app.edge_flags = flags;
    for node in &draw {
        if let Some(pos) = app.view.layout.get(&NodeId::new(node.id.as_str())) {
            let next = [pos.x, pos.y];
            let shown = app.scene.display_of(&node.id);
            if (next[0] - shown[0]).abs() > 1.0 || (next[1] - shown[1]).abs() > 1.0 {
                app.scene.commit_drag(&node.id, next);
                app.layout_dirty = true;
            }
        }
    }
    clicked
}

fn node_frame(tint: Option<&str>) -> egui::Frame {
    let mut frame = egui::Frame::new()
        .inner_margin(egui::Margin::same(8))
        .corner_radius(egui::CornerRadius::same(6))
        .fill(egui::Color32::from_rgb(32, 34, 38))
        .stroke(egui::Stroke::new(1.0_f32, egui::Color32::from_rgb(78, 84, 96)));
    if let Some(agent) = tint {
        let color = agent_color(agent);
        let [r, g, b, _] = color.to_array();
        frame = frame
            .fill(egui::Color32::from_rgba_unmultiplied(r, g, b, 90))
            .stroke(egui::Stroke::new(2.0_f32, color));
    }
    frame
}

fn agent_color(id: &str) -> egui::Color32 {
    const PALETTE: [egui::Color32; 6] = [
        egui::Color32::from_rgb(86, 156, 214),
        egui::Color32::from_rgb(206, 145, 120),
        egui::Color32::from_rgb(181, 206, 168),
        egui::Color32::from_rgb(197, 134, 192),
        egui::Color32::from_rgb(220, 180, 103),
        egui::Color32::from_rgb(86, 182, 194),
    ];
    let mut hash = 0u64;
    for byte in id.bytes() {
        hash = hash.wrapping_mul(31).wrapping_add(u64::from(byte));
    }
    PALETTE[(hash as usize) % PALETTE.len()]
}

fn short_id(id: &str) -> &str {
    if id.len() > 8 {
        &id[..8]
    } else {
        id
    }
}

fn fresh_view() -> View {
    View {
        scene_rect: egui::Rect::from_min_size(egui::pos2(-240.0, -80.0), egui::vec2(1600.0, 1000.0)),
        layout: Default::default(),
    }
}

fn focus_key(scene: &Scene) -> String {
    scene
        .stack
        .iter()
        .map(|focus| match focus {
            Focus::App => "app".to_string(),
            Focus::File(id) | Focus::Function(id) => id.0.clone(),
        })
        .collect::<Vec<_>>()
        .join("/")
}

impl Clone for Touch {
    fn clone(&self) -> Self {
        Self {
            agent_id: self.agent_id.clone(),
            agent_type: self.agent_type.clone(),
            phase: self.phase.clone(),
            file: self.file.clone(),
        }
    }
}
