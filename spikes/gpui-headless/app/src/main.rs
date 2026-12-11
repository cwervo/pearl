//! pearl-gpui-spike <kernel|headless|frames> [options]
//!
//!   kernel    A 1280x800 window at (0,0) with Gadget view rectangles and the trusted surface.
//!             --mode plain|deferred-max|prompt-slot   --attack none|overlap|...   --label
//!   headless  The same window on gpui's production headless platform (no display server).
//!   frames    A window that shows an externally produced 1280x800 BGRA frame, a new one per
//!             frame.  --frames N   --static
//!
//! Prints one JSON object per line on stdout and reads commands, one per line, on stdin:
//!   snapshot | set-bounds <id> <x> <y> <w> <h> | send-input <x> <y> | dispatch-click <x> <y> |
//!   popup | quit.   Closing stdin quits.

use gpui::{
    AnyWindowHandle, App, AppContext as _, AsyncApp, Bounds, Context, IntoElement, Modifiers,
    MouseButton, MouseDownEvent, MouseUpEvent, Pixels, PlatformInput, Render, Window,
    WindowBounds, WindowKind, WindowOptions, div, point, prelude::*, px, rgb,
};
use pearl_gpui_spike::{
    frames::FrameView,
    kernel::{self, Attack, Kernel, KernelConfig, TrustedMode},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::{BufRead, Write},
    rc::Rc,
    sync::{Arc, Mutex},
    time::Duration,
};

type Queue = Arc<Mutex<VecDeque<String>>>;

fn emit(value: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}
fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}
fn flag(name: &str) -> bool {
    std::env::args().any(|a| a == name)
}
fn stdin_queue() -> Queue {
    let queue = Queue::default();
    let writer = queue.clone();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            writer.lock().unwrap().push_back(line);
        }
        writer.lock().unwrap().push_back("quit".into());
    });
    queue
}
fn window_options(bounds: Bounds<Pixels>, kind: WindowKind) -> WindowOptions {
    WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        titlebar: None,
        kind,
        ..Default::default()
    }
}
fn gpu_json(window: &Window) -> Value {
    match window.gpu_specs() {
        Some(gpu) => json!({ "software": gpu.is_software_emulated, "device": gpu.device_name,
                             "driver": gpu.driver_name, "driverInfo": gpu.driver_info }),
        None => Value::Null,
    }
}
fn click_events(x: f32, y: f32) -> [PlatformInput; 2] {
    let position = point(px(x), px(y));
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

/// A second top-level window in the attacker's colour, placed over the trusted surface.
struct Popup;
impl Render for Popup {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .size_full()
            .bg(rgb(kernel::ATTACKER))
            .on_mouse_down(MouseButton::Left, |_, _, _| emit(json!({ "event": "popup-click" })))
    }
}

