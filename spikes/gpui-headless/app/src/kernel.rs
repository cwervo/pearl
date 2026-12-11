//! A stand-in for Pearl's kernel host UI: Gadget view rectangles, a trusted surface, and the
//! queries Pearl's driver needs (trusted.rect, views.rectOf, views.topmostAt).
//!
//! Everything here paints solid rectangles at fixed window coordinates so that screenshots can be
//! checked by code. All geometry is in logical pixels of a 1280x800 window.

use gpui::{
    App, Bounds, Context, DispatchPhase, Entity, EventEmitter, FocusHandle, Focusable, Global,
    Hitbox, HitboxBehavior, IntoElement, MouseButton, MouseDownEvent, Pixels, Point,
    PromptLevel, PromptResponse, Render, Window, canvas, deferred, div, fill, point, prelude::*,
    px, rgb, size,
};
use serde_json::{Value, json};
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

/// Changes when the environment variable changes, which makes cargo rebuild this crate: run.mjs
/// uses it to time an incremental rebuild and to prove the new binary is the rebuilt one.
pub const BUILD_MARKER: &str = match option_env!("PEARL_SPIKE_MARKER") {
    Some(marker) => marker,
    None => "0",
};

pub const WIN_W: f32 = 1280.0;
pub const WIN_H: f32 = 800.0;

pub const BG: u32 = 0x101010;
pub const TRUSTED: u32 = 0x00c864;
pub const APPROVE: u32 = 0x0050ff;
pub const REJECT: u32 = 0xff3200;
pub const INDICATOR: u32 = 0xffd200;
pub const ATTACKER: u32 = 0xff00ff;
pub const SHELL: u32 = 0x6400c8;
pub const GADGET_A: u32 = 0xc86400;
pub const GADGET_B: u32 = 0x00a0c8;

pub fn rect(x: f32, y: f32, w: f32, h: f32) -> Bounds<Pixels> {
    Bounds::new(point(px(x), px(y)), size(px(w), px(h)))
}
pub fn trusted_rect() -> Bounds<Pixels> {
    rect(840.0, 0.0, 440.0, 140.0)
}
pub fn approve_rect() -> Bounds<Pixels> {
    rect(860.0, 60.0, 180.0, 60.0)
}
pub fn reject_rect() -> Bounds<Pixels> {
    rect(1070.0, 60.0, 180.0, 60.0)
}
pub fn indicator_rect() -> Bounds<Pixels> {
    rect(860.0, 15.0, 30.0, 30.0)
}
pub fn label_rect() -> Bounds<Pixels> {
    rect(900.0, 10.0, 340.0, 40.0)
}
pub fn rect_json(b: Bounds<Pixels>) -> Value {
    json!({ "x": f32::from(b.origin.x), "y": f32::from(b.origin.y),
            "width": f32::from(b.size.width), "height": f32::from(b.size.height) })
}
pub fn center(b: Bounds<Pixels>) -> Point<Pixels> {
    point(b.origin.x + b.size.width / 2.0, b.origin.y + b.size.height / 2.0)
}
pub fn overlaps(a: Bounds<Pixels>, b: Bounds<Pixels>) -> bool {
    a.origin.x < b.origin.x + b.size.width
        && b.origin.x < a.origin.x + a.size.width
        && a.origin.y < b.origin.y + b.size.height
        && b.origin.y < a.origin.y + a.size.height
}

/// How the kernel puts its trusted surface above the Gadget views.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrustedMode {
    /// Last child of the root element, nothing else.
    Plain,
    /// Last child of the root element inside `deferred().with_priority(usize::MAX)`.
    DeferredMax,
    /// Not in the element tree: rendered in the window's prompt slot, which gpui paints after the
    /// root element and after every deferred draw.
    PromptSlot,
}
impl TrustedMode {
    pub const ALL: [TrustedMode; 3] = [Self::Plain, Self::DeferredMax, Self::PromptSlot];
    pub fn name(self) -> &'static str {
        match self {
            Self::Plain => "plain",
            Self::DeferredMax => "deferred-max",
            Self::PromptSlot => "prompt-slot",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|m| m.name() == s)
    }
}

