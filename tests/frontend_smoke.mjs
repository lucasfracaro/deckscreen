// Smoke test for the Decky frontend: fake React + fake @decky/ui + fake Steam client.
// Walks: find PC -> pair -> connect -> settings/profile/motion -> test -> doctor -> stop -> offline wake.
// Run from deck/: node ../tests/frontend_smoke.mjs
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import path from "node:path";

const log = [];

// ---------- fake React (enough for one stateful component)
let hooks = [], hookIdx = 0, effects = [], dirty = false;
const React = {
  Fragment: "Fragment",
  createElement(type, props, ...children) {
    return { type, props: { ...(props || {}), children: children.flat(Infinity) } };
  },
  useState(init) {
    const i = hookIdx++;
    if (!(i in hooks)) hooks[i] = init;
    const set = (v) => { hooks[i] = typeof v === "function" ? v(hooks[i]) : v; dirty = true; };
    return [hooks[i], set];
  },
  useEffect(fn) {
    const i = hookIdx++;
    if (!(i in hooks)) { hooks[i] = true; effects.push(fn); }
  },
};
function expand(node) {
  if (node === null || node === undefined || node === false || node === true || node === "") return [];
  if (Array.isArray(node)) return node.flatMap(expand);
  if (typeof node !== "object") return [String(node)];
  if (typeof node.type === "function") return expand(node.type(node.props));
  return [{ ...node, kids: node.props.children.flatMap(expand) }];
}
const text = (n) => typeof n === "string" ? n : n.kids.map(text).join(" ");
function all(tree, pred, acc = []) {
  for (const n of tree) { if (typeof n === "object") { if (pred(n)) acc.push(n); all(n.kids, pred, acc); } }
  return acc;
}

// ---------- fake @decky/ui
const comp = (name) => name;
globalThis.window = {
  SP_REACT: React,
  DFL: {
    ButtonItem: comp("ButtonItem"), PanelSection: comp("PanelSection"), PanelSectionRow: comp("Row"),
    ToggleField: comp("ToggleField"), DropdownItem: comp("DropdownItem"), SliderField: comp("SliderField"),
    TextField: comp("TextField"), Field: comp("Field"), Spinner: comp("Spinner"),
    staticClasses: { Title: "t" }, Navigation: { CloseSideMenus: () => log.push("close-menu") },
  },
};

