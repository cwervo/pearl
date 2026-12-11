use cef::*;
use std::sync::{Arc, Mutex};

wrap_render_handler! {
    struct OsrRender { frames: Arc<Mutex<u32>> }
    impl RenderHandler {
        fn view_rect(&self, _browser: Option<&mut Browser>, rect: Option<&mut Rect>) {
            if let Some(r) = rect { r.x = 0; r.y = 0; r.width = 800; r.height = 600; }
        }
        fn on_paint(&self, _browser: Option<&mut Browser>, _type_: PaintElementType, _dirty: Option<&[Rect]>, _buffer: *const u8, width: ::std::os::raw::c_int, height: ::std::os::raw::c_int) {
            let mut f = self.frames.lock().unwrap();
            *f += 1;
            eprintln!("on_paint #{} {}x{}", *f, width, height);
            if *f == 3 { quit_message_loop(); }
        }
    }
}

wrap_client! {
    struct HostClient { render: RenderHandler }
    impl Client {
        fn render_handler(&self) -> Option<RenderHandler> { Some(self.render.clone()) }
    }
}

wrap_browser_process_handler! {
    struct Bph { client: Client }
    impl BrowserProcessHandler {
        fn on_context_initialized(&self) {
            eprintln!("context initialized");
            let wi = WindowInfo::default().set_as_windowless(0);
            let bs = BrowserSettings { windowless_frame_rate: 60, ..Default::default() };
            let url = CefString::from("data:text/html,<h1>hello</h1>");
            let mut client = self.client.clone();
            let ok = browser_host_create_browser(Some(&wi), Some(&mut client), Some(&url), Some(&bs), None, None);
            eprintln!("create_browser -> {ok}");
        }
    }
}

wrap_app! {
    struct HostApp { bph: Option<BrowserProcessHandler> }
    impl App {
        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> { self.bph.clone() }
    }
}

fn main() {
    let _ = api_hash(sys::CEF_API_VERSION_LAST, 0);
    let args = cef::args::Args::new();
    let is_sub = std::env::args().any(|a| a.starts_with("--type="));
    if is_sub {
        let mut app = HostApp::new(None);
        let code = execute_process(Some(args.as_main_args()), Some(&mut app), std::ptr::null_mut());
        std::process::exit(code);
    }
    let frames = Arc::new(Mutex::new(0u32));
    let client = HostClient::new(OsrRender::new(frames.clone()));
    let mut app = HostApp::new(Some(Bph::new(client)));
    let settings = Settings {
        windowless_rendering_enabled: 1,
        no_sandbox: 1,
        root_cache_path: CefString::from(std::env::var("PEARL_CACHE").unwrap_or("/tmp/pearl-cef-cache".into()).as_str()),
        ..Default::default()
    };
    let ok = initialize(Some(args.as_main_args()), Some(&settings), Some(&mut app), std::ptr::null_mut());
    eprintln!("initialize -> {ok}");
    if ok != 1 { std::process::exit(2); }
    run_message_loop();
    shutdown();
    eprintln!("frames={}", frames.lock().unwrap());
}
