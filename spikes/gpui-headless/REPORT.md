# gpui-headless

Written by the session that ran the spike, from the spike agent's final report: the agent was not allowed to write this file itself. A sceptical verification pass has NOT run yet, so treat these findings as unverified. `results/local.json` holds the measured outcomes.

## Answer

Yes for testability: gpui 0.3.0 renders correctly under Xvfb with software Vulkan (7/7 pixel points, real XTEST clicks) and also paints real pixels with no display server at all under cargo test. The weak spots are for a web-compositing kernel: no zero-copy, external-texture or native child-view path on Linux (CPU copy plus atlas upload, 2.65 ms per 1280x800 frame), and a trusted surface that is only guaranteed inside one window.

Probes: pass 17, fail 6, partial 0, unverifiable 1, skipped 0, error 0

## Findings

- render/xvfb-software-vulkan PASS: the release binary on Xvfb (1280x800x24, no window manager) uses gpui's X11 backend with adapter 'llvmpipe (LLVM 20.1.2, 256 bits)', Mesa 25.2.8, software=true. 7/7 known colour points are correct in Xvfb's framebuffer file, 961 text pixels, correct pixels 0.35 s after launch. PNG xvfb-kernel.png lands in $OUT_DIR.
- render/no-display PASS (real pixels, no display server): HeadlessAppContext::with_platform(CosmicTextSystem, assets, || gpui_platform::current_headless_renderer()) gives a WgpuHeadlessRenderer on lavapipe. Under cargo test with DISPLAY and WAYLAND_DISPLAY empty it rendered the kernel window to a 1280x800 RGBA image: 7/7 points, 886 text pixels, render plus readback 13.7 ms per frame. It needs the cargo feature test-support on gpui and gpui_platform.
- Three no-display levels exist. Plain #[gpui::test] TestAppContext does layout, hit test and input but no pixels ('render_to_image not available: no HeadlessRenderer configured'). HeadlessAppContext with the wgpu renderer adds real pixels. gpui_platform::headless() in a normal build does layout, hit test and dispatched input but no pixels (HeadlessWindow::draw is empty).
- test/simulated-input PASS with no display: VisualTestContext::simulate_click and simulate_keystrokes changed view state (clicks=1, typed 'abc', submitted). Control: a click elsewhere was not counted. The 4 tests run in about 9 s.
- test/bounds PASS as host code: gpui has no public Window::hit_test(point), and VisualTestContext::debug_bounds works in debug builds only. The spike records the Hitbox of every rectangle at prepaint: Hitbox.bounds gives trusted.rect and views.rectOf, Hitbox::is_hovered_at(point, window) gives views.topmostAt. Control: a point uncovered by a move stops reporting the view.
- overlay/topmost (TRUST-1) PASS for one mechanism only. gpui has no z-index: order is tree order, then deferred() by priority, then the window's prompt slot. In 17 cases with pixels, hit test and a click each: trusted surface as last child is beaten by deferred(); as deferred(usize::MAX) it is beaten by a nested deferred(usize::MAX); in the prompt slot (kernel-owned App::set_prompt_builder plus window.prompt) nothing tried beat it, including a second window.prompt call and a view rectangle forced over it. Confirmed through the real X11 renderer with XTEST clicks (overlay/xvfb-attack, with control).
- Prompt-slot caveats, from reading Window::draw_roots and PromptHandle::with_view rather than from probes: one slot per window, installing it moves keyboard focus to the slot view, and tooltips and drag previews are not painted while it is occupied. Focus and IME behaviour were not explored.
- TRUST-1 FAIL across windows (overlay/second-window): a second top-level window (WindowKind::PopUp) from the same process covered the trusted surface on screen (#ff00ff) and took the click. Window stacking belongs to X11 or the compositor, so the kernel must own every window. Inference, not measured: a windowed CEF browser or CEF popup would sit above gpui's surface, so offscreen rendering is the only mode where the kernel controls the order.
- gpui has no notion of trusted input. input/synthetic-dispatch-kept-out FAIL: a click through the public Window::dispatch_event approved the prompt. overlay/click-not-swallowed FAIL: a capture-phase on_mouse_event listener calling stop_propagation kept a click from the prompt (approvals 0), though it could not redirect it. TRUST-2 therefore rests on host code: trust-2/routed-input PASS (kernel routes capability input by its own rectangle table; control reaches a Gadget view) and trust-1/set-bounds-refused PASS.
- input/os-level-click (TRUST-3) PASS on X11: xdotool click on approve gave approvals=1, on reject rejections=1. Control: a click on a Gadget view approved nothing.
- frame/external-upload PASS: 300 fresh 1280x800 BGRA frames cost 1.70 ms copy into a RenderImage plus 0.95 ms Window::paint_image including atlas upload (p95 2.2 ms), 2.65 ms per frame on the UI thread. gpui takes BGRA bytes as is; the last frame on screen matched its source in 4/4 quadrants.
- frame/zero-copy-path FAIL: Window::paint_surface does not compile on Linux (error[E0599]; defined under cfg(any(target_os = "macos", target_os = "ios"))). 0 texture-import identifiers in 129 source files of gpui, gpui_renderer_wgpu and gpui_platform_linux. NativeView::new returns 'this platform cannot show native views' on X11 and Wayland. Zero-copy CEF frames would need a patch to gpui_renderer_wgpu.
- frame/software-frame-rate FAIL: 20.9 fps at 1280x800 on lavapipe under Xvfb, frame interval p50 48.0 ms. A static, already-uploaded image repaints at 21.8 fps, so the limit is the software present path, not the upload. Fine for conformance tests, not a performance number.
- Build (local, COLD=1, 3 cargo jobs, shared 4-core box): cold debug 211.7 s for 440 crates; cold release 490.1 s; rebuild after a one-constant change in the view 4.1 s and 3.1 s against the 60 s BUILD-2 budget (control: the rebuilt binary reports the new constant); no-op 0.4 s; test build 79.3 s more (gpui recompiled with test-support, 52 crates). Debug binary 594 MB with full debuginfo, release 39.5 MB, 28.9 MB stripped.
- Dependencies: gpui =0.3.0 (default features) plus gpui_platform =0.3.0 with features x11 and wayland; the app starts with gpui_platform::application(). 440 crates in the Linux graph, 12 of them gpui*, wgpu 31.0.1. apt to build: build-essential pkg-config libxcb1-dev libxkbcommon-dev libxkbcommon-x11-dev. To run: libvulkan1 mesa-vulkan-drivers xvfb xdotool. Built with rustc 1.100.1; highest declared rust-version in the graph is 1.95.0 (oo7), older toolchains untested.
- Wayland (optional): render/wayland-sway-headless PASS (sway on the wlroots headless backend with pixman, grim screenshot 7/7 points). weston --backend=headless FAIL with a panic. OS-level input on headless Wayland is unverifiable. render/two-windows PASS under Xvfb.

## Blockers

- weston headless: panic 'Wayland compositor does not provide wl_seat' at gpui_platform_linux-0.3.0/src/linux/platform.rs:380:45 in LinuxPlatform::connect_initially (weston 13.0.0). gpui's Wayland client requires a seat; use sway headless.
- Zero-copy frames on Linux: "error[E0599]: no associated function or constant named `paint_surface` found for struct `gpui::Window`". No dmabuf or wgpu texture import API in gpui 0.3.0, gpui_renderer_wgpu 0.3.0 or gpui_platform_linux 0.3.0.
- Native child views on Linux: NativeView::new returns 'this platform cannot show native views' (PlatformWindow::attach_native_view defaults to None; only macOS implements it).
- OS-level input on headless Wayland: sway's headless seat reports capabilities 0. 'swaymsg seat seat0 cursor press button1' and 'wlrctl pointer click left' both exited 0 and produced no event in the app. Stopped after three attempts; outcome unverifiable, since nothing shows the injection reaches any client.
- Software rendering reaches only about 21 fps at 1280x800 under Xvfb with lavapipe, whatever is drawn.

## Surprises

- gpui 0.3.0 ships a cross-platform HeadlessAppContext and a WgpuHeadlessRenderer, so real pixels with no display server work on Linux out of the box, behind the test-support feature.
- deferred(usize::MAX) is not a top layer: a deferred element nested inside another deferred at the same priority paints and hit-tests above it. Only the window's prompt slot sits above all deferred draws.
- A rebuild after a one-constant change takes 3 to 4 s even though the debug binary is 594 MB; the cold builds are the expensive part (212 s debug, 490 s release).
- The frame interval under Xvfb with lavapipe is locked at 48.0 ms (three 16 ms timer ticks) for a static image and for a new 4 MB frame alike; the upload itself is only 2.65 ms.
- weston's headless backend cannot host gpui at all (no wl_seat, panic), while headless sway with the pixman renderer works and grim can screenshot it.
- The test platform reports scale factor 2, so the first screenshots came out 2560x1600 and every pixel check missed until the scale was set to 1.
- The binary links only libxcb, libxkbcommon and libxkbcommon-x11 beyond libc; Vulkan is loaded at run time.

## Not done

- OS-level click on Wayland: attempted three ways, not achieved; recorded as unverifiable. X11 XTEST is the verified path.
- CEF was not linked: frames are synthetic BGRA buffers, and the claim that a windowed CEF child window would sit above gpui's surface is inferred from the second-window probe, not measured.
- Keyboard focus and IME behaviour while the prompt slot is permanently occupied.
- Why a lavapipe frame under Xvfb takes two to three 16 ms timer ticks when render plus readback takes 13.7 ms headless.
- Whether a rustc older than 1.100.1 builds gpui 0.3.0 (left to the rust-stable CI entry).
- The x11-only, wayland-only, DEV_DEBUG and ubuntu-22.04 variants were not run locally; they exist only as CI matrix entries.

## How to build on this

Entry point: spikes/gpui-headless/run.sh (knobs documented at its top: RUST_TOOLCHAIN, APP_FEATURES, PROFILE, BUILDS, COLD, DEV_DEBUG, FRAMES, WAYLAND, SKIP_APT, CARGO_BUILD_JOBS). It calls spikes/gpui-headless/run.mjs.

Code:
- spikes/gpui-headless/app/src/kernel.rs: Kernel view, TrustedMode {Plain, DeferredMax, PromptSlot}, Attack variants, install_prompt_builder, Kernel::attach, topmost_at, rect_of, set_bounds, send_input_routed.
- spikes/gpui-headless/app/src/frames.rs: FrameView, render_image_from_bgra.
- spikes/gpui-headless/app/src/main.rs: binary with modes kernel | headless | frames. It prints JSON lines and reads stdin commands: snapshot, set-bounds, send-input, dispatch-click, popup, quit.
- spikes/gpui-headless/app/tests/headless.rs: the no-display tests. They write JSON lines to $PEARL_SPIKE_RESULTS and PNGs to $PEARL_SPIKE_OUT.
- spikes/gpui-headless/app/examples/paint_surface_probe.rs: expected compile failure.

Results: spikes/gpui-headless/results/local.json is from the COLD=1 run. I made two small script edits after it (optional apt packages installed one by one; a shorter wait bound for the frames run), then a warm default run gave identical outcomes for all 24 probes. spikes/gpui-headless/ci-matrix.json has 15 jobs.

gpui 0.3.0 API facts that differ from older docs:
- Start with gpui_platform::application().run(|cx| ...).
- App::open_window returns Task<Result<WindowHandle>>; await it inside cx.spawn(async move |cx: &mut AsyncApp| ...).
- AsyncApp::update returns the value directly.
- window.draw(cx).clear(cx) and Window::dispatch_event are public.
- gpui_platform needs feature x11 and/or wayland, or you get the headless platform only.
- Test-only APIs need features gpui/test-support and gpui_platform/test-support, plus gpui_renderer_wgpu for CosmicTextSystem.

Pitfalls:
- The test platform's display has scale factor 2; call simulate_window_scale_factor_change(window, 1.0) before comparing pixels.
- Never call window.draw or dispatch_event inside WindowHandle::update of the root view (the entity is leased); use update_window.
- Call cx.drop_image on replaced frames, or the atlas keeps every frame.
- RenderImage holds BGRA bytes in an RgbaImage container.
- The Xvfb framebuffer is read from the -fbdir XWD file, so no screenshot tool is needed.
- With no window manager the window sits at (0,0), so window coordinates equal screen coordinates.
- Locally the toolchain lives in .work/rustup (RUSTUP_HOME) and the build cache in app/target (9.7 GB).
- The incremental-build probe changes a constant through option_env!("PEARL_SPIKE_MARKER"), so the tree stays clean.

## CI

Runner needs: rustup, Node 22, passwordless sudo for apt, and crates.io plus static.rust-lang.org access. No GitHub clones are needed.

run.sh installs what is missing:
- Required, in one apt transaction: build-essential pkg-config libxcb1-dev libxkbcommon-dev libxkbcommon-x11-dev libvulkan1 mesa-vulkan-drivers xvfb xdotool.
- Optional, one by one when WAYLAND=1: weston sway grim wlrctl. A missing one only skips its probe.
- Toolchain 1.100.1 with the minimal profile into .work/rustup, unless rustup already has the requested toolchain.

On CI it defaults to COLD=1 (fresh target dir under .work, deleted at the end) and CARGO_BUILD_JOBS=nproc. It starts its own Xvfb on a free display between :90 and :140, and writes results.json after every probe, so a timed-out job still uploads data. Logs and PNGs go to $OUT_DIR. Peak disk is about 10 GB.

Durations are estimates from one local cold run (843 s in total with 3 jobs: debug 212 s, release 490 s, tests 79 s, probes about 60 s). None has been measured on a runner.
- default x3: 15 to 25 min, timeout 75.
- frames-long x3 (release build, cold test build, 3000 frames twice at about 21 fps): about 20 min, timeout 60.
- debuginfo-line-tables x2 and debuginfo-none x2 (debug build only): about 10 min, timeout 45.
- x11-only and wayland-only: as default, timeout 75. Whether gpui_platform_linux builds with only one backend is itself the question.
- rust-stable (the runner's own stable, debug only): about 10 min, timeout 75. It fails fast in the build probe if the toolchain is too old.
- u22 x2 on ubuntu-22.04 (Mesa 23 lavapipe): as default, timeout 75. The image may lack wlrctl or carry an older sway, which only skips Wayland probes.

Matrix checked with node ci/battery/plan.mjs --only gpui-headless: 15 jobs.