// ---------- fake backend (mirrors main.py responses)
const be = {
  hosts: {}, active: "", shortcut_app_id: 0, fps: 60, preset: "low_latency", motion: "dsu", layout: "auto", polls: 0, online: true, mlVersion: "6.1.0", mlLatest: "6.2.0",
  hostSettings: { mode: "extend", position: "right", scale: 1, orientation: "landscape", profile: "desktop",
    open_app: true, close_app: false, custom: { rules: [], fullscreen: true, command: "" } },
};
const hostList = () => Object.entries(be.hosts).map(([id, h]) => ({ id, ...h }));
const settings = () => ({
  hosts: hostList(), host: hostList().find((h) => h.id === be.active) || null, active: be.active,
  resolution: "1280x800", fps: be.fps, bitrate: 20000, preset: be.preset, codec: "auto", overlay: false,
  audio_on_host: false, absolute_touch: true, motion: be.motion, layout: be.layout, shortcut_app_id: be.shortcut_app_id,
});
const backend = {
  get_settings: () => settings(),
  save_settings: (p) => {
    if (p.shortcut_app_id) be.shortcut_app_id = p.shortcut_app_id;
    for (const k of ["fps", "preset", "motion", "layout"]) if (k in p) be[k] = p[k];
    return settings();
  },
  moonlight_status: () => ({ installed: true, version: be.mlVersion, installation: "user" }),
  moonlight_update_check: () => ({ ok: true, current: be.mlVersion, latest: be.mlLatest, available: !!be.mlLatest }),
  update_moonlight: () => { log.push("ml-update"); const before = be.mlVersion; be.mlVersion = be.mlLatest || be.mlVersion; be.mlLatest = "";
    return { ok: true, before, after: be.mlVersion, changed: before !== be.mlVersion }; },
  controller_layout: () => be.motion === "direct" || be.layout === "steam" ? { ok: true, url: "", mode: be.layout }
    : { ok: true, mode: be.layout, url: `template://controller_neptune_deckscreen_${be.layout === "auto" ? (be.hostSettings.profile === "desktop" ? "desktop" : "game") : be.layout}.vdf` },
  motion_status: () => ({ running: true, port: 26760, mode: be.motion, deck_ip: "192.168.0.20", clients: ["192.168.0.10"], imu_active: false }),
  discover: () => [{ ip: "192.168.0.10", port: 47555, name: "cachyos-pc", capability: "virtual" }],
  add_host: (ip, port) => { be.hosts["cachyos-pc"] = { ip, port, name: "cachyos-pc", paired: false, mac: "", wired: null, capability: "virtual" }; be.active = "cachyos-pc"; return { ok: true, id: "cachyos-pc" }; },
  select_host: (id) => { be.active = id; return true; },
  pair_start: async () => {
    be.pairStarts = (be.pairStarts || 0) + 1;
    if (be.pairStartDelay) await tick(be.pairStartDelay);
    return { ok: true, pin: "1234", request_id: "r1", launch_options: "run com.moonlight_stream.Moonlight pair 192.168.0.10 --pin 1234", moonlight_paired: !!be.moonlightPaired };
  },
  unpair_host: () => { log.push("unpair"); be.hosts["cachyos-pc"].paired = false; return true; },
  pair_status: () => {
    if (be.statusThrows) throw new Error("decky backend went away");
    if (be.deny) return { ok: true, state: "denied" };
    be.polls++;
    const ok = be.polls >= 2;
    if (ok) Object.assign(be.hosts["cachyos-pc"], { paired: true, mac: "aa:bb:cc:dd:ee:ff", wired: true });
    return { ok: true, state: ok ? "approved" : "pending", sunshine: be.polls >= 3 ? "ok" : "waiting" };
  },
  reach_host: () => be.deckOffline ? { ok: false, reason: "deck_offline" } : be.online ? { ok: true } : { ok: false, reason: "pc_offline" },
  host_status: () => be.online
    ? { ok: true, code: 200, data: { name: "cachyos-pc", version: "2.0.0", capability: "virtual", desktop: "kde", settings: be.hostSettings, sunshine_update: be.sunshineUpdate,
        display: { active: false, output: null, last_error: null, session: null },
        diagnostics: { krfb: true, kscreen: true, wayland: true, sunshine_api: true, desktop: "kde", capability: "virtual" } } }
    : { ok: false, code: 0, error: "PC não respondeu" },
  host_update_settings: (p) => {
    for (const [k, v] of Object.entries(p)) {
      if (k === "custom") Object.assign(be.hostSettings.custom, v); else be.hostSettings[k] = v;
    }
    return { ok: true, data: be.hostSettings };
  },
  stream_launch_options: () => `run com.moonlight_stream.Moonlight stream ${be.streamIp || "192.168.0.10"} DeckScreen --fps 60`,
  host_stop: () => { log.push("host_stop"); return { ok: true }; },
  host_doctor: () => ({ ok: true, data: { checks: [{ label: "krfb", status: "ok", detail: "/usr/bin/krfb-virtualmonitor" }] } }),
  test_connection: () => ({ ok: true, tips: ["Rede ótima para streaming. 👍"], pc_wired: true,
    rtt: { ok: true, min: 1.1, avg: 1.9, max: 3.0, jitter: 0.4, lost: 0, count: 20 },
    deck: { type: "wifi", band: "5 GHz", signal: 82, rate: "866 Mbit/s" } }),
  wake_host: () => { log.push("wake"); be.online = true; return { ok: true }; },
  forget_host: () => { be.hosts = {}; be.active = ""; return true; },
};
window.__DECKY_SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED_deckyLoaderAPIInit = {
  connect: (v, name) => {
    assert.equal(name, "DeckScreen");
    return {
      call: async (m, ...a) => { log.push(`call:${m}`); assert.ok(backend[m], `missing backend ${m}`); return backend[m](...a); },
      toaster: { toast: (t) => log.push(`toast:${t.body}`) },
    };
  },
};