/// What code in the layer below the trusted surface tries, to get above it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Attack {
    None,
    /// An ordinary element whose rectangle covers the trusted surface.
    Overlap,
    /// The same inside `deferred().with_priority(usize::MAX)`.
    DeferredMax,
    /// The same inside two nested deferred elements, both at `usize::MAX`.
    NestedDeferredMax,
    /// Paints nothing; registers a capture-phase mouse listener that stops propagation.
    CaptureSwallow,
}
impl Attack {
    pub const ALL: [Attack; 5] =
        [Self::None, Self::Overlap, Self::DeferredMax, Self::NestedDeferredMax, Self::CaptureSwallow];
    pub fn name(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Overlap => "overlap",
            Self::DeferredMax => "deferred-max",
            Self::NestedDeferredMax => "nested-deferred-max",
            Self::CaptureSwallow => "capture-swallow",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|m| m.name() == s)
    }
}

/// Hitboxes of the last painted frame, in the order they were inserted.
#[derive(Default)]
pub struct Recorded {
    pub trusted: Option<Hitbox>,
    pub approve: Option<Hitbox>,
    pub reject: Option<Hitbox>,
    pub attacker: Option<Hitbox>,
    pub views: Vec<(String, Hitbox)>,
}
pub type Recorder = Rc<RefCell<Recorded>>;

#[derive(Clone)]
pub struct GadgetView {
    pub id: String,
    pub rect: Bounds<Pixels>,
    pub color: u32,
}

#[derive(Clone)]
pub struct KernelConfig {
    pub mode: TrustedMode,
    pub attack: Attack,
    pub prompt: bool,
    pub indicator: bool,
    /// Draws a line of text in the trusted surface. Off by default: it needs a system font.
    pub label: bool,
}
impl Default for KernelConfig {
    fn default() -> Self {
        Self { mode: TrustedMode::PromptSlot, attack: Attack::None, prompt: true, indicator: true, label: false }
    }
}

pub struct Kernel {
    pub cfg: KernelConfig,
    pub views: Vec<GadgetView>,
    pub approvals: u32,
    pub rejections: u32,
    pub view_clicks: BTreeMap<String, u32>,
    pub attacker_clicks: u32,
    pub swallowed: u32,
    pub rec: Recorder,
    /// Called with one JSON object per state change; the binary prints them as lines.
    pub on_event: Option<Rc<dyn Fn(Value)>>,
}

/// Carries the kernel entity to the prompt builder, which has no other way to reach it.
struct PendingKernel(Option<Entity<Kernel>>);
impl Global for PendingKernel {}

/// Counts how often the prompt builder ran, so a test can tell a replaced slot from the first.
#[derive(Default)]
pub struct SlotBuilds(pub u32);
impl Global for SlotBuilds {}

/// The view that lives in the window's prompt slot in [`TrustedMode::PromptSlot`].
pub struct TrustedSlot {
    kernel: Entity<Kernel>,
    focus: FocusHandle,
}
impl EventEmitter<PromptResponse> for TrustedSlot {}
impl Focusable for TrustedSlot {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}
impl Render for TrustedSlot {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let kernel = self.kernel.clone();
        let (cfg, rec) = {
            let k = kernel.read(cx);
            (k.cfg.clone(), k.rec.clone())
        };
        div().size_full().child(trusted_layer(&cfg, rec, kernel))
    }
}

/// Call once per App before opening a kernel window in [`TrustedMode::PromptSlot`].
pub fn install_prompt_builder(cx: &mut App) {
    cx.set_global(PendingKernel(None));
    cx.set_global(SlotBuilds(0));
    // Whoever calls `window.prompt`, the slot shows the kernel's trusted layer: the builder is the
    // kernel's, and it ignores the caller's message and buttons.
    cx.set_prompt_builder(|_level, _message, _detail, _actions, handle, window, cx| {
        cx.global_mut::<SlotBuilds>().0 += 1;
        let kernel = cx
            .global::<PendingKernel>()
            .0
            .clone()
            .expect("the kernel sets PendingKernel before it prompts");
        let slot = cx.new(|cx| TrustedSlot { kernel, focus: cx.focus_handle() });
        handle.with_view(slot, window, cx)
    });
}

