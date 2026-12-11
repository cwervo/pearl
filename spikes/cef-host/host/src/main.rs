// pearl-cef-host: a windowless (offscreen) CEF host driven over stdin/stdout by run.mjs.
// One binary is both the browser process and every helper subprocess (execute_process decides).
// Protocol: one JSON object per line. Commands carry "id" and "cmd"; replies carry "re"; events carry "ev".
//
// How to embed (cef 158.1.0+158.0.7, CEF 158.0.7; the spikes cef-ext and gpui-cef-composite start here):
//   build   cef = { version = "=158.1.0", default-features = false, features = ["sandbox"] }; build.rs adds -Wl,-rpath,$ORIGIN.
//           CEF_PATH=<dir> must hold 158.0.7/cef_linux_x86_64/ (run.sh lays it out; otherwise the cef-dll-sys build script
//           downloads it). The build copies libcef.so and its resources next to the binary.
//   main    api_hash(CEF_API_VERSION_LAST, 0); Args::new(); execute_process() first and exit if it returns >= 0;
//           Settings { windowless_rendering_enabled: 1, no_sandbox, root_cache_path }; initialize; run_message_loop; shutdown.
//           on_register_custom_schemes must add "gadget" in every process, so the App is built before execute_process.
//   instance (UI thread) request_context_create_context (empty cache_path = in memory) -> wait for
//           on_request_context_initialized -> register_scheme_handler_factory("gadget", id, factory) -> set_preference
//           -> browser_host_create_browser(WindowInfo::default().set_as_windowless(0), client, url, settings, None, Some(ctx)).
//   frames  RenderHandler::view_rect gives the size; on_paint hands over a BGRA pointer on the UI thread.
//           shared_texture_enabled delivered nothing without a real GPU (see results: exp2/shared-texture/*).
//   input   host.send_mouse_move_event / send_mouse_click_event; DevTools Input.* also works in-process.
//   threads CEF objects are not Send: keep them in a thread_local on the UI thread and hop with post_task(ThreadId::UI, task).
//           Not tried here: Settings.external_message_pump with do_message_loop_work (sharing a thread with gpui's loop).
//   channel pearlSend(seq, stringOrArrayBuffer) in the page, window.pearlOnReply(seq, payload, micros) for the answer.
//   run     PEARL_CACHE=<dir> pearl-cef-host --ozone-platform=headless   (PEARL_SANDBOX=1 turns the sandbox on)
//   extensions  --load-extension=<dir> on the command line; only browsers created with no "ctx" (global context) get it.
// Traps: set_preference returns 0 silently when its error out-parameter is CefString::default(); the proxy preference
// skips loopback unless bypass_list is "<-loopback>"; window.open without a user gesture never reaches on_before_popup;
// CefResourceRequestHandler never sees WebSocket, WebTransport or WebRTC.
use cef::*;
use serde_json::{json, Value as J};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::os::raw::c_int;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}
fn emit_raw(s: &str) {
    let out = std::io::stdout();
    let mut l = out.lock();
    let _ = writeln!(l, "{s}");
    let _ = l.flush();
}
fn emit(mut v: J) {
    v["t"] = json!(now_ms());
    emit_raw(&v.to_string());
}
fn cs(s: &str) -> CefString {
    CefString::from(s)
}
fn us(s: &CefStringUserfree) -> String {
    CefString::from(s).to_string()
}
fn os(s: Option<&CefString>) -> String {
    s.map(|s| s.to_string()).unwrap_or_default()
}
fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
/// URLs a no-network instance may load: its own scheme and inert local schemes.
fn internal(url: &str) -> bool {
    ["gadget://", "data:", "blob:", "about:", "devtools:", "chrome-extension:"].iter().any(|p| url.starts_with(p))
}

