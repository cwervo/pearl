// The driver interface every Pearl backend implements. The conformance suite in test/spec talks
// only to this interface, so one suite runs against the Electron prototype (milestone 1), the
// Chromium fork (milestone 2 onward), or any other implementation.
//
// Select a backend with PEARL_BACKEND=<name>; it is loaded from test/harness/backends/<name>.mjs,
// which must export `launch(): Promise<Pearl>`.
//
// PROVISIONAL: the shapes below were chosen by the tests and are open to change with the spec.

export type Rect = { x: number; y: number; width: number; height: number };
/** An opaque reference to a capability held by the test, standing in for the user's hand. */
export interface Cap { readonly kind: string }
export interface Grant { revoke(): Promise<void> }
export interface LogEntry { instance: string; gatekeeper: string; method: string; time: number }
export interface Approval { id: string; instance: string; gatekeeper: string; method: string }

/** Context passed to code run inside a Gadget half by `run`. */
export interface RunContext {
  caps: Record<string, any>;   // capabilities granted to this instance, by grant name
  other: any;                  // RPC stub for the instance's other half
  storage: { get(k: string): Promise<any>; put(k: string, v: any): Promise<void> }; // own storage
}
export interface Half {
  /** Serialize `fn`, run it in this half with a RunContext, return its structured-clonable result. */
  run<T>(fn: (ctx: RunContext, ...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T>;
}
export interface Instance {
  readonly id: string;
  readonly origin: string;               // gadget://<id>
  client: Half;
  worker: Half & { call(method: string, ...args: any[]): Promise<any> };
  code: { list(): Promise<string[]>; read(path: string): Promise<string>; write(path: string, text: string): Promise<void>; cap(): Promise<Cap> };
  reload(): Promise<void>;
  destroy(): Promise<void>;
  storageBytes(): Promise<number>;
  updateFromBlueprint(bp: Blueprint): Promise<{ conflicts: string[] }>;
}
export interface Blueprint { readonly hash: string; files(): Promise<Record<string, string>> }

export interface Pearl {
  close(): Promise<void>;
  blueprints: {
    fromFiles(files: Record<string, string>): Promise<Blueprint>;
    fromExtension(dir: string): Promise<{ blueprint: Blueprint; requested: string[] }>;
    importCloudflareOS(dir: string): Promise<Blueprint>;
  };
  instances: { create(bp: Blueprint, opts?: { parent?: Instance }): Promise<Instance> };
  shell: Instance & { recover(): Promise<void>; isSignedDefault(): Promise<boolean>; savedCopies(): Promise<string[]> };
  broker: Instance;
  gatekeepers: {
    files: { directory(realPath: string): Promise<Cap> };
    devices: { virtualSerial(policy?: 'queue' | 'pass'): Promise<{ cap: Cap; peer: { read(): Promise<string>; write(s: string): Promise<void>; isOpen(): Promise<boolean> } }> };
    tabs: { open(url: string): Promise<Cap>; inject(matches: string[]): Promise<Cap> };
    network: { host(hostname: string): Promise<Cap> };
    views: { of(target: Instance | Cap): Promise<Cap> };
  };
  grant(to: Instance, name: string, cap: Cap): Promise<Grant>;
  attenuate(cap: Cap, restriction: { readOnly?: true; site?: string }): Promise<Cap>;
  log: { entries(filter?: { instance?: string }): Promise<LogEntry[]> };
  approvals: { require(cap: Cap, methods: string[]): Promise<void>; pending(): Promise<Approval[]>; approveAll(): Promise<void>; rejectAll(): Promise<void> };
  trusted: {
    rect(): Promise<Rect>;
    prompt(): Promise<null | { id: string; text: string; rect: Rect }>;
    indicators(): Promise<{ instance: string; kind: string }[]>;
    /** Real user input, injected below the browser (OS level). The only way a prompt is answered. */
    userClick(choice: 'approve' | 'reject'): Promise<void>;
  };
  views: { rectOf(target: Instance): Promise<Rect>; topmostAt(x: number, y: number): Promise<'trusted' | string> };
  socket: { readonly path: string; connect(handed: Record<string, Cap>): Promise<{ caps: Record<string, any>; main: any; close(): Promise<void> }> };
  mount: { tabs(dir: string): Promise<{ unmount(): Promise<void> }> };
  debug: {
    listeningTcpPorts(): Promise<number[]>;
    dnsQueries(): Promise<string[]>;
    processArgs(): Promise<string[]>;
    /** Send bytes that are not valid RPC from one half to the other; resolves with what arrived. */
    rawEcho(instance: Instance, bytes: string): Promise<string>;
  };
}
