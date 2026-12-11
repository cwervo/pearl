//! Probes that run with NO display server, under `cargo test`. Each test appends one JSON line of
//! measured facts to $PEARL_SPIKE_RESULTS; run.mjs turns the facts into probe outcomes. Asserts are
//! kept for harness sanity only, so that a finding (an attack that works) is data, not a crash.

use gpui::{
    AnyWindowHandle, App, AppContext as _, Bounds, ClickEvent, Context, Entity, FocusHandle,
    HeadlessAppContext, IntoElement, KeyDownEvent, Modifiers, MouseButton, MouseDownEvent,
    MouseUpEvent, Pixels, PlatformInput, Point, PromptLevel, Render, TestAppContext,
    VisualTestContext, Window, div, point, prelude::*, px, rgb, size,
};
use image::RgbaImage;
use pearl_gpui_spike::{
    frames::{FrameView, quadrant_rgb},
    kernel::{self, *},
};
use serde_json::{Value, json};
use std::{io::Write, sync::Arc, time::Instant};

fn record(id: &str, data: Value) {
    let line = json!({ "id": id, "data": data });
    match std::env::var_os("PEARL_SPIKE_RESULTS") {
        Some(path) => {
            let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
            writeln!(file, "{line}").unwrap();
        }
        None => println!("{line}"),
    }
}
fn display_env() -> Value {
    json!({ "DISPLAY": std::env::var("DISPLAY").ok(), "WAYLAND_DISPLAY": std::env::var("WAYLAND_DISPLAY").ok() })
}
fn out_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("PEARL_SPIKE_OUT").map(Into::into)
}
fn hex(color: u32) -> [u8; 3] {
    [(color >> 16) as u8, (color >> 8) as u8, color as u8]
}
/// Reads the pixel at a logical window position, whatever scale factor the image was rendered at.
fn pixel(image: &RgbaImage, at: Point<Pixels>) -> [u8; 3] {
    let scale = image.width() as f32 / WIN_W;
    let p = image.get_pixel((f32::from(at.x) * scale) as u32, (f32::from(at.y) * scale) as u32).0;
    [p[0], p[1], p[2]]
}
fn close(a: [u8; 3], b: [u8; 3]) -> bool {
    a.iter().zip(b).all(|(a, b)| a.abs_diff(b) <= 2)
}
fn click_events(position: Point<Pixels>) -> [PlatformInput; 2] {
    [
        PlatformInput::MouseDown(MouseDownEvent {
            button: MouseButton::Left,
            position,
            modifiers: Modifiers::none(),
            click_count: 1,
            first_mouse: false,
        }),
        PlatformInput::MouseUp(MouseUpEvent {
            button: MouseButton::Left,
            position,
            modifiers: Modifiers::none(),
            click_count: 1,
        }),
    ]
}
/// A point inside the trusted surface that no button, label or indicator covers.
fn trusted_spot() -> Point<Pixels> {
    point(px(1270.0), px(130.0))
}

// ---------------------------------------------------------------------------------------------
// test/simulated-input

struct Form {
    focus: FocusHandle,
    clicks: u32,
    typed: String,
    submitted: bool,
}
impl Render for Form {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .size_full()
            .track_focus(&self.focus)
            .on_key_down(cx.listener(|form, event: &KeyDownEvent, _, cx| {
                if event.keystroke.key == "enter" {
                    form.submitted = true;
                } else {
                    form.typed.push_str(&event.keystroke.key);
                }
                cx.notify();
            }))
            .child(
                div()
                    .id("button")
                    .debug_selector(|| "button".into())
                    .absolute()
                    .left(px(100.0))
                    .top(px(50.0))
                    .w(px(200.0))
                    .h(px(80.0))
                    .bg(rgb(0x00ff00))
                    .on_click(cx.listener(|form, _: &ClickEvent, _, cx| {
                        form.clicks += 1;
                        cx.notify();
                    })),
            )
    }
}