// ---------------------------------------------------------------- browser-process state (UI thread only)
#[derive(Default)]
struct Paint {
    n: u64,
    accel: u64,
    changed: u64,
    w: i32,
    h: i32,
    first_ms: f64,
    last_ms: f64,
    first_nonblank_ms: f64,
    sum: u64,
    planes: i32,
    bytes: u64,
}
struct BRec {
    bid: i32,
    browser: Browser,
    _reg: Option<Registration>,
    paint: Arc<Mutex<Paint>>,
}
#[derive(Default)]
struct State {
    browsers: HashMap<String, BRec>,
    ctxs: HashMap<String, RequestContext>,
    quitting: bool,
}
thread_local! {
    static ST: RefCell<State> = RefCell::new(State::default());
    static SENT: RefCell<HashMap<i32, Instant>> = RefCell::new(HashMap::new()); // renderer process only
}
struct BCfg {
    name: String,
    id: i64,
    w: i32,
    h: i32,
    rrh: String,  // "off" | "log" | "deny": client-level CefResourceRequestHandler
    nav: bool,    // cancel outbound navigations and popups (on_before_browse / on_before_popup)
    perm: String, // "none" | "accept" | "deny": answer to on_show_permission_prompt
}
fn browser_by_name(name: &str) -> Option<Browser> {
    ST.with(|st| st.borrow().browsers.get(name).map(|r| r.browser.clone()))
}
fn ctx_by_name(name: &str) -> Option<RequestContext> {
    if name == "global" {
        return request_context_get_global_context();
    }
    ST.with(|st| st.borrow().ctxs.get(name).cloned())
}

// ---------------------------------------------------------------- gadget:// scheme
type Files = Arc<HashMap<String, (String, String)>>; // path -> (mime, body)
wrap_resource_handler! {
    struct Body { mime: String, data: Arc<Vec<u8>>, pos: Arc<AtomicUsize>, status: c_int }
    impl ResourceHandler {
        fn open(&self, _request: Option<&mut Request>, handle_request: Option<&mut c_int>, _callback: Option<&mut Callback>) -> c_int {
            if let Some(h) = handle_request { *h = 1; }
            1
        }
        fn response_headers(&self, response: Option<&mut Response>, response_length: Option<&mut i64>, _redirect_url: Option<&mut CefString>) {
            if let Some(r) = response {
                r.set_status(self.status);
                r.set_mime_type(Some(&cs(&self.mime)));
            }
            if let Some(l) = response_length { *l = self.data.len() as i64; }
        }
        fn read(&self, data_out: *mut u8, bytes_to_read: c_int, bytes_read: Option<&mut c_int>, _callback: Option<&mut ResourceReadCallback>) -> c_int {
            let pos = self.pos.load(Ordering::SeqCst);
            let n = std::cmp::min(bytes_to_read.max(0) as usize, self.data.len() - pos);
            if let Some(b) = bytes_read { *b = n as c_int; }
            if n == 0 { return 0; }
            // unsafe 1/3: CEF hands the response buffer over as a raw pointer.
            unsafe { std::ptr::copy_nonoverlapping(self.data.as_ptr().add(pos), data_out, n); }
            self.pos.store(pos + n, Ordering::SeqCst);
            1
        }
    }
}
wrap_scheme_handler_factory! {
    struct Factory { ctx: String, domain: String, files: Files }
    impl SchemeHandlerFactory {
        fn create(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _scheme_name: Option<&CefString>, request: Option<&mut Request>) -> Option<ResourceHandler> {
            let url = request.map(|r| us(&r.url())).unwrap_or_default();
            let rest = url.strip_prefix("gadget://").unwrap_or("");
            let path = rest.find('/').map(|i| &rest[i..]).unwrap_or("/");
            let path = path.split(['?', '#']).next().unwrap_or("/");
            let hit = self.files.get(path);
            emit(json!({"ev": "scheme", "ctx": self.ctx, "domain": self.domain, "url": url, "found": hit.is_some()}));
            let (status, mime, body) = match hit {
                Some((m, b)) => (200, m.clone(), b.clone()),
                None => (404, "text/plain".to_string(), "not found".to_string()),
            };
            Some(Body::new(mime, Arc::new(body.into_bytes()), Arc::new(AtomicUsize::new(0)), status))
        }
    }
}