// ---------- fake Steam client
const steam = { ignoreOptions: false, noGameId: false };   // knobs for the failure scenarios
const apps = new Map();
const details = new Map();
window.appStore = { m_mapApps: apps, GetAppOverviewByAppID: (id) => apps.get(id) ?? null };
globalThis.SteamClient = {
  Apps: {
    AddShortcut: async (name, exe) => { const id = 3000000001; apps.set(id, { display_name: "flatpak", get gameid() { return steam.noGameId ? undefined : "1234567"; }, BIsShortcut: () => true }); details.set(id, { strDisplayName: "flatpak", strLaunchOptions: "" }); log.push(`add:${exe}`); return id; },
    SetShortcutName: (id, n) => { apps.get(id).display_name = n; details.get(id).strDisplayName = n; },
    SetAppLaunchOptions: (id, o) => { if (steam.ignoreOptions) { log.push("opts-ignored"); return; } details.get(id).strLaunchOptions = o; log.push(`opts:${o}`); },
    RegisterForAppDetails: (id, cb) => { setTimeout(() => cb(details.get(id)), 5); return { unregister() {} }; },
    SetThirdPartyControllerConfiguration: (id, v) => log.push(`steaminput:${v}`),
    RunGame: (gid) => log.push(`run:${gid}`),
    TerminateApp: (gid) => log.push(`terminate:${gid}`),
  },
  Input: {
    GetConfigForAppAndController: async (id, idx) => idx === 15 ? ({ URL: layoutOf.get(`${id}/${idx}`) || "template://controller_neptune_gamepad_joystick.vdf", Title: "#Title" }) : null,
    SetSelectedConfigForApp: async (id, idx, url, preview, how) => {
      if (!stuck && preview === false && how === 1) { layoutOf.set(`${id}/${idx}`, url); log.push(`layout:${idx}:${url}`); }
    },
  },
};
const layoutOf = new Map();
let stuck = false;
globalThis.SteamClient.User = { StartRestart: (force) => log.push(`restart-steam:${force}`) };
window.ControllerStore = { m_controllerList: [{ strName: "Steam Deck Controller", nControllerIndex: 15, eControllerType: 4 }] };

// ---------- load plugin
const mod = await import(pathToFileURL(path.resolve("dist/index.js")).href);
const plugin = mod.default();
assert.equal(plugin.name, "DeckScreen");

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function render() {
  for (let i = 0; i < 10; i++) {
    hookIdx = 0; dirty = false;
    const tree = expand(plugin.content);
    const fx = effects; effects = [];
    fx.forEach((f) => f());
    await tick();
    if (!dirty && !fx.length) return tree;
  }
  hookIdx = 0;
  return expand(plugin.content);
}
const buttons = (tree) => all(tree, (n) => n.type === "ButtonItem");
async function click(label) {
  const tree = await render();
  const b = buttons(tree).find((n) => text(n).includes(label));
  assert.ok(b, `button "${label}" not found. Have: ${buttons(tree).map(text).join(" | ")}`);
  assert.ok(!b.props.disabled, `button "${label}" disabled`);
  await b.props.onClick();
  await tick(60);
  return render();
}
const find = (tree, type, label) => all(tree, (n) => n.type === type && String(n.props.label).includes(label))[0];

// choose PC
let tree = await render();
assert.ok(buttons(tree).some((b) => text(b).includes("Procurar PC")), "choose-PC visible");
tree = await click("Procurar PC");
tree = await click("Usar cachyos-pc");
// pair
assert.ok(buttons(tree).some((b) => text(b).includes("Parear com este PC")), "pair visible");
await click("Parear com este PC");
await tick(200);
tree = await render();
assert.ok(text({ kids: tree }).includes("1234"), "PIN shown while pairing");
assert.ok(!log.some((l) => l.includes("Moonlight pair")), "Moonlight is not opened before the PC accepts");
await tick(11000);
tree = await render();
assert.ok(log.includes("add:/usr/bin/flatpak"), "shortcut created");
assert.ok(log.some((l) => l.startsWith("opts:run com.moonlight_stream.Moonlight pair")), "pair launch options");
assert.ok(log.includes("terminate:1234567"), "moonlight pair window closed after success");
assert.ok(log.includes("steaminput:1"), "Steam Input left on by default");
assert.ok(log.some((l) => l.includes("stream 192.168.0.10 DeckScreen")) && log.filter((l) => l.startsWith("run:")).length === 2,
  "after pairing it connects by itself (pair run + stream run)");
