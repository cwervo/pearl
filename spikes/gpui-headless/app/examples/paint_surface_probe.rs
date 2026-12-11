//! Compile probe, expected to FAIL on Linux: `Window::paint_surface` (gpui's only external-surface
//! primitive) exists on macOS and iOS only. run.mjs builds this example and records the error.
fn main() {
    let _ = gpui::Window::paint_surface;
}