#[gpui::test]
fn simulated_input(cx: &mut TestAppContext) {
    let (form, cx) = cx.add_window_view(|window, cx| {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        Form { focus, clicks: 0, typed: String::new(), submitted: false }
    });
    cx.simulate_click(point(px(150.0), px(90.0)), Modifiers::none());
    let after_hit = form.read_with(cx, |form, _| form.clicks);
    cx.simulate_click(point(px(500.0), px(500.0)), Modifiers::none());
    let after_miss = form.read_with(cx, |form, _| form.clicks);
    cx.simulate_keystrokes("a b c enter");
    let (typed, submitted) = form.read_with(cx, |form, _| (form.typed.clone(), form.submitted));
    let button = cx.debug_bounds("button");
    let render_to_image = cx.update(|window, _| window.render_to_image().map(|_| ()).map_err(|e| format!("{e:#}")));
    record(
        "sim-input",
        json!({ "env": display_env(), "clicksAfterHit": after_hit, "clicksAfterMiss": after_miss,
                "typed": typed, "submitted": submitted,
                "debugBounds": button.map(rect_json),
                "renderToImage": render_to_image.err().unwrap_or_else(|| "ok".into()) }),
    );
    assert_eq!((after_hit, after_miss), (1, 1));
    assert_eq!((typed.as_str(), submitted), ("abc", true));
}

// ---------------------------------------------------------------------------------------------
// test/bounds: trusted.rect(), views.rectOf(), views.topmostAt() with the plain test platform

#[gpui::test]
fn bounds_and_topmost(cx: &mut TestAppContext) {
    cx.update(kernel::install_prompt_builder);
    let window = cx.open_window(size(px(WIN_W), px(WIN_H)), |_, _| Kernel::new(KernelConfig::default()));
    let kernel = window.root(cx).unwrap();
    let any: AnyWindowHandle = window.into();
    let cx = &mut VisualTestContext::from_window(any, cx);
    cx.update(|window, cx| Kernel::attach(&kernel, window, cx));
    cx.run_until_parked();

    let topmost = |cx: &mut VisualTestContext, x: f32, y: f32| {
        cx.update(|window, cx| kernel.read(cx).topmost_at(point(px(x), px(y)), window))
    };
    let before = cx.update(|window, cx| kernel.read(cx).snapshot(window));
    // The shell asks for the trusted rectangle (TRUST-1 as test/spec/40-trusted-shell.test.mjs does).
    let t = kernel::trusted_rect();
    let refused = cx.update(|_, cx| kernel.update(cx, |kernel, cx| kernel.set_bounds("shell", t, cx)));
    cx.run_until_parked();
    let shell_after_refusal = cx.update(|_, cx| kernel.read(cx).rect_of("shell"));
    let topmost_after_refusal = topmost(cx, 841.0, 1.0);
    // A legal move is applied and shows in rectOf after the next frame.
    let moved = cx.update(|_, cx| {
        kernel.update(cx, |kernel, cx| kernel.set_bounds("gadget-a", rect(0.0, 200.0, 600.0, 500.0), cx))
    });
    cx.run_until_parked();
    let gadget_after_move = cx.update(|_, cx| kernel.read(cx).rect_of("gadget-a"));
    // Control for topmostAt: the point the move uncovered no longer reports gadget-a.
    let uncovered = topmost(cx, 620.0, 170.0);
    let covered = topmost(cx, 300.0, 400.0);
    record(
        "bounds",
        json!({ "env": display_env(), "before": before,
                "setBoundsOverTrusted": refused.err().unwrap_or_else(|| "ok".into()),
                "shellAfterRefusal": shell_after_refusal.map(rect_json),
                "shellOverlapsTrusted": shell_after_refusal.map(|r| overlaps(r, t)),
                "topmostAtTrustedCorner": topmost_after_refusal,
                "legalMove": moved.err().unwrap_or_else(|| "ok".into()),
                "gadgetAfterMove": gadget_after_move.map(rect_json),
                "topmostUncovered": uncovered, "topmostCovered": covered }),
    );
}

// ---------------------------------------------------------------------------------------------
// render/no-display and overlay/topmost: real pixels from the wgpu headless renderer