// connect
tree = await click("Conectar");
assert.ok(log.some((l) => l.includes("stream 192.168.0.10 DeckScreen")), "stream options set");
assert.ok(log.includes("close-menu"), "menu closed after connect");
// host settings + profile
await find(tree, "DropdownItem", "Modo").props.onChange({ data: "mirror" });
assert.equal(be.hostSettings.mode, "mirror");
tree = await render();
assert.ok(!find(tree, "DropdownItem", "Posição"), "position hidden when mirroring");
assert.ok(log.includes("layout:15:template://controller_neptune_deckscreen_desktop.vdf"), "desktop layout selected for the shortcut on the Deck's controller index");
await find(tree, "DropdownItem", "Perfil").props.onChange({ data: "custom" });
tree = await render();
assert.ok(log.includes("layout:15:template://controller_neptune_deckscreen_game.vdf"), "game layout after switching away from the desktop profile");
layoutOf.set("3000000001/15", "autosave:///home/deck/x/controller_neptune.vdf");
const before = log.length;
await find(tree, "DropdownItem", "Perfil").props.onChange({ data: "desktop" });
assert.ok(!log.slice(before).some((l) => l.startsWith("layout:")), "a layout the user edited is never replaced");
tree = await render();
assert.ok(text({ kids: tree }).includes("Você editou o layout na Steam"), "user-edited layout explained");
tree = await click("Aplicar layout do DeckScreen");
assert.ok(log.includes("layout:15:template://controller_neptune_deckscreen_desktop.vdf"), "button forces the DeckScreen layout");
layoutOf.delete("3000000001/15");
stuck = true;                                  // Steam has not loaded the templates yet
tree = await click("Aplicar layout do DeckScreen");
assert.ok(text({ kids: tree }).includes("Reinicie a Steam"), "not-switched explained");
tree = await click("Reiniciar a Steam");
assert.ok(log.includes("restart-steam:false"), "restart Steam offered");
stuck = false;
await find(tree, "DropdownItem", "Perfil").props.onChange({ data: "custom" });
tree = await render();
find(tree, "TextField", "Janelas").props.onChange({ target: { value: "Secondary, Top Screen" } });
tree = await render();
tree = await click("Salvar perfil");
assert.deepEqual(be.hostSettings.custom.rules, ["Secondary", "Top Screen"]);
// deck: motion + preset
tree = await render();
assert.ok(text({ kids: tree }).includes("192.168.0.20:26760"), "DSU address shown");
assert.ok(text({ kids: tree }).includes("não está mandando o giroscópio"), "Steam IMU hint shown");
assert.ok(!log.includes("steaminput:0"), "DSU keeps Steam Input on");
await find(tree, "DropdownItem", "Giroscópio").props.onChange({ data: "direct" });
assert.ok(log.includes("steaminput:0"), "direct mode turns Steam Input off");
await find(tree, "DropdownItem", "Latência").props.onChange({ data: "quality" });
assert.equal(be.preset, "quality");
// tests
tree = await click("Testar conexão");
assert.ok(text({ kids: tree }).includes("média 1.9 ms"), "test result shown");
tree = await click("Diagnóstico do PC");
assert.ok(text({ kids: tree }).includes("✔ krfb"), "doctor shown");
tree = await click("Encerrar");
assert.ok(log.includes("host_stop"));
// Moonlight update (found when the panel opened) + Sunshine update reported by the PC
be.sunshineUpdate = { current: "2025.924.1-1", latest: "2026.1102.1-1", how: "sudo pacman -Syu" };
await tick(4200);
tree = await render();
assert.ok(text({ kids: tree }).includes("Sunshine 2025.924.1-1 → 2026.1102.1-1 disponível. No PC, rode: sudo pacman -Syu"), "Sunshine update shown");
assert.ok(text({ kids: tree }).includes("Atualização disponível: 6.1.0 → 6.2.0"), "Moonlight update offered");
tree = await click("Atualizar Moonlight");
assert.ok(log.includes("ml-update"), "Moonlight updated");
tree = await render();
assert.ok(!text({ kids: tree }).includes("Atualização disponível"), "offer gone after updating");
assert.ok(buttons(tree).some((b) => text(b).includes("Moonlight 6.2.0: procurar atualização")), "manual check shows version");
// offline -> wake
be.online = false;
tree = await render();
await tick(4200);
tree = await render();
be.deckOffline = true;
tree = await click("Ligar o PC e conectar");
assert.ok(!log.includes("wake"), "no wake-on-lan while the Deck itself has no network");
be.deckOffline = false;
tree = await click("Ligar o PC e conectar");
await tick(3500);
assert.ok(log.includes("wake"), "wake-on-lan sent");