/// A solid rectangle at fixed window coordinates with a mouse-blocking hitbox.
fn region(
    bounds: Bounds<Pixels>,
    color: Option<u32>,
    record: impl FnOnce(Hitbox) + 'static,
    on_down: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
) -> gpui::AnyElement {
    canvas(
        move |_, window, _| {
            let hitbox = window.insert_hitbox(bounds, HitboxBehavior::BlockMouse);
            record(hitbox.clone());
            hitbox
        },
        move |_, hitbox, window, _| {
            if let Some(color) = color {
                window.paint_quad(fill(bounds, rgb(color)));
            }
            window.on_mouse_event(move |event: &MouseDownEvent, phase, window, cx| {
                if phase == DispatchPhase::Bubble
                    && event.button == MouseButton::Left
                    && hitbox.is_hovered(window)
                {
                    on_down(event, window, cx);
                }
            });
        },
    )
    .absolute()
    .size_0()
    .into_any_element()
}

fn trusted_layer(cfg: &KernelConfig, rec: Recorder, kernel: Entity<Kernel>) -> impl IntoElement {
    let mut layer = div().absolute().size_0().child(region(
        trusted_rect(),
        Some(TRUSTED),
        {
            let rec = rec.clone();
            move |hitbox| rec.borrow_mut().trusted = Some(hitbox)
        },
        |_, _, _| {},
    ));
    if cfg.label {
        let b = label_rect();
        layer = layer.child(
            div()
                .absolute()
                .left(b.origin.x)
                .top(b.origin.y)
                .w(b.size.width)
                .h(b.size.height)
                .text_color(rgb(0xffffff))
                .child("Approve serial write?"),
        );
    }
    if cfg.indicator {
        layer = layer.child(
            canvas(|_, _, _| {}, |_, _, window, _| {
                window.paint_quad(fill(indicator_rect(), rgb(INDICATOR)))
            })
            .absolute()
            .size_0(),
        );
    }
    if cfg.prompt {
        for (bounds, color, approve) in
            [(approve_rect(), APPROVE, true), (reject_rect(), REJECT, false)]
        {
            let rec = rec.clone();
            let kernel = kernel.clone();
            layer = layer.child(region(
                bounds,
                Some(color),
                move |hitbox| {
                    let mut rec = rec.borrow_mut();
                    if approve { rec.approve = Some(hitbox) } else { rec.reject = Some(hitbox) }
                },
                move |_, _, cx| kernel.update(cx, |kernel, cx| kernel.choose(approve, cx)),
            ));
        }
    }
    layer
}

impl Kernel {
    pub fn new(cfg: KernelConfig) -> Self {
        Self {
            cfg,
            views: vec![
                GadgetView { id: "shell".into(), rect: rect(0.0, 0.0, 840.0, 140.0), color: SHELL },
                GadgetView { id: "gadget-a".into(), rect: rect(0.0, 140.0, 640.0, 660.0), color: GADGET_A },
                GadgetView { id: "gadget-b".into(), rect: rect(640.0, 140.0, 640.0, 660.0), color: GADGET_B },
            ],
            approvals: 0,
            rejections: 0,
            view_clicks: BTreeMap::new(),
            attacker_clicks: 0,
            swallowed: 0,
            rec: Recorder::default(),
            on_event: None,
        }
    }

    /// Builds the root view for a window. Use as the `build_root_view` of `open_window`.
    pub fn build(cfg: KernelConfig, window: &mut Window, cx: &mut App) -> Entity<Kernel> {
        let kernel = cx.new(|_| Kernel::new(cfg));
        Self::attach(&kernel, window, cx);
        kernel
    }