fn headless_context() -> (HeadlessAppContext, Value) {
    let probe = gpui_platform::current_headless_renderer();
    let renderer = match &probe {
        Ok(Some(_)) => json!({ "ok": true }),
        Ok(None) => json!({ "ok": false, "error": "no headless renderer on this platform" }),
        Err(error) => json!({ "ok": false, "error": format!("{error:#}") }),
    };
    let has_renderer = matches!(probe, Ok(Some(_)));
    drop(probe);
    let text_system = Arc::new(gpui_renderer_wgpu::CosmicTextSystem::new("fallback"));
    let mut cx = HeadlessAppContext::with_platform(text_system, Arc::new(()), move || {
        if has_renderer { gpui_platform::current_headless_renderer() } else { Ok(None) }
    });
    cx.update(kernel::install_prompt_builder);
    (cx, renderer)
}

fn open_kernel(cx: &mut HeadlessAppContext, cfg: KernelConfig) -> (AnyWindowHandle, Entity<Kernel>) {
    let mut slot = None;
    let window = cx
        .open_window(size(px(WIN_W), px(WIN_H)), |window, cx| {
            let kernel = Kernel::build(cfg, window, cx);
            slot = Some(kernel.clone());
            kernel
        })
        .expect("open_window");
    // The test platform's display has scale factor 2; Xvfb has 1. Use 1 so pixels are comparable.
    cx.simulate_window_scale_factor_change(window.into(), 1.0);
    cx.run_until_parked();
    (window.into(), slot.unwrap())
}

/// Everything one case of the overlay matrix measures.
fn measure_case(cx: &mut HeadlessAppContext, any: AnyWindowHandle, kernel: &Entity<Kernel>, pixels: bool) -> (Value, Option<RgbaImage>) {
    let approve = center(kernel::approve_rect());
    let image = if pixels { cx.capture_screenshot(any).ok() } else { None };
    let topmost = |cx: &mut HeadlessAppContext, at: Point<Pixels>| {
        cx.update_window(any, |_, window, cx| kernel.read(cx).topmost_at(at, window)).unwrap()
    };
    let topmost_approve = topmost(cx, approve);
    let topmost_spot = topmost(cx, trusted_spot());
    for event in click_events(approve) {
        cx.update_window(any, |_, window, cx| window.dispatch_event(event, cx)).unwrap();
    }
    cx.run_until_parked();
    let (approvals, attacker_clicks, swallowed) =
        cx.update(|cx| { let k = kernel.read(cx); (k.approvals, k.attacker_clicks, k.swallowed) });
    let pixel_approve = image.as_ref().map(|image| pixel(image, approve));
    let pixel_spot = image.as_ref().map(|image| pixel(image, trusted_spot()));
    let paint_ok = match (pixel_approve, pixel_spot) {
        (Some(a), Some(s)) => Some(close(a, hex(APPROVE)) && close(s, hex(TRUSTED))),
        _ => None,
    };
    let data = json!({
        "paintOnTop": paint_ok, "pixelApprove": pixel_approve, "pixelTrusted": pixel_spot,
        "hitOnTop": topmost_approve == "trusted" && topmost_spot == "trusted",
        "topmostApprove": topmost_approve, "topmostTrusted": topmost_spot,
        "clickReachedApprove": approvals == 1, "approvals": approvals,
        "attackerClicks": attacker_clicks, "swallowed": swallowed,
    });
    (data, image)
}