// ---------------------------------------------------------------- request interception
wrap_resource_request_handler! {
    struct Rrh { who: String, deny: bool }
    impl ResourceRequestHandler {
        fn on_before_resource_load(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, request: Option<&mut Request>, _callback: Option<&mut Callback>) -> ReturnValue {
            let url = request.map(|r| us(&r.url())).unwrap_or_default();
            let cancel = self.deny && !internal(&url);
            emit(json!({"ev": "req", "who": self.who, "url": url, "cancel": cancel}));
            if cancel { ReturnValue::CANCEL } else { ReturnValue::CONTINUE }
        }
    }
}
struct CtxCfg {
    name: String,
    id: i64,
    rch: String, // "off" | "log" | "deny": context-level CefRequestContextHandler::GetResourceRequestHandler
}
wrap_request_context_handler! {
    struct CtxHandler { cfg: Arc<CtxCfg> }
    impl RequestContextHandler {
        fn on_request_context_initialized(&self, _request_context: Option<&mut RequestContext>) {
            emit(json!({"re": self.cfg.id, "ok": true, "ctx": self.cfg.name}));
        }
        fn resource_request_handler(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _request: Option<&mut Request>, _is_navigation: c_int, _is_download: c_int, _request_initiator: Option<&CefString>, _disable_default_handling: Option<&mut c_int>) -> Option<ResourceRequestHandler> {
            if self.cfg.rch == "off" { return None; }
            Some(Rrh::new(format!("ctx:{}", self.cfg.name), self.cfg.rch == "deny"))
        }
    }
}
wrap_request_handler! {
    struct Req { cfg: Arc<BCfg> }
    impl RequestHandler {
        fn on_before_browse(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, request: Option<&mut Request>, user_gesture: c_int, is_redirect: c_int) -> c_int {
            let url = request.map(|r| us(&r.url())).unwrap_or_default();
            let main = frame.map(|f| f.is_main()).unwrap_or(0);
            let cancel = self.cfg.nav && !internal(&url);
            emit(json!({"ev": "browse", "browser": self.cfg.name, "url": url, "main": main, "gesture": user_gesture, "redirect": is_redirect, "cancel": cancel}));
            cancel as c_int
        }
        fn resource_request_handler(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _request: Option<&mut Request>, _is_navigation: c_int, _is_download: c_int, _request_initiator: Option<&CefString>, _disable_default_handling: Option<&mut c_int>) -> Option<ResourceRequestHandler> {
            if self.cfg.rrh == "off" { return None; }
            Some(Rrh::new(format!("client:{}", self.cfg.name), self.cfg.rrh == "deny"))
        }
    }
}

// ---------------------------------------------------------------- offscreen rendering
wrap_render_handler! {
    struct Osr { cfg: Arc<BCfg>, paint: Arc<Mutex<Paint>> }
    impl RenderHandler {
        fn view_rect(&self, _browser: Option<&mut Browser>, rect: Option<&mut Rect>) {
            if let Some(r) = rect { r.x = 0; r.y = 0; r.width = self.cfg.w; r.height = self.cfg.h; }
        }
        fn on_paint(&self, _browser: Option<&mut Browser>, type_: PaintElementType, _dirty_rects: Option<&[Rect]>, buffer: *const u8, width: c_int, height: c_int) {
            if type_ != PaintElementType::VIEW || buffer.is_null() { return; }
            let len = (width as usize) * (height as usize) * 4;
            // unsafe 2/3: the BGRA frame arrives as a raw pointer plus width and height.
            let px = unsafe { std::slice::from_raw_parts(buffer, len) };
            let mut sum: u64 = 0;
            let mut blank = true;
            let first = [px[0], px[1], px[2]];
            let mut i = 0;
            while i + 3 < len {
                sum = sum.wrapping_mul(31).wrapping_add(px[i] as u64 | (px[i + 1] as u64) << 8 | (px[i + 2] as u64) << 16);
                if px[i] != first[0] || px[i + 1] != first[1] || px[i + 2] != first[2] { blank = false; }
                i += 4 * 61;
            }
            let t = now_ms();
            let mut p = self.paint.lock().unwrap();
            p.n += 1; p.w = width; p.h = height; p.last_ms = t; p.bytes = len as u64;
            if p.sum != sum { p.changed += 1; p.sum = sum; }
            let was_first = p.first_ms == 0.0;
            if was_first { p.first_ms = t; }
            let first_nonblank = !blank && p.first_nonblank_ms == 0.0;
            if first_nonblank { p.first_nonblank_ms = t; }
            drop(p);
            if was_first || first_nonblank {
                emit(json!({"ev": "paint", "browser": self.cfg.name, "first": was_first, "nonblank": !blank, "w": width, "h": height, "bytes": len}));
            }
        }
        fn on_accelerated_paint(&self, _browser: Option<&mut Browser>, type_: PaintElementType, _dirty_rects: Option<&[Rect]>, info: Option<&AcceleratedPaintInfo>) {
            if type_ != PaintElementType::VIEW { return; }
            let planes = info.map(|i| i.plane_count).unwrap_or(-1);
            let mut p = self.paint.lock().unwrap();
            p.accel += 1; p.planes = planes; p.last_ms = now_ms();
            let first = p.accel == 1;
            drop(p);
            if first { emit(json!({"ev": "accel-paint", "browser": self.cfg.name, "planes": planes})); }
        }
    }
}

