// Stands in for Tauri when the interface runs in a normal browser: commands go to
// the bridge (src-tauri/examples/bridge.rs), and the plugins are small stand-ins
// that a test can change through `window.gitopen`.
(() => {
  const q = new URLSearchParams(location.search);
  if (q.has("repo")) {
    const tabs = q.getAll("repo").map((path) => ({ path, name: path.split("/").pop() }));
    localStorage.setItem("gitopen.tabs", JSON.stringify(tabs));
    localStorage.setItem("gitopen.active", JSON.stringify(tabs[0].path));
  }
  // `?lang=ja`, also one not ready yet, or `?lang=pseudo`: longer texts, to find those that are cut.
  if (q.has("lang")) localStorage.setItem("gitopen.language", q.get("lang"));
  if (q.has("theme")) localStorage.setItem("gitopen.theme", JSON.stringify(q.get("theme")));

  // `?platform=Win32` to see it as in another system.
  if (q.has("platform")) Object.defineProperty(navigator, "platform", { value: q.get("platform") });
  // `?bridge=` for one that listens on another port.
  const bridge = `http://127.0.0.1:${q.get("bridge") ?? 5298}`;

  const state = (window.gitopen = { folder: null, update: null, opened: [], calls: [], notified: [], menu: null });
  // The menu bar: `gitopen.menu` is what it shows, and `item.choose()` is a click on one of its items.
  const menus = new Map();
  const newMenu = ({ kind, options = {}, handler }) => {
    const rid = menus.size + 1;
    const { items = [], ...rest } = options;
    const send = () => callbacks.get(Number(String(handler).replace("__CHANNEL__:", "")) || handler?.id)?.({ index: menus.get(rid).chosen++, message: String(rid) });
    menus.set(rid, { kind, enabled: true, ...rest, items: items.map(([id]) => menus.get(id)), chosen: 0, choose: send });
    return [rid, String(rid)];
  };
  const onItem = (change) => (args) => void change(menus.get(args.rid), args);
  const plugins = {
    "plugin:app|version": () => "0.0.0",
    "plugin:dialog|open": () => state.folder,
    "plugin:opener|open_url": ({ url }) => void state.opened.push(url),
    "plugin:opener|reveal_item_in_dir": ({ paths }) => void state.opened.push(...paths),
    "plugin:updater|check": () => state.update,
    "plugin:menu|new": newMenu,
    "plugin:menu|set_as_app_menu": onItem((m) => (state.menu = m)),
    "plugin:menu|set_text": onItem((m, { text }) => (m.text = text)),
    "plugin:menu|set_enabled": onItem((m, { enabled }) => (m.enabled = enabled)),
    "plugin:menu|set_accelerator": onItem((m, { accelerator }) => (m.accelerator = accelerator)),
    "plugin:menu|set_checked": onItem((m, { checked }) => (m.checked = checked)),
  };
  window.Notification = class {
    static permission = "granted";
    constructor(title, options) {
      state.notified.push({ title, ...options });
    }
  };

  const callbacks = new Map();
  let lastCallback = 0;
  const ask = async (cmd, args) => {
    const response = await fetch(bridge, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cmd, args }) });
    const { ok, error } = await response.json();
    if (error !== undefined) throw error;
    return ok;
  };
  // Nothing can call this page, so it asks for the messages of a channel while its command runs.
  const deliver = async (channel) => {
    for (const message of await ask("bridge|messages", { channel })) callbacks.get(channel)?.(message);
  };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: (callback) => (callbacks.set(++lastCallback, callback), lastCallback),
    unregisterCallback: (id) => void callbacks.delete(id),
    invoke: async (cmd, args = {}) => {
      state.calls.push(cmd);
      if (cmd.startsWith("plugin:")) return plugins[cmd]?.(args) ?? null;
      const channel = args.channel?.id;
      const timer = channel && setInterval(() => deliver(channel), 100);
      try {
        return await ask(cmd, args);
      } finally {
        clearInterval(timer);
        if (channel) await deliver(channel);
      }
    },
  };
})();