async fn kernel_session(
    cfg: KernelConfig,
    headless: bool,
    queue: Queue,
    cx: &mut AsyncApp,
) -> anyhow::Result<()> {
    let bounds = kernel::rect(0.0, 0.0, kernel::WIN_W, kernel::WIN_H);
    let open = cx.update(|cx| {
        cx.open_window(window_options(bounds, WindowKind::Normal), move |window, cx| {
            Kernel::build(cfg, window, cx)
        })
    });
    let handle = open.await?;
    let any: AnyWindowHandle = handle.into();
    handle.update(cx, |kernel, _, _| kernel.on_event = Some(Rc::new(emit)))?;

    let executor = cx.background_executor().clone();
    let mut painted = false;
    let mut explicit_draws = 0;
    for _ in 0..200 {
        painted = handle.update(cx, |kernel, _, _| kernel.trusted_rect().is_some())?;
        if painted {
            break;
        }
        if headless {
            // The headless platform never asks for a frame; the host has to draw.
            cx.update_window(any, |_, window, cx| window.draw(cx).clear(cx))?;
            explicit_draws += 1;
        } else {
            executor.timer(Duration::from_millis(50)).await;
        }
    }
    let native_view = cx.update_window(any, |_, window, cx| {
        // The pointer is never dereferenced on Linux: no window type there attaches native views.
        match unsafe { gpui::NativeView::new(std::ptr::NonNull::dangling(), window, cx) } {
            Ok(_) => "attached".to_string(),
            Err(error) => format!("{error:#}"),
        }
    })?;
    let ready = handle.update(cx, |kernel, window, cx| {
        json!({ "event": "ready", "painted": painted, "headless": headless,
                "explicitDraws": explicit_draws, "compositor": cx.compositor_name(),
                "scale": window.scale_factor(), "gpu": gpu_json(window),
                "nativeView": native_view, "snapshot": kernel.snapshot(window) })
    })?;
    emit(ready);

    loop {
        executor.timer(Duration::from_millis(20)).await;
        let commands: Vec<String> = queue.lock().unwrap().drain(..).collect();
        for command in commands {
            let words: Vec<&str> = command.split_whitespace().collect();
            let number = |ix: usize| words.get(ix).and_then(|w| w.parse::<f32>().ok()).unwrap_or(0.0);
            match words.first().copied() {
                Some("quit") => return Ok(()),
                Some("snapshot") => {
                    if headless {
                        cx.update_window(any, |_, window, cx| window.draw(cx).clear(cx))?;
                    }
                    let snapshot = handle.update(cx, |kernel, window, _| kernel.snapshot(window))?;
                    emit(json!({ "event": "snapshot", "snapshot": snapshot }));
                }
                Some("set-bounds") => {
                    let id = words.get(1).copied().unwrap_or("").to_string();
                    let new = kernel::rect(number(2), number(3), number(4), number(5));
                    let result = handle.update(cx, |kernel, _, cx| kernel.set_bounds(&id, new, cx))?;
                    emit(json!({ "event": "set-bounds", "id": id,
                                 "result": result.err().unwrap_or_else(|| "ok".into()) }));
                }
                Some("send-input") => {
                    let position = point(px(number(1)), px(number(2)));
                    let result = handle.update(cx, |kernel, _, cx| kernel.send_input_routed(position, cx))?;
                    emit(json!({ "event": "send-input", "result": result }));
                }
                Some("dispatch-click") => {
                    // A synthetic click through gpui's own event dispatch, as host code could send.
                    for event in click_events(number(1), number(2)) {
                        cx.update_window(any, |_, window, cx| window.dispatch_event(event, cx))?;
                    }
                    emit(json!({ "event": "dispatch-click" }));
                }
                Some("popup") => {
                    let open = cx.update(|cx| {
                        cx.open_window(
                            window_options(kernel::trusted_rect(), WindowKind::PopUp),
                            |_, cx| cx.new(|_| Popup),
                        )
                    });
                    let result = open.await;
                    emit(json!({ "event": "popup-open", "ok": result.is_ok(),
                                 "error": result.err().map(|error| format!("{error:#}")) }));
                }
                _ => emit(json!({ "event": "error", "error": format!("unknown command: {command}") })),
            }
        }
    }
}

fn run_kernel(headless: bool) {
    let cfg = KernelConfig {
        mode: arg("--mode").map(|m| TrustedMode::parse(&m).expect("--mode")).unwrap_or(TrustedMode::PromptSlot),
        attack: arg("--attack").map(|a| Attack::parse(&a).expect("--attack")).unwrap_or(Attack::None),
        prompt: !flag("--no-prompt"),
        indicator: true,
        label: flag("--label"),
    };
    let queue = stdin_queue();
    let app = if headless { gpui_platform::headless() } else { gpui_platform::application() };
    app.run(move |cx: &mut App| {
        kernel::install_prompt_builder(cx);
        cx.spawn(async move |cx: &mut AsyncApp| {
            if let Err(error) = kernel_session(cfg, headless, queue, cx).await {
                emit(json!({ "event": "error", "error": format!("{error:#}") }));
            }
            cx.update(|cx| cx.quit());
        })
        .detach();
    });
}

fn run_frames() {
    let frames: u64 = arg("--frames").and_then(|v| v.parse().ok()).unwrap_or(300);
    let static_image = flag("--static");
    let (width, height) = (kernel::WIN_W as u32, kernel::WIN_H as u32);
    let queue = stdin_queue();
    gpui_platform::application().run(move |cx: &mut App| {
        cx.spawn(async move |cx: &mut AsyncApp| {
            let bounds = kernel::rect(0.0, 0.0, kernel::WIN_W, kernel::WIN_H);
            let open = cx.update(|cx| {
                cx.open_window(window_options(bounds, WindowKind::Normal), move |window, cx| {
                    let gpu = gpu_json(window);
                    cx.new(|_| {
                        let mut view = FrameView::new(width, height, frames, static_image);
                        view.on_done = Some(Box::new(move |stats, shown| {
                            emit(json!({ "event": "frames-done", "shownIndex": shown,
                                         "static": static_image, "gpu": gpu,
                                         "stats": stats.to_json() }))
                        }));
                        view
                    })
                })
            });
            if let Err(error) = open.await {
                emit(json!({ "event": "error", "error": format!("{error:#}") }));
            } else {
                let executor = cx.background_executor().clone();
                'outer: loop {
                    executor.timer(Duration::from_millis(20)).await;
                    for command in queue.lock().unwrap().drain(..) {
                        if command.trim() == "quit" {
                            break 'outer;
                        }
                    }
                }
            }
            cx.update(|cx| cx.quit());
        })
        .detach();
    });
}

fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("kernel") => run_kernel(false),
        Some("headless") => run_kernel(true),
        Some("frames") => run_frames(),
        _ => {
            eprintln!("usage: pearl-gpui-spike <kernel|headless|frames> [options]");
            std::process::exit(2);
        }
    }
}