// ---------------------------------------------------------------- DevTools, lifecycle, misc client handlers
wrap_dev_tools_message_observer! {
    struct DevObs { name: String }
    impl DevToolsMessageObserver {
        fn on_dev_tools_message(&self, _browser: Option<&mut Browser>, message: Option<&[u8]>) -> c_int {
            if let Some(m) = message {
                emit_raw(&format!("{{\"ev\":\"cdp\",\"browser\":{},\"m\":{}}}", J::String(self.name.clone()), String::from_utf8_lossy(m)));
            }
            1
        }
    }
}
wrap_life_span_handler! {
    struct Life { cfg: Arc<BCfg>, paint: Arc<Mutex<Paint>> }
    impl LifeSpanHandler {
        fn on_before_popup(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _popup_id: c_int, target_url: Option<&CefString>, _target_frame_name: Option<&CefString>, _target_disposition: WindowOpenDisposition, user_gesture: c_int, _popup_features: Option<&PopupFeatures>, window_info: Option<&mut WindowInfo>, _client: Option<&mut Option<Client>>, _settings: Option<&mut BrowserSettings>, _extra_info: Option<&mut Option<DictionaryValue>>, _no_javascript_access: Option<&mut c_int>) -> c_int {
            let url = os(target_url);
            let cancel = self.cfg.nav && !internal(&url);
            emit(json!({"ev": "popup", "browser": self.cfg.name, "url": url, "gesture": user_gesture, "cancel": cancel}));
            if cancel { return 1; }
            if let Some(wi) = window_info { wi.windowless_rendering_enabled = 1; wi.runtime_style = RuntimeStyle::ALLOY; }
            0
        }
        fn on_after_created(&self, browser: Option<&mut Browser>) {
            let Some(b) = browser else { return };
            let bid = b.identifier();
            let popup = ST.with(|st| st.borrow().browsers.contains_key(&self.cfg.name));
            let key = if popup { format!("{}~popup{}", self.cfg.name, bid) } else { self.cfg.name.clone() };
            let mut obs = DevObs::new(key.clone());
            let reg = b.host().and_then(|h| h.add_dev_tools_message_observer(Some(&mut obs)));
            let has_obs = reg.is_some();
            ST.with(|st| st.borrow_mut().browsers.insert(key.clone(), BRec { bid, browser: b.clone(), _reg: reg, paint: self.paint.clone() }));
            if popup { emit(json!({"ev": "popup-created", "browser": key, "bid": bid})); }
            else { emit(json!({"re": self.cfg.id, "ok": true, "browser": key, "bid": bid, "devtoolsObserver": has_obs})); }
        }
        fn on_before_close(&self, browser: Option<&mut Browser>) {
            let Some(b) = browser else { return };
            let bid = b.identifier();
            let (key, quit) = ST.with(|st| {
                let mut st = st.borrow_mut();
                let key = st.browsers.iter().find(|(_, r)| r.bid == bid).map(|(k, _)| k.clone());
                if let Some(k) = &key { st.browsers.remove(k); }
                (key, st.quitting && st.browsers.is_empty())
            });
            emit(json!({"ev": "closed", "browser": key, "bid": bid}));
            if quit { quit_message_loop(); }
        }
    }
}
wrap_load_handler! {
    struct Load { cfg: Arc<BCfg> }
    impl LoadHandler {
        fn on_load_end(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, http_status_code: c_int) {
            let Some(f) = frame else { return };
            emit(json!({"ev": "load-end", "browser": self.cfg.name, "main": f.is_main(), "url": us(&f.url()), "status": http_status_code}));
        }
        fn on_load_error(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, _error_code: Errorcode, error_text: Option<&CefString>, failed_url: Option<&CefString>) {
            let main = frame.map(|f| f.is_main()).unwrap_or(0);
            emit(json!({"ev": "load-error", "browser": self.cfg.name, "main": main, "url": os(failed_url), "error": os(error_text)}));
        }
    }
}
wrap_display_handler! {
    struct Disp { cfg: Arc<BCfg> }
    impl DisplayHandler {
        fn on_console_message(&self, _browser: Option<&mut Browser>, _level: LogSeverity, message: Option<&CefString>, _source: Option<&CefString>, _line: c_int) -> c_int {
            emit(json!({"ev": "console", "browser": self.cfg.name, "text": os(message)}));
            1
        }
    }
}
wrap_permission_handler! {
    struct Perm { cfg: Arc<BCfg> }
    impl PermissionHandler {
        fn on_show_permission_prompt(&self, _browser: Option<&mut Browser>, prompt_id: u64, requesting_origin: Option<&CefString>, requested_permissions: u32, callback: Option<&mut PermissionPromptCallback>) -> c_int {
            emit(json!({"ev": "permission", "browser": self.cfg.name, "prompt": prompt_id, "origin": os(requesting_origin), "permissions": requested_permissions, "answer": self.cfg.perm}));
            match (self.cfg.perm.as_str(), callback) {
                ("accept", Some(cb)) => { cb.cont(PermissionRequestResult::ACCEPT); 1 }
                ("deny", Some(cb)) => { cb.cont(PermissionRequestResult::DENY); 1 }
                _ => 0,
            }
        }
    }
}
wrap_client! {
    struct HostClient { cfg: Arc<BCfg>, render: RenderHandler, life: LifeSpanHandler, req: RequestHandler, load: LoadHandler, disp: DisplayHandler, perm: PermissionHandler }
    impl Client {
        fn render_handler(&self) -> Option<RenderHandler> { Some(self.render.clone()) }
        fn life_span_handler(&self) -> Option<LifeSpanHandler> { Some(self.life.clone()) }
        fn request_handler(&self) -> Option<RequestHandler> { Some(self.req.clone()) }
        fn load_handler(&self) -> Option<LoadHandler> { Some(self.load.clone()) }
        fn display_handler(&self) -> Option<DisplayHandler> { Some(self.disp.clone()) }
        fn permission_handler(&self) -> Option<PermissionHandler> { Some(self.perm.clone()) }
        // Host half of the raw channel: echo the payload of "pearl.echo" back to the frame that sent it.
        fn on_process_message_received(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, _source_process: ProcessId, message: Option<&mut ProcessMessage>) -> c_int {
            let (Some(frame), Some(msg)) = (frame, message) else { return 0 };
            if us(&msg.name()) != "pearl.echo" { return 0; }
            let Some(args) = msg.argument_list() else { return 0 };
            let Some(mut reply) = process_message_create(Some(&cs("pearl.reply"))) else { return 0 };
            let Some(out) = reply.argument_list() else { return 0 };
            let seq = args.int(0);
            out.set_int(0, seq);
            if args.get_type(1) == ValueType::BINARY {
                let mut b = args.binary(1);
                if seq == 0 {
                    let mut buf = vec![0u8; b.as_ref().map(|b| b.size()).unwrap_or(0)];
                    if let Some(b) = &b { b.data(Some(&mut buf), 0); }
                    emit(json!({"ev": "echo-seen", "browser": self.cfg.name, "kind": "binary", "hex": hex(&buf)}));
                }
                out.set_binary(1, b.as_mut());
            } else {
                let s = CefString::from(&args.string(1));
                if seq == 0 { emit(json!({"ev": "echo-seen", "browser": self.cfg.name, "kind": "string", "hex": hex(s.to_string().as_bytes())})); }
                out.set_string(1, Some(&s));
            }
            frame.send_process_message(ProcessId::RENDERER, Some(&mut reply));
            1
        }
    }
}