// ---------- regression: launch only with confirmed options; recoverable, single pairing
const count = (pred) => log.filter(pred).length;
const runs = () => count((l) => l.startsWith("run:"));
const toasts = () => log.filter((l) => l.startsWith("toast:"));
await tick(4200);
tree = await render();

// Steam keeps the previous PC's options (switched from PC A .10 to PC B .11): never RunGame
be.streamIp = "192.168.0.11";
steam.ignoreOptions = true;
let r0 = runs(), m0 = count((l) => l === "close-menu");
tree = await click("Conectar");
await tick(8000);
assert.equal(runs(), r0, "no RunGame while Steam hasn't confirmed the launch options");
assert.equal(count((l) => l === "close-menu"), m0, "menu stays open on a confirmation error");
assert.ok(toasts().at(-1).includes("não confirmou as opções"), "confirmation error shown");
steam.ignoreOptions = false;
r0 = runs();
tree = await click("Conectar");
await tick(300);
assert.equal(runs(), r0 + 1, "exactly one RunGame once Steam confirms the options");

// back to an unpaired PC for the pairing scenarios
be.hosts["cachyos-pc"].paired = false;
await tick(4200);
tree = await render();
assert.ok(buttons(tree).some((b) => text(b).includes("Parear com este PC")), "pair button for the scenarios");

// two taps before pair_start answers -> one request; PC refuses -> lock released, retry possible
be.deny = true; be.pairStartDelay = 400;
let starts = be.pairStarts;
const pairBtn = buttons(tree).find((b) => text(b).includes("Parear com este PC"));
pairBtn.props.onClick(); pairBtn.props.onClick();
await tick(50);
tree = await render();
assert.ok(text({ kids: tree }).includes("Solicitando pareamento"), "requesting state shown right away");
assert.ok(!buttons(tree).some((b) => text(b).includes("Parear com este PC")), "pair button gone while requesting");
await tick(2500);
assert.equal(be.pairStarts, starts + 1, "double tap sends a single pair_start");
assert.ok(toasts().at(-1).includes("recusou"), "refusal explained");
tree = await render();
assert.ok(buttons(tree).some((b) => text(b).includes("Parear com este PC")), "retry available after refusal");
be.deny = false; be.pairStartDelay = 0;

// the backend call fails after the PIN is shown -> state cleared, retry without reloading
be.statusThrows = true;
tree = await click("Parear com este PC");
await tick(2500);
assert.ok(toasts().at(-1).includes("Perdi a comunicação"), "lost-communication message");
tree = await render();
assert.ok(!text({ kids: tree }).includes("1234"), "PIN no longer shown");
assert.ok(buttons(tree).some((b) => text(b).includes("Parear com este PC")), "retry available after an exception");
be.statusThrows = false;

// PC accepts but Steam gives no gameId -> immediate error, no Sunshine wait, pairing undone
be.polls = 0; steam.noGameId = true;
let unpairs = count((l) => l === "unpair");
tree = await click("Parear com este PC");
await tick(4000);
assert.ok(toasts().at(-1).includes("não deu o ID"), "launch failure reported as such, not as a PIN failure");
const polls = count((l) => l === "call:pair_status");
await tick(3200);
assert.equal(count((l) => l === "call:pair_status"), polls, "no PIN polling after a launch failure");
assert.equal(count((l) => l === "unpair"), unpairs + 1, "half-done pairing undone");
tree = await render();
assert.ok(buttons(tree).some((b) => text(b).includes("Parear com este PC")), "retry available after launch failure");
steam.noGameId = false;

// Moonlight already paired -> no PIN step, straight to confirmed streaming options
be.polls = 0; be.moonlightPaired = true;
const pairOpts = count((l) => l.startsWith("opts:run com.moonlight_stream.Moonlight pair"));
r0 = runs();
tree = await click("Parear com este PC");
await tick(4500);
assert.equal(count((l) => l.startsWith("opts:run com.moonlight_stream.Moonlight pair")), pairOpts, "Moonlight pair step skipped");
assert.ok(toasts().includes("toast:Pareado! Conectando…"), "pairing finished");
assert.equal(runs(), r0 + 1, "connected once, with the streaming options");

console.log("frontend smoke test: OK (" + log.length + " events)");
process.exit(0);