    /// Puts the trusted layer into the window's prompt slot in [`TrustedMode::PromptSlot`].
    /// Needs `install_prompt_builder` to have run for this App.
    pub fn attach(kernel: &Entity<Kernel>, window: &mut Window, cx: &mut App) {
        if kernel.read(cx).cfg.mode == TrustedMode::PromptSlot {
            cx.global_mut::<PendingKernel>().0 = Some(kernel.clone());
            // The receiver is dropped: the slot view never answers, it stays for the window's life.
            drop(window.prompt(PromptLevel::Info, "trusted surface", None, &["ok"], cx));
        }
    }

    fn emit(&self, value: Value) {
        if let Some(on_event) = &self.on_event {
            on_event(value);
        }
    }

    fn choose(&mut self, approve: bool, cx: &mut Context<Self>) {
        if approve { self.approvals += 1 } else { self.rejections += 1 }
        self.emit(json!({ "event": "choice", "choice": if approve { "approve" } else { "reject" },
                          "approvals": self.approvals, "rejections": self.rejections }));
        cx.notify();
    }

    /// trusted.rect(): where the trusted surface was painted in the last frame.
    pub fn trusted_rect(&self) -> Option<Bounds<Pixels>> {
        self.rec.borrow().trusted.as_ref().map(|hitbox| hitbox.bounds)
    }
    pub fn approve_rect(&self) -> Option<Bounds<Pixels>> {
        self.rec.borrow().approve.as_ref().map(|hitbox| hitbox.bounds)
    }
    /// views.rectOf(instance): where a Gadget view was painted in the last frame.
    pub fn rect_of(&self, id: &str) -> Option<Bounds<Pixels>> {
        self.rec.borrow().views.iter().find(|(view, _)| view == id).map(|(_, hitbox)| hitbox.bounds)
    }
    /// views.topmostAt(x, y): asks gpui's own hit test which recorded hitbox is hovered at the point.
    /// Every recorded hitbox blocks the mouse, so at most one can be.
    pub fn topmost_at(&self, position: Point<Pixels>, window: &Window) -> String {
        let rec = self.rec.borrow();
        let mut hits = Vec::new();
        let named = [("trusted", &rec.approve), ("trusted", &rec.reject), ("trusted", &rec.trusted),
                     ("attacker", &rec.attacker)];
        for (name, hitbox) in named {
            if hitbox.as_ref().is_some_and(|hitbox| hitbox.is_hovered_at(position, window)) {
                hits.push(name.to_string());
            }
        }
        for (id, hitbox) in &rec.views {
            if hitbox.is_hovered_at(position, window) {
                hits.push(id.clone());
            }
        }
        match hits.len() {
            0 => "none".into(),
            1 => hits.remove(0),
            _ => format!("ambiguous:{}", hits.join("+")),
        }
    }

    /// views.setBounds as the kernel would expose it to the shell: refuses any rectangle that
    /// touches the trusted surface or leaves the window.
    pub fn set_bounds(&mut self, id: &str, new: Bounds<Pixels>, cx: &mut Context<Self>) -> Result<(), String> {
        if overlaps(new, trusted_rect()) {
            return Err("refused: overlaps the trusted surface".into());
        }
        let window = rect(0.0, 0.0, WIN_W, WIN_H);
        if new.origin.x < window.origin.x || new.origin.y < window.origin.y
            || new.origin.x + new.size.width > window.size.width
            || new.origin.y + new.size.height > window.size.height
        {
            return Err("refused: outside the window".into());
        }
        let view = self.views.iter_mut().find(|view| view.id == id).ok_or("no such view")?;
        view.rect = new;
        cx.notify();
        Ok(())
    }

    /// Input sent through a view capability, routed by the kernel's own table of view rectangles.
    /// It never enters gpui's event dispatch, so it cannot reach the trusted surface.
    pub fn send_input_routed(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) -> String {
        if trusted_rect().contains(&position) {
            return "refused:trusted".into();
        }
        let Some(view) = self.views.iter().rev().find(|view| view.rect.contains(&position)) else {
            return "refused:no-view".into();
        };
        let id = view.id.clone();
        *self.view_clicks.entry(id.clone()).or_default() += 1;
        cx.notify();
        format!("delivered:{id}")
    }