// ---------------------------------------------------------------- commands (UI thread)
fn handle(line: &str) {
    let v: J = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => return emit(json!({"ev": "bad-command", "error": e.to_string()})),
    };
    let id = v["id"].as_i64().unwrap_or(0);
    let s = |k: &str| v[k].as_str().unwrap_or("").to_string();
    let n = |k: &str, d: i64| v[k].as_i64().unwrap_or(d);
    let fail = |e: &str| emit(json!({"re": id, "ok": false, "error": e}));
    match s("cmd").as_str() {
        "ctx" => {
            let settings = RequestContextSettings { cache_path: cs(&s("cache")), ..Default::default() };
            let mut h = CtxHandler::new(Arc::new(CtxCfg { name: s("name"), id, rch: if s("rch").is_empty() { "off".into() } else { s("rch") } }));
            match request_context_create_context(Some(&settings), Some(&mut h)) {
                Some(c) => ST.with(|st| { st.borrow_mut().ctxs.insert(s("name"), c); }), // reply comes from on_request_context_initialized
                None => fail("request_context_create_context returned None"),
            }
        }
        "scheme" => {
            let Some(ctx) = ctx_by_name(&s("ctx")) else { return fail("no such context") };
            let mut files = HashMap::new();
            if let Some(o) = v["files"].as_object() {
                for (k, f) in o { files.insert(k.clone(), (f["mime"].as_str().unwrap_or("text/html").to_string(), f["body"].as_str().unwrap_or("").to_string())); }
            }
            let mut f = Factory::new(s("ctx"), s("domain"), Arc::new(files));
            let ok = ctx.register_scheme_handler_factory(Some(&cs("gadget")), Some(&cs(&s("domain"))), Some(&mut f));
            emit(json!({"re": id, "ok": ok == 1}));
        }
        "pref" => {
            let Some(ctx) = ctx_by_name(&s("ctx")) else { return fail("no such context") };
            let name = cs(&s("name"));
            let mut val = parse_json(Some(&cs(&s("value"))), JsonParserOptions::RFC);
            let parsed = val.is_some();
            let mut err = cs("-"); // not CefString::default(): with a null out-parameter set_preference returns 0 and says nothing
            let has = ctx.has_preference(Some(&name));
            let can = ctx.can_set_preference(Some(&name));
            let ok = ctx.set_preference(Some(&name), val.as_mut(), Some(&mut err));
            let now = ctx.preference(Some(&name)).map(|mut v| us(&write_json(Some(&mut v), JsonWriterOptions::DEFAULT))).unwrap_or_default();
            emit(json!({"re": id, "ok": ok == 1, "has": has, "can": can, "parsed": parsed, "error": err.to_string(), "now": now}));
        }
        "browser" => {
            let cfg = Arc::new(BCfg { name: s("name"), id, w: n("w", 800) as i32, h: n("h", 600) as i32,
                rrh: if s("rrh").is_empty() { "off".into() } else { s("rrh") }, nav: v["nav"].as_bool().unwrap_or(false),
                perm: if s("perm").is_empty() { "none".into() } else { s("perm") } });
            let paint = Arc::new(Mutex::new(Paint::default()));
            let mut client = HostClient::new(cfg.clone(), Osr::new(cfg.clone(), paint.clone()), Life::new(cfg.clone(), paint.clone()),
                Req::new(cfg.clone()), Load::new(cfg.clone()), Disp::new(cfg.clone()), Perm::new(cfg.clone()));
            let mut wi = WindowInfo::default().set_as_windowless(0);
            wi.shared_texture_enabled = v["sharedTexture"].as_bool().unwrap_or(false) as c_int;
            wi.external_begin_frame_enabled = v["externalBeginFrame"].as_bool().unwrap_or(false) as c_int;
            let bs = BrowserSettings { windowless_frame_rate: n("fps", 60) as c_int, ..Default::default() };
            let mut ctx = if s("ctx").is_empty() { None } else { ctx_by_name(&s("ctx")) };
            if !s("ctx").is_empty() && ctx.is_none() { return fail("no such context"); }
            let ok = browser_host_create_browser(Some(&wi), Some(&mut client), Some(&cs(&s("url"))), Some(&bs), None, ctx.as_mut());
            if ok != 1 { fail("browser_host_create_browser returned 0"); } // success is reported by on_after_created
        }
        "cdp" => {
            let Some(host) = browser_by_name(&s("browser")).and_then(|b| b.host()) else { return fail("no such browser") };
            let ok = host.send_dev_tools_message(Some(s("msg").as_bytes()));
            emit(json!({"re": id, "ok": ok == 1}));
        }
        "cdpx" => {
            let Some(host) = browser_by_name(&s("browser")).and_then(|b| b.host()) else { return fail("no such browser") };
            let mut params = parse_json(Some(&cs(&s("params"))), JsonParserOptions::RFC).and_then(|p| p.dictionary());
            let ret = host.execute_dev_tools_method(n("mid", 0) as c_int, Some(&cs(&s("method"))), params.as_mut());
            emit(json!({"re": id, "ok": ret != 0, "ret": ret}));
        }
        "click" => {
            let Some(host) = browser_by_name(&s("browser")).and_then(|b| b.host()) else { return fail("no such browser") };
            let ev = MouseEvent { x: n("x", 0) as c_int, y: n("y", 0) as c_int, modifiers: 0 };
            host.set_focus(1);
            host.send_mouse_move_event(Some(&ev), 0);
            host.send_mouse_click_event(Some(&ev), MouseButtonType::LEFT, 0, 1);
            host.send_mouse_click_event(Some(&ev), MouseButtonType::LEFT, 1, 1);
            emit(json!({"re": id, "ok": true}));
        }
        "paints" => {
            let Some(p) = ST.with(|st| st.borrow().browsers.get(&s("browser")).map(|r| r.paint.clone())) else { return fail("no such browser") };
            let p = p.lock().unwrap();
            emit(json!({"re": id, "ok": true, "n": p.n, "accel": p.accel, "changed": p.changed, "w": p.w, "h": p.h, "bytes": p.bytes,
                "firstMs": p.first_ms, "lastMs": p.last_ms, "firstNonblankMs": p.first_nonblank_ms, "planes": p.planes}));
        }
        "invalidate" => {
            let Some(host) = browser_by_name(&s("browser")).and_then(|b| b.host()) else { return fail("no such browser") };
            host.invalidate(PaintElementType::VIEW);
            emit(json!({"re": id, "ok": true}));
        }
        "load" => {
            let Some(frame) = browser_by_name(&s("browser")).and_then(|b| b.main_frame()) else { return fail("no such browser") };
            frame.load_url(Some(&cs(&s("url"))));
            emit(json!({"re": id, "ok": true}));
        }
        "close" => {
            let Some(host) = browser_by_name(&s("browser")).and_then(|b| b.host()) else { return fail("no such browser") };
            host.close_browser(1);
            emit(json!({"re": id, "ok": true}));
        }
        "list" => {
            let names: Vec<String> = ST.with(|st| st.borrow().browsers.keys().cloned().collect());
            emit(json!({"re": id, "ok": true, "browsers": names}));
        }
        "quit" => {
            let all: Vec<Browser> = ST.with(|st| { let mut st = st.borrow_mut(); st.quitting = true; st.browsers.values().map(|r| r.browser.clone()).collect() });
            emit(json!({"re": id, "ok": true, "closing": all.len()}));
            if all.is_empty() { quit_message_loop(); }
            for b in all { if let Some(h) = b.host() { h.close_browser(1); } }
        }
        other => fail(&format!("unknown command {other}")),
    }
}
wrap_task! {
    struct Cmd { line: String }
    impl Task { fn execute(&self) { handle(&self.line); } }
}
wrap_browser_process_handler! {
    struct Bph { }
    impl BrowserProcessHandler {
        fn on_context_initialized(&self) {
            emit(json!({"ev": "ready", "pid": std::process::id()}));
            std::thread::spawn(|| {
                for line in std::io::stdin().lock().lines() {
                    let Ok(line) = line else { break };
                    if line.trim().is_empty() { continue; }
                    let mut t = Cmd::new(line);
                    post_task(ThreadId::UI, Some(&mut t));
                }
                let mut t = Cmd::new("{\"cmd\":\"quit\"}".to_string());
                post_task(ThreadId::UI, Some(&mut t));
            });
        }
    }
}

