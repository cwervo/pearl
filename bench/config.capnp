using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = .w) ],
  sockets = [ (name = "tcp", address = "127.0.0.1:8788", http = (), service = "main"),
              (name = "ux", address = "unix:/tmp/pearl/workerd.sock", http = (), service = "main") ]
);
const w :Workerd.Worker = (
  compatibilityDate = "2026-11-01",
  modules = [ (name = "main.js", esModule = embed "wd-main.js"),
              (name = "capnweb", esModule = embed "../node_modules/capnweb/dist/index-workers.js") ],
  bindings = [ (name = "LOADER", workerLoader = ()),
               (name = "CAPNWEB_SRC", text = embed "../node_modules/capnweb/dist/index-workers.js"),
               (name = "GADGET_SRC", text = embed "wd-gadget.js") ],
);