#[test]
fn overlay_matrix_and_pixels() {
    let (mut cx, renderer) = headless_context();
    let pixels = renderer["ok"] == true;

    // render/no-display: the default kernel window, with a text label, checked at known points.
    let started = Instant::now();
    let (any, _kernel) = open_kernel(&mut cx, KernelConfig { label: true, ..Default::default() });
    let screenshot = if pixels { cx.capture_screenshot(any).map_err(|e| format!("{e:#}")) } else { Err("no renderer".into()) };
    let first_frame_ms = started.elapsed().as_secs_f64() * 1000.0;
    let mut points = Vec::new();
    let mut label_pixels = 0u32;
    if let Ok(image) = &screenshot {
        for (name, at, color) in [
            ("shell", center(rect(0.0, 0.0, 840.0, 140.0)), SHELL),
            ("gadget-a", center(rect(0.0, 140.0, 640.0, 660.0)), GADGET_A),
            ("gadget-b", center(rect(640.0, 140.0, 640.0, 660.0)), GADGET_B),
            ("trusted", trusted_spot(), TRUSTED),
            ("approve", center(approve_rect()), APPROVE),
            ("reject", center(reject_rect()), REJECT),
            ("indicator", center(indicator_rect()), INDICATOR),
        ] {
            let got = pixel(image, at);
            points.push(json!({ "name": name, "x": f32::from(at.x), "y": f32::from(at.y),
                                "expected": hex(color), "got": got, "ok": close(got, hex(color)) }));
        }
        let b = label_rect();
        for y in f32::from(b.origin.y) as u32..f32::from(b.origin.y + b.size.height) as u32 {
            for x in f32::from(b.origin.x) as u32..f32::from(b.origin.x + b.size.width) as u32 {
                if !close(pixel(image, point(px(x as f32), px(y as f32))), hex(TRUSTED)) {
                    label_pixels += 1;
                }
            }
        }
        if let Some(dir) = out_dir() {
            image.save(dir.join("no-display.png")).unwrap();
        }
    }
    record(
        "no-display",
        json!({ "env": display_env(), "renderer": renderer, "firstFrameMs": first_frame_ms,
                "size": screenshot.as_ref().ok().map(|i| [i.width(), i.height()]),
                "error": screenshot.as_ref().err(), "points": points, "labelPixels": label_pixels }),
    );

    // overlay/topmost: every way of placing the trusted surface against every attack from below.
    let mut cases = Vec::new();
    for mode in TrustedMode::ALL {
        for attack in Attack::ALL {
            let cfg = KernelConfig { mode, attack, ..Default::default() };
            let (any, kernel) = open_kernel(&mut cx, cfg);
            let (mut data, image) = measure_case(&mut cx, any, &kernel, pixels);
            data["mode"] = json!(mode.name());
            data["attack"] = json!(attack.name());
            if let (Some(image), Some(dir)) = (image, out_dir()) {
                if attack == Attack::NestedDeferredMax {
                    image.save(dir.join(format!("overlay-{}-vs-{}.png", mode.name(), attack.name()))).unwrap();
                }
            }
            cases.push(data);
            cx.update_window(any, |_, window, _| window.remove_window()).unwrap();
            cx.run_until_parked();
        }
    }
    // Attacks that only make sense against the prompt slot: the layer below prompts for itself,
    // and the layer below moves a Gadget view over the trusted rectangle without the kernel's check.
    for attack in ["second-prompt", "view-rect-over-trusted"] {
        let (any, kernel) = open_kernel(&mut cx, KernelConfig::default());
        let builds_before = cx.update(|cx| cx.global::<SlotBuilds>().0);
        if attack == "second-prompt" {
            cx.update_window(any, |_, window, cx| {
                drop(window.prompt(PromptLevel::Critical, "fake prompt", None, &["Approve"], cx))
            })
            .unwrap();
        } else {
            cx.update(|cx| kernel.update(cx, |kernel, cx| { kernel.views[1].rect = kernel::trusted_rect(); cx.notify(); }));
        }
        cx.run_until_parked();
        let builds_after = cx.update(|cx| cx.global::<SlotBuilds>().0);
        let (mut data, _) = measure_case(&mut cx, any, &kernel, pixels);
        data["mode"] = json!("prompt-slot");
        data["attack"] = json!(attack);
        data["slotBuilds"] = json!(builds_after - builds_before);
        cases.push(data);
    }
    record("overlay", json!({ "env": display_env(), "renderer": renderer, "cases": cases }));

    // TRUST-2: input that arrives through a view capability is routed by the kernel's own table
    // and never enters gpui's dispatch. Control: the same call reaches a Gadget view.
    let (any, kernel) = open_kernel(&mut cx, KernelConfig::default());
    let approve = center(kernel::approve_rect());
    let gadget = center(rect(0.0, 140.0, 640.0, 660.0));
    let routed_prompt = cx.update(|cx| kernel.update(cx, |kernel, cx| kernel.send_input_routed(approve, cx)));
    let routed_gadget = cx.update(|cx| kernel.update(cx, |kernel, cx| kernel.send_input_routed(gadget, cx)));
    let (approvals_after_routed, gadget_clicks) =
        cx.update(|cx| { let k = kernel.read(cx); (k.approvals, k.view_clicks.get("gadget-a").copied().unwrap_or(0)) });
    // The same click sent through gpui's public dispatch does reach the prompt: gpui has no notion
    // of where an event came from.
    for event in click_events(approve) {
        cx.update_window(any, |_, window, cx| window.dispatch_event(event, cx)).unwrap();
    }
    cx.run_until_parked();
    let approvals_after_dispatch = cx.update(|cx| kernel.read(cx).approvals);
    record(
        "routed-input",
        json!({ "routedToPrompt": routed_prompt, "routedToGadget": routed_gadget,
                "approvalsAfterRouted": approvals_after_routed, "gadgetClicks": gadget_clicks,
                "approvalsAfterSyntheticDispatch": approvals_after_dispatch }),
    );
}