// ---------------------------------------------------------------- render process: the document half of the raw channel
wrap_v8_handler! {
    struct PearlSend { }
    impl V8Handler {
        // pearlSend(seq, payload): payload is a string or an ArrayBuffer; it travels as a CefProcessMessage.
        fn execute(&self, _name: Option<&CefString>, _object: Option<&mut V8Value>, arguments: Option<&[Option<V8Value>]>, _retval: Option<&mut Option<V8Value>>, _exception: Option<&mut CefString>) -> c_int {
            let Some(args) = arguments else { return 0 };
            let (Some(Some(seq)), Some(Some(payload))) = (args.first(), args.get(1)) else { return 0 };
            let seq = seq.int_value();
            let Some(frame) = v8_context_get_current_context().and_then(|c| c.frame()) else { return 0 };
            let Some(mut msg) = process_message_create(Some(&cs("pearl.echo"))) else { return 0 };
            let Some(list) = msg.argument_list() else { return 0 };
            list.set_int(0, seq);
            if payload.is_array_buffer() == 1 {
                let len = payload.array_buffer_byte_length();
                let ptr = payload.array_buffer_data() as *const u8;
                // unsafe 3/3: V8 exposes an ArrayBuffer's backing store as a raw pointer.
                let bytes: &[u8] = if len == 0 || ptr.is_null() { &[] } else { unsafe { std::slice::from_raw_parts(ptr, len) } };
                let mut b = binary_value_create(Some(bytes));
                list.set_binary(1, b.as_mut());
            } else {
                list.set_string(1, Some(&CefString::from(&payload.string_value())));
            }
            SENT.with(|m| m.borrow_mut().insert(seq, Instant::now()));
            frame.send_process_message(ProcessId::BROWSER, Some(&mut msg));
            1
        }
    }
}
wrap_render_process_handler! {
    struct Rph { }
    impl RenderProcessHandler {
        fn on_context_created(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, context: Option<&mut V8Context>) {
            let Some(global) = context.and_then(|c| c.global()) else { return };
            let mut h = PearlSend::new();
            let mut f = v8_value_create_function(Some(&cs("pearlSend")), Some(&mut h));
            global.set_value_bykey(Some(&cs("pearlSend")), f.as_mut(), V8Propertyattribute::default());
        }
        fn on_process_message_received(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, _source_process: ProcessId, message: Option<&mut ProcessMessage>) -> c_int {
            let (Some(frame), Some(msg)) = (frame, message) else { return 0 };
            if us(&msg.name()) != "pearl.reply" { return 0; }
            let Some(args) = msg.argument_list() else { return 0 };
            let seq = args.int(0);
            let micros = SENT.with(|m| m.borrow_mut().remove(&seq)).map(|t| t.elapsed().as_nanos() as f64 / 1000.0).unwrap_or(-1.0);
            let Some(ctx) = frame.v8_context() else { return 0 };
            if ctx.enter() != 1 { return 0; }
            if let Some(cb) = ctx.global().and_then(|g| g.value_bykey(Some(&cs("pearlOnReply")))) {
                if cb.is_function() == 1 {
                    let payload = if args.get_type(1) == ValueType::BINARY {
                        let b = args.binary(1);
                        let mut buf = vec![0u8; b.as_ref().map(|b| b.size()).unwrap_or(0)];
                        if let Some(b) = &b { b.data(Some(&mut buf), 0); }
                        v8_value_create_array_buffer_with_copy(buf.as_mut_ptr(), buf.len())
                    } else {
                        v8_value_create_string(Some(&CefString::from(&args.string(1))))
                    };
                    let argv = [v8_value_create_int(seq), payload, v8_value_create_double(micros)];
                    cb.execute_function(None, Some(&argv));
                }
            }
            ctx.exit();
            1
        }
    }
}

