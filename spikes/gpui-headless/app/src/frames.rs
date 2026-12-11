//! Displays externally produced BGRA frames, a new one every frame. This stands in for CEF
//! offscreen rendering, where `OnPaint` hands the host a BGRA buffer that is only valid during the
//! callback.
//!
//! gpui 0.3.0 has one public way to show such a frame on Linux: wrap the bytes in a `RenderImage`
//! and paint it, which uploads it into the sprite atlas. `Window::paint_surface` and `NativeView`
//! are macOS-only.

use gpui::{
    Bounds, Context, Corners, IntoElement, Pixels, Render, RenderImage, Window, canvas, div,
    prelude::*, px, rgb,
};
use image::{Frame, RgbaImage};
use serde_json::{Value, json};
use smallvec::SmallVec;
use std::{
    cell::RefCell,
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant},
};

/// The colour of quadrant `quadrant` (0..4, row-major) of frame `index`, as [r, g, b].
/// The orchestrator computes the same formula to check a screenshot against a frame index.
pub fn quadrant_rgb(index: u64, quadrant: u64) -> [u8; 3] {
    [
        ((index * 7 + quadrant * 60 + 20) % 256) as u8,
        ((index * 13 + quadrant * 90 + 40) % 256) as u8,
        ((index * 29 + quadrant * 30 + 60) % 256) as u8,
    ]
}

/// Produces frames the way an external renderer would: into its own reusable buffer.
pub struct FrameSource {
    pub width: u32,
    pub height: u32,
    pub index: u64,
    buffer: Vec<u8>,
}
impl FrameSource {
    pub fn new(width: u32, height: u32) -> Self {
        Self { width, height, index: 0, buffer: vec![0; (width * height * 4) as usize] }
    }
    /// Fills the buffer with frame `self.index` in BGRA byte order and returns it.
    pub fn produce(&mut self) -> &[u8] {
        let (w, h) = (self.width as usize, self.height as usize);
        for q in 0..4u64 {
            let [r, g, b] = quadrant_rgb(self.index, q);
            let pixel = [b, g, r, 255];
            let (x0, y0) = ((q as usize % 2) * w / 2, (q as usize / 2) * h / 2);
            for y in y0..y0 + h / 2 {
                let row = &mut self.buffer[(y * w + x0) * 4..(y * w + x0 + w / 2) * 4];
                for chunk in row.chunks_exact_mut(4) {
                    chunk.copy_from_slice(&pixel);
                }
            }
        }
        &self.buffer
    }
}

/// Copies an external BGRA buffer into a gpui image. This is the copy the host cannot avoid.
pub fn render_image_from_bgra(bytes: &[u8], width: u32, height: u32) -> Arc<RenderImage> {
    let image = RgbaImage::from_raw(width, height, bytes.to_vec()).expect("buffer size matches");
    Arc::new(RenderImage::new(SmallVec::from_elem(Frame::new(image), 1)))
}

#[derive(Default)]
pub struct FrameStats {
    pub produced: u64,
    pub copy: Vec<Duration>,
    pub paint_image: Vec<Duration>,
    pub render_at: Vec<Instant>,
}
fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    sorted[((sorted.len() - 1) as f64 * p).round() as usize]
}
fn summary_ms(durations: &[Duration]) -> Value {
    let mut ms: Vec<f64> = durations.iter().map(|d| d.as_secs_f64() * 1000.0).collect();
    ms.sort_by(|a, b| a.total_cmp(b));
    let mean = if ms.is_empty() { 0.0 } else { ms.iter().sum::<f64>() / ms.len() as f64 };
    json!({ "n": ms.len(), "mean": mean, "p50": percentile(&ms, 0.5), "p95": percentile(&ms, 0.95),
            "max": ms.last().copied().unwrap_or(0.0) })
}
impl FrameStats {
    pub fn to_json(&self) -> Value {
        let intervals: Vec<Duration> =
            self.render_at.windows(2).map(|pair| pair[1] - pair[0]).collect();
        let elapsed = match (self.render_at.first(), self.render_at.last()) {
            (Some(first), Some(last)) => (*last - *first).as_secs_f64(),
            _ => 0.0,
        };
        let fps = if elapsed > 0.0 { intervals.len() as f64 / elapsed } else { 0.0 };
        json!({
            "frames": self.produced,
            "elapsedSeconds": elapsed,
            "fps": fps,
            "copyMs": summary_ms(&self.copy),
            "paintImageMs": summary_ms(&self.paint_image),
            "frameIntervalMs": summary_ms(&intervals),
        })
    }
}

pub struct FrameView {
    pub source: FrameSource,
    pub current: Option<Arc<RenderImage>>,
    /// Frames still to produce. When it reaches zero the last frame stays on screen.
    pub remaining: u64,
    /// With `true` the first frame is uploaded once and repainted, the baseline without uploads.
    pub static_image: bool,
    pub stats: Rc<RefCell<FrameStats>>,
    pub on_done: Option<Box<dyn FnOnce(&FrameStats, u64)>>,
}

impl FrameView {
    pub fn new(width: u32, height: u32, frames: u64, static_image: bool) -> Self {
        Self {
            source: FrameSource::new(width, height),
            current: None,
            remaining: frames,
            static_image,
            stats: Default::default(),
            on_done: None,
        }
    }

    /// Produces the next external frame and swaps it in. Returns false when no frames remain.
    pub fn advance(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.remaining == 0 {
            return false;
        }
        self.remaining -= 1;
        if !(self.static_image && self.current.is_some()) {
            let (width, height) = (self.source.width, self.source.height);
            let bytes = self.source.produce();
            let start = Instant::now();
            let image = render_image_from_bgra(bytes, width, height);
            self.stats.borrow_mut().copy.push(start.elapsed());
            if let Some(old) = self.current.replace(image) {
                // Without this the atlas keeps every frame's texture.
                cx.drop_image(old, Some(window));
            }
            self.source.index += 1;
        }
        self.stats.borrow_mut().produced += 1;
        true
    }

    /// The index of the frame now on screen.
    pub fn shown_index(&self) -> u64 {
        self.source.index.saturating_sub(1)
    }
}

impl Render for FrameView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.stats.borrow_mut().render_at.push(Instant::now());
        if self.advance(window, cx) {
            window.request_animation_frame();
        } else if let Some(on_done) = self.on_done.take() {
            on_done(&self.stats.borrow(), self.shown_index());
        }
        let image = self.current.clone();
        let stats = self.stats.clone();
        let (width, height) = (self.source.width as f32, self.source.height as f32);
        div().size_full().bg(rgb(0x000000)).child(
            canvas(
                |_, _, _| {},
                move |bounds: Bounds<Pixels>, _, window, _| {
                    let Some(image) = image else { return };
                    let target = Bounds::new(bounds.origin, gpui::size(px(width), px(height)));
                    let start = Instant::now();
                    window
                        .paint_image(target, target, Corners::default(), image, 0, false)
                        .expect("paint_image");
                    stats.borrow_mut().paint_image.push(start.elapsed());
                },
            )
            .size_full(),
        )
    }
}