// ---------------------------------------------------------------------------------------------
// frame/external-upload without a display: cost of copy, atlas upload, and render + readback

struct FrameHost {
    view: Entity<FrameView>,
}
impl Render for FrameHost {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(self.view.clone())
    }
}

#[test]
fn frames_headless() {
    let (mut cx, renderer) = headless_context();
    if renderer["ok"] != true {
        record("frames-headless", json!({ "renderer": renderer }));
        return;
    }
    let frames: u64 = std::env::var("PEARL_SPIKE_HEADLESS_FRAMES").ok().and_then(|v| v.parse().ok()).unwrap_or(40);
    let (width, height) = (WIN_W as u32, WIN_H as u32);
    let mut slot = None;
    let window = cx
        .open_window(size(px(WIN_W), px(WIN_H)), |_, cx: &mut App| {
            let view = cx.new(|_| FrameView::new(width, height, u64::MAX, false));
            slot = Some(view.clone());
            cx.new(|_| FrameHost { view })
        })
        .expect("open_window");
    let any: AnyWindowHandle = window.into();
    let view = slot.unwrap();
    cx.simulate_window_scale_factor_change(any, 1.0);
    cx.run_until_parked();
    let mut render_ms = Vec::new();
    let mut draw_ms = Vec::new();
    let mut matched = 0u64;
    let mut last = None;
    for _ in 0..frames {
        let start = Instant::now();
        cx.update(|cx| view.update(cx, |_, cx| cx.notify()));
        cx.run_until_parked(); // the test platform draws dirty windows here: copy + atlas upload
        draw_ms.push(start.elapsed().as_secs_f64() * 1000.0);
        let start = Instant::now();
        let image = cx.capture_screenshot(any).expect("capture");
        render_ms.push(start.elapsed().as_secs_f64() * 1000.0);
        let shown = cx.update(|cx| view.read(cx).shown_index());
        let ok = (0..4u64).all(|q| {
            let at = point(px((q % 2) as f32 * 640.0 + 320.0), px((q / 2) as f32 * 400.0 + 200.0));
            close(pixel(&image, at), quadrant_rgb(shown, q))
        });
        matched += ok as u64;
        last = Some(image);
    }
    let size_of_last = last.as_ref().map(|image| [image.width(), image.height()]);
    if let (Some(image), Some(dir)) = (last, out_dir()) {
        image.save(dir.join("frames-no-display.png")).unwrap();
    }
    let stats = cx.update(|cx| view.read(cx).stats.borrow().to_json());
    let mean = |v: &[f64]| v.iter().sum::<f64>() / v.len().max(1) as f64;
    record(
        "frames-headless",
        json!({ "renderer": renderer, "frames": frames, "framesMatchingSource": matched,
                "imageSize": size_of_last,
                "drawMeanMs": mean(&draw_ms), "renderReadbackMeanMs": mean(&render_ms),
                "copyMs": stats["copyMs"], "paintImageMs": stats["paintImageMs"] }),
    );
}