// ---------------------------------------------------------------- app and main
wrap_app! {
    struct HostApp { bph: BrowserProcessHandler, rph: RenderProcessHandler }
    impl App {
        // Runs in every process: the scheme must be registered identically in the browser and in each helper.
        fn on_register_custom_schemes(&self, registrar: Option<&mut SchemeRegistrar>) {
            let opts = std::env::var("PEARL_SCHEME_OPTS").ok().and_then(|s| s.parse::<c_int>().ok()).unwrap_or(1 | 8 | 16 | 64); // STANDARD | SECURE | CORS_ENABLED | FETCH_ENABLED
            if let Some(r) = registrar { r.add_custom_scheme(Some(&cs("gadget")), opts); }
        }
        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> { Some(self.bph.clone()) }
        fn render_process_handler(&self) -> Option<RenderProcessHandler> { Some(self.rph.clone()) }
    }
}

fn main() {
    let _ = api_hash(sys::CEF_API_VERSION_LAST, 0);
    let args = cef::args::Args::new();
    let mut app = HostApp::new(Bph::new(), Rph::new());
    let code = execute_process(Some(args.as_main_args()), Some(&mut app), std::ptr::null_mut());
    if code >= 0 { std::process::exit(code); }
    let Ok(cache) = std::env::var("PEARL_CACHE") else { eprintln!("PEARL_CACHE (root cache directory) is required"); std::process::exit(2) };
    let settings = Settings {
        windowless_rendering_enabled: 1,
        no_sandbox: (std::env::var("PEARL_SANDBOX").as_deref() != Ok("1")) as c_int,
        root_cache_path: cs(&cache),
        remote_debugging_port: std::env::var("PEARL_REMOTE_DEBUGGING_PORT").ok().and_then(|s| s.parse().ok()).unwrap_or(0),
        ..Default::default()
    };
    let ok = initialize(Some(args.as_main_args()), Some(&settings), Some(&mut app), std::ptr::null_mut());
    if ok != 1 { emit(json!({"ev": "init-failed", "code": ok})); std::process::exit(3); }
    run_message_loop();
    emit(json!({"ev": "loop-exited"}));
    shutdown();
}