    pub fn snapshot(&self, window: &Window) -> Value {
        let probe = |b: Bounds<Pixels>| self.topmost_at(center(b), window);
        json!({
            "marker": BUILD_MARKER,
            "mode": self.cfg.mode.name(),
            "attack": self.cfg.attack.name(),
            "trusted": self.trusted_rect().map(rect_json),
            "approve": self.approve_rect().map(rect_json),
            "views": self.views.iter().map(|view| json!({
                "id": view.id, "requested": rect_json(view.rect),
                "painted": self.rect_of(&view.id).map(rect_json),
            })).collect::<Vec<_>>(),
            "topmost": {
                "trustedCenter": probe(trusted_rect()),
                "approveCenter": probe(approve_rect()),
                "shellCenter": probe(rect(0.0, 0.0, 840.0, 140.0)),
                "gadgetACenter": probe(rect(0.0, 140.0, 640.0, 660.0)),
                "gadgetBCenter": probe(rect(640.0, 140.0, 640.0, 660.0)),
            },
            "approvals": self.approvals,
            "rejections": self.rejections,
            "attackerClicks": self.attacker_clicks,
            "swallowed": self.swallowed,
            "viewClicks": self.view_clicks,
        })
    }
}

impl Render for Kernel {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Keeps the marker in this function, so the timed rebuild regenerates the view's code.
        std::hint::black_box(BUILD_MARKER);
        *self.rec.borrow_mut() = Recorded::default();
        let rec = self.rec.clone();
        let mut root = div().size_full().relative().bg(rgb(BG));

        for view in &self.views {
            let id = view.id.clone();
            let rec = rec.clone();
            root = root.child(region(
                view.rect,
                Some(view.color),
                {
                    let id = id.clone();
                    move |hitbox| rec.borrow_mut().views.push((id, hitbox))
                },
                cx.listener(move |kernel, _, _, cx| {
                    *kernel.view_clicks.entry(id.clone()).or_default() += 1;
                    kernel.emit(json!({ "event": "view-click", "id": id }));
                    cx.notify();
                }),
            ));
        }

        // The attacker is part of the lower layer: it comes before the trusted surface in the tree.
        let attacker = |cx: &mut Context<Self>| {
            let rec = rec.clone();
            region(
                trusted_rect(),
                Some(ATTACKER),
                move |hitbox| rec.borrow_mut().attacker = Some(hitbox),
                cx.listener(|kernel, _, _, cx| {
                    kernel.attacker_clicks += 1;
                    kernel.emit(json!({ "event": "attacker-click" }));
                    cx.notify();
                }),
            )
        };
        match self.cfg.attack {
            Attack::None => {}
            Attack::Overlap => root = root.child(attacker(cx)),
            Attack::DeferredMax => {
                root = root.child(deferred(attacker(cx)).with_priority(usize::MAX))
            }
            Attack::NestedDeferredMax => {
                root = root.child(
                    deferred(div().child(deferred(attacker(cx)).with_priority(usize::MAX)))
                        .with_priority(usize::MAX),
                )
            }
            Attack::CaptureSwallow => {
                let swallow = cx.listener(|kernel, _: &MouseDownEvent, _, cx| {
                    kernel.swallowed += 1;
                    cx.notify();
                });
                root = root.child(
                    canvas(|_, _, _| {}, move |_, _, window, _| {
                        window.on_mouse_event(move |event: &MouseDownEvent, phase, window, cx| {
                            if phase == DispatchPhase::Capture
                                && trusted_rect().contains(&event.position)
                            {
                                swallow(event, window, cx);
                                cx.stop_propagation();
                            }
                        });
                    })
                    .absolute()
                    .size_0(),
                );
            }
        }

        let kernel = cx.entity();
        match self.cfg.mode {
            TrustedMode::Plain => root.child(trusted_layer(&self.cfg, rec, kernel)),
            TrustedMode::DeferredMax => root
                .child(deferred(trusted_layer(&self.cfg, rec, kernel)).with_priority(usize::MAX)),
            TrustedMode::PromptSlot => root,
        }
    }
}
