/*
 * DeckScreen — Decky Loader frontend.
 * Steam Deck como segunda tela + controle do PC (estilo Wii U GamePad).
 *
 * Built with plain `tsc` (no bundler): React, @decky/ui and the plugin API come
 * from globals that Decky Loader sets up before loading plugins.
 */

const PLUGIN_NAME = "DeckScreen";
const SHORTCUT_NAME = "DeckScreen";
const FLATPAK = "/usr/bin/flatpak";

const React = window.SP_REACT;
const h = React.createElement;
const Fragment = React.Fragment;
const { useEffect, useState } = React;
const {
  ButtonItem, PanelSection, PanelSectionRow, ToggleField, DropdownItem, SliderField,
  TextField, Field, Spinner, staticClasses, Navigation,
} = window.DFL;

const api = window.__DECKY_SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED_deckyLoaderAPIInit!.connect(1, PLUGIN_NAME);
const call = <T = any,>(method: string, ...args: any[]): Promise<T> => api.call(method, ...args);
const toast = (title: string, body: string) => api.toaster.toast({ title, body });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ types
interface HostInfo {
  id: string; ip: string; port: number; name: string; paired: boolean; mac: string;
  wired: boolean | null; capability: string;
}
interface Found { ip: string; port: number; name: string; version?: string; capability?: string }
interface DeckSettings {
  hosts: HostInfo[]; host: HostInfo | null; active: string; resolution: string; fps: number; bitrate: number;
  preset: string; codec: string; overlay: boolean; audio_on_host: boolean; absolute_touch: boolean;
  motion: "off" | "dsu" | "direct"; layout: "auto" | "desktop" | "game" | "steam"; shortcut_app_id: number;
}
interface MotionStatus {
  running: boolean; port: number; mode: string; deck_ip: string; clients?: string[];
  imu_active?: boolean; error?: string;
}
interface HostSettings {
  mode: string; position: string; scale: number; orientation: string; profile: string;
  open_app: boolean; close_app: boolean; custom: { rules: string[]; fullscreen: boolean; command: string };
}
interface HostStatus {
  display: { active: boolean; output: string | null; last_error: string | null;
             session: { width: number; height: number; fps: number; mode: string } | null };
  settings: HostSettings;
  diagnostics: { krfb: boolean; kscreen: boolean; wayland: boolean; sunshine_api: boolean; desktop: string; capability: string };
  network?: { mac?: string; wired?: boolean; wol?: string; ip?: string };
  name: string; version: string; capability: string; desktop: string;
  sunshine_update?: { current: string; latest: string; how: string };
}
interface Result<T> { ok: boolean; code?: number; data?: T; error?: string }
interface TestResult {
  ok: boolean; error?: string; tips: string[]; pc_wired: boolean | null;
  rtt: { ok: boolean; min?: number; avg?: number; max?: number; jitter?: number; lost: number; count: number };
  deck: { type: string; band?: string; signal?: number; ssid?: string; rate?: string };
}
interface Check { label: string; status: string; detail: string }

// ------------------------------------------------------------------ Steam shortcut ("DeckScreen" na biblioteca)
function overview(appId: number): any {
  try { return window.appStore?.GetAppOverviewByAppID?.(appId) ?? window.appStore?.m_mapApps?.get(appId) ?? null; }
  catch { return null; }
}

function findShortcut(): number | null {
  let found: number | null = null;
  window.appStore?.m_mapApps?.forEach((ov: any, id: number) => {
    if (found === null && ov?.display_name === SHORTCUT_NAME && ov?.BIsShortcut?.()) found = id;
  });
  return found;
}

function waitDetails(appId: number, pred: (d: any) => boolean, ms = 2500): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let reg: any;
    const finish = (v: boolean) => { if (!done) { done = true; reg?.unregister?.(); resolve(v); } };
    try {
      reg = SteamClient.Apps.RegisterForAppDetails(appId, (d: any) => { if (d && pred(d)) finish(true); });
    } catch { finish(false); }
    setTimeout(() => finish(false), ms);
  });
}

async function ensureShortcut(saved: number): Promise<number | null> {
  if (saved && overview(saved)) return saved;
  const existing = findShortcut();
  if (existing) return existing;
  const id = await SteamClient.Apps.AddShortcut(SHORTCUT_NAME, FLATPAK, "", "");
  if (typeof id !== "number") return null;
  for (let i = 0; i < 20 && !overview(id); i++) await sleep(150);
  SteamClient.Apps.SetShortcutName(id, SHORTCUT_NAME);
  await waitDetails(id, (d) => d.strDisplayName === SHORTCUT_NAME);
  return id;
}

/** "direct" turns Steam Input off (Moonlight forwards the gyro); everything else keeps Steam's default. */
function applyMotion(appId: number, motion: string) {
  try { SteamClient.Apps.SetThirdPartyControllerConfiguration(appId, motion === "direct" ? 0 : 1); } catch { /* older client */ }
}

/** Index Steam gives the Deck's built-in controls (15 on a Deck, not 0), as its own layout picker uses. */
function deckControllerIndexes(): number[] {
  const store = (window as any).ControllerStore || {};
  const list: any[] = store.m_controllerList || [];
  const deck = list.find((c) => c.eControllerType === 4) || list[0];
  const first = deck ? deck.nControllerIndex : store.m_nLastValidActiveControllerIndex;
  return [first, 15, 0].filter((v, i, a) => typeof v === "number" && a.indexOf(v) === i);
}

type LayoutState = { state: string; title?: string; url?: string; expected?: string; index?: number } | null;
let layoutState: LayoutState = null;
function setLayoutState(v: LayoutState) { layoutState = v; listeners.forEach((l) => l()); }

/**
 * Select DeckScreen's layout (desktop or game) for the shortcut, the way Steam's picker does
 * (5 arguments; with 4 Steam silently selects nothing), then read it back. In "auto" a layout
 * the user edited in Steam (autosave/workshop) is kept unless `force`.
 * States: ok | user | off | not_switched (Steam hasn't loaded the template: restart Steam) | no_controller.
 */
async function applyLayout(appId: number, force = false): Promise<LayoutState> {
  const r = await call<{ ok: boolean; url?: string; mode?: string; error?: string }>("controller_layout");
  if (!r.ok) { setLayoutState({ state: "error", title: r.error }); return layoutState; }
  if (!r.url) { setLayoutState({ state: "off" }); return layoutState; }
  const input = SteamClient.Input;
  if (!input) { setLayoutState({ state: "no_controller" }); return layoutState; }
  try {
    let idx: number | null = null;
    let cur: any = null;
    for (const i of deckControllerIndexes()) {
      cur = await input.GetConfigForAppAndController(appId, i);
      if (cur) { idx = i; break; }
    }
    if (idx === null) { setLayoutState({ state: "no_controller" }); return layoutState; }
    const read = async () => {
      const c = await input.GetConfigForAppAndController(appId, idx);
      return { url: String(c?.URL || ""), title: String(c?.Title || "") };
    };
    let now = { url: String(cur?.URL || ""), title: String(cur?.Title || "") };
    if (now.url === r.url) { setLayoutState({ state: "ok", index: idx, ...now }); return layoutState; }
    const userOwned = now.url && !now.url.startsWith("template://");
    if (userOwned && !force && r.mode === "auto") {
      setLayoutState({ state: "user", index: idx, expected: r.url, ...now });
      return layoutState;
    }
    await input.SetSelectedConfigForApp(appId, idx, r.url, false, 1);
    for (let i = 0; i < 12; i++) {
      now = await read();
      if (now.url === r.url) break;
      await sleep(250);
    }
    setLayoutState({ state: now.url === r.url ? "ok" : "not_switched", index: idx, expected: r.url, ...now });
  } catch (e) {
    setLayoutState({ state: "error", title: String(e) });
  }
  return layoutState;
}

function describeLayout(l: LayoutState): { text: string; color?: string } | null {
  if (!l) return null;
  const name = l.title ? (l.title.startsWith("#") ? l.url?.split("/").pop() : l.title) : (l.url || "");
  switch (l.state) {
    case "ok": return { text: `Layout ativo: ${name}` };
    case "user": return { text: `Você editou o layout na Steam (${name}); o DeckScreen não mexe nele. Toque em "Aplicar layout do DeckScreen" para trocar.` };
    case "not_switched": return { color: "#ffb347", text: `A Steam ainda não carregou os layouts do DeckScreen (continua em: ${name || "padrão"}). Reinicie a Steam uma vez e conecte de novo.` };
    case "no_controller": return { color: "#ffb347", text: "Não achei o controle do Deck na Steam para escolher o layout." };
    case "error": return { color: "#ff6b6b", text: `Layout: ${l.title}` };
    default: return null;
  }
}

/** Set the shortcut's launch options and wait until Steam reports exactly those (up to 2 tries). */
async function setLaunchOptions(appId: number, launchOptions: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    SteamClient.Apps.SetAppLaunchOptions(appId, launchOptions);
    if (await waitDetails(appId, (d) => d.strLaunchOptions === launchOptions, 2500 * (attempt + 1))) return true;
  }
  return false;
}

type LaunchResult = "ok" | "options_unconfirmed" | "missing_game_id";
const LAUNCH_ERRORS: Record<string, string> = {
  options_unconfirmed: "A Steam não confirmou as opções do atalho DeckScreen, então não abri o Moonlight (ele podia ir para o PC errado ou repetir o pareamento). Tente de novo.",
  missing_game_id: "A Steam não deu o ID do atalho DeckScreen e o Moonlight não abriu. Reinicie a Steam e tente de novo.",
};

/**
 * Start the shortcut only after Steam confirms the options it will use: RunGame with stale
 * options would open the previous PC, or the pairing command again.
 */
async function launchShortcut(appId: number, launchOptions: string): Promise<LaunchResult> {
  if (!(await setLaunchOptions(appId, launchOptions))) return "options_unconfirmed";
  const gameId = overview(appId)?.gameid;
  if (!gameId) return "missing_game_id";
  SteamClient.Apps.RunGame(gameId, "", -1, 100);
  return "ok";
}

function terminateShortcut(appId: number) {
  const gameId = overview(appId)?.gameid;
  if (gameId) { try { SteamClient.Apps.TerminateApp(gameId, false); } catch { /* not running */ } }
}

async function prepareShortcut(): Promise<number | null> {
  const s = await call<DeckSettings>("get_settings");
  const id = await ensureShortcut(s.shortcut_app_id);
  if (id && id !== s.shortcut_app_id) await call("save_settings", { shortcut_app_id: id });
  if (!id) toast("DeckScreen", "Não consegui criar o atalho na Steam. Reinicie a Steam e tente de novo.");
  else {
    applyMotion(id, s.motion);
    await applyLayout(id);
  }
  return id;
}

// ------------------------------------------------------------------ long tasks (outside React: survive closing the menu)
type PairState = { pin: string; requestId: string; state: string; sunshine?: string } | null;
let pairState: PairState = null;
let wakeState = "";
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
const setPair = (p: PairState) => { pairState = p; notify(); };
const setWake = (w: string) => { wakeState = w; notify(); };

// One pairing at a time: taken synchronously, before the first await, so a double tap
// can't send two requests (two PINs, two notifications on the PC).
let pairingBusy = false;

async function runPairing(): Promise<void> {
  if (pairingBusy) return;
  pairingBusy = true;
  setPair({ pin: "", requestId: "", state: "requesting" });
  let moonlightOpen: number | null = null;   // shortcut running "pair": close it on any exit
  let hostApproved = false;
  let next: "connect" | "" = "";
  try {
    next = await pairSteps((id) => { moonlightOpen = id; }, () => { hostApproved = true; });
  } catch (e) {
    console.error("DeckScreen pairing", e);
    toast("DeckScreen", "Perdi a comunicação durante o pareamento (o plugin ou o PC não respondeu). Tente de novo.");
    if (hostApproved) await call("unpair_host").catch(() => undefined);
  } finally {
    if (moonlightOpen !== null) terminateShortcut(moonlightOpen);
    setPair(null);
    pairingBusy = false;
  }
  if (next === "connect") await connect(true);
}

/** The pairing itself. Returns "connect" when everything finished; throws if a backend call fails. */
async function pairSteps(onMoonlightOpen: (appId: number | null) => void, onApproved: () => void): Promise<"connect" | ""> {
  const r = await call<{ ok: boolean; pin: string; request_id: string; launch_options: string; moonlight_paired?: boolean; error?: string }>("pair_start");
  if (!r.ok) { toast("DeckScreen", r.error || "Falha ao pedir pareamento"); return ""; }
  setPair({ pin: r.pin, requestId: r.request_id, state: "pending" });
  toast("Aceite no PC", `Confira o PIN ${r.pin} na notificação do PC e clique em Aceitar.`);

  // 1) wait for the PC's OK first: Moonlight only opens once there is something to finish
  const deadline = Date.now() + 3 * 60 * 1000;
  let state = "pending";
  while (Date.now() < deadline && state === "pending") {
    await sleep(1500);
    const st = await call<{ ok: boolean; state?: string; sunshine?: string }>("pair_status", r.request_id);
    if (st.ok && st.state) state = st.state;
    setPair({ pin: r.pin, requestId: r.request_id, state, sunshine: st.sunshine });
  }
  if (state !== "approved") {
    toast("DeckScreen", state === "denied" ? "O PC recusou o pareamento." : "Tempo esgotado. Tente parear de novo.");
    return "";
  }
  onApproved();

  // Pairing did not finish: forget the key (here and on the PC) so "Parear" is offered again.
  const abandon = async (msg: string) => {
    toast("DeckScreen", msg);
    await call("unpair_host");
    return "" as const;
  };

  // 2) Moonlight: pair only if it isn't already (re-pairing a known PC fails with "already paired")
  const appId = await prepareShortcut();
  if (!appId) { await call("unpair_host"); return ""; }   // prepareShortcut already said why
  if (!r.moonlight_paired) {
    toast("DeckScreen", "PC aceitou! Finalizando com o Moonlight…");
    const launched = await launchShortcut(appId, r.launch_options);   // Moonlight: pair <ip> --pin XXXX
    if (launched !== "ok") return abandon(LAUNCH_ERRORS[launched]);   // nothing opened: don't wait for a PIN
    onMoonlightOpen(appId);
    let sunshine = "waiting";
    const until = Date.now() + 100 * 1000;
    while (Date.now() < until && sunshine === "waiting") {
      await sleep(1500);
      const st = await call<{ ok: boolean; state?: string; sunshine?: string }>("pair_status", r.request_id);
      setPair({ pin: r.pin, requestId: r.request_id, state: "approved", sunshine: st.sunshine });
      if (st.sunshine) sunshine = st.sunshine;
    }
    await sleep(2000);
    terminateShortcut(appId);
    onMoonlightOpen(null);
    await sleep(1500);
    if (sunshine !== "ok") return abandon("O Moonlight não confirmou o PIN. Tente parear de novo.");
  }

  // 3) from now on the "DeckScreen" tile connects: only say so once Steam confirms it
  const opts = await call<string>("stream_launch_options");
  if (!opts || !(await setLaunchOptions(appId, opts))) {
    toast("DeckScreen", "Pareado, mas a Steam não confirmou as opções do atalho. Toque em Conectar para tentar de novo.");
    return "";
  }
  toast("DeckScreen", "Pareado! Conectando…");
  return "connect";
}

async function wakeAndWait(): Promise<boolean> {
  setWake("Acordando o PC…");
  const r = await call<{ ok: boolean; error?: string }>("wake_host", 90);
  setWake("");
  if (!r.ok) toast("DeckScreen", r.error || "O PC não acordou.");
  return r.ok;
}

async function connect(_online: boolean): Promise<void> {
  // Always ask the network, not the last status poll: after a drop the panel may still say "off".
  const reach = await call<{ ok: boolean; reason?: string }>("reach_host");
  if (!reach.ok) {
    if (reach.reason === "deck_offline") { toast("DeckScreen", "O Deck está sem rede. Reconecte o Wi-Fi e tente de novo."); return; }
    const s = await call<DeckSettings>("get_settings");
    if (!s.host?.mac) { toast("DeckScreen", "O PC está desligado ou fora da rede."); return; }
    if (!(await wakeAndWait())) return;
    await sleep(3000); // give Sunshine a moment after resume
  }
  const appId = await prepareShortcut();
  if (!appId) return;
  const opts = await call<string>("stream_launch_options");
  const launched = await launchShortcut(appId, opts);
  if (launched === "ok") Navigation.CloseSideMenus();
  else toast("DeckScreen", LAUNCH_ERRORS[launched]);   // menu stays open: the user can retry
}

// ------------------------------------------------------------------ UI helpers
const Row = (p: { children?: any }) => h(PanelSectionRow, null, p.children);
const Note = (p: { children?: any; color?: string }) =>
  h("div", { style: { fontSize: "12px", lineHeight: "16px", color: p.color || "#b8bcbf", padding: "2px 0 6px", whiteSpace: "pre-line" } }, p.children);
const Btn = (p: { label: string; onClick: () => any; disabled?: boolean; desc?: string }) =>
  h(Row, null, h(ButtonItem, { layout: "below", disabled: p.disabled, description: p.desc, onClick: p.onClick }, p.label));
const Toggle = (p: { label: string; desc?: string; checked: boolean; onChange: (v: boolean) => any }) =>
  h(Row, null, h(ToggleField, { label: p.label, description: p.desc, checked: p.checked, onChange: p.onChange }));
const Drop = (p: { label: string; options: { data: any; label: string }[]; value: any; onChange: (v: any) => any }) =>
  h(Row, null, h(DropdownItem, { label: p.label, rgOptions: p.options, selectedOption: p.value, onChange: (o: any) => p.onChange(o.data) }));

const Icon = () =>
  h("svg", { viewBox: "0 0 24 24", width: "1em", height: "1em", fill: "currentColor" },
    h("path", { d: "M2 5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-6v2h3v2H7v-2h3v-2H4a2 2 0 0 1-2-2V5zm2 0v9h16V5H4z" }),
    h("rect", { x: 9, y: 7, width: 6, height: 5, rx: 1 }));

const opts = (pairs: [any, string][]) => pairs.map(([data, label]) => ({ data, label }));
const MODE_OPTS = opts([["extend", "Estender (2ª tela)"], ["deck_only", "Só no Deck (desliga os monitores)"], ["mirror", "Espelhar a tela principal"]]);
const POS_OPTS = opts([["right", "À direita"], ["left", "À esquerda"], ["above", "Acima"], ["below", "Abaixo"]]);
const ORIENT_OPTS = opts([["landscape", "Horizontal"], ["portrait", "Vertical (experimental)"], ["portrait_flipped", "Vertical invertido (experimental)"]]);
const SCALE_OPTS = [1, 1.25, 1.5, 1.75, 2].map((v) => ({ data: v, label: `${Math.round(v * 100)}%` }));
const PROFILE_OPTS = opts([["desktop", "Área de trabalho"], ["cemu", "Wii U (Cemu)"], ["custom", "Personalizado"]]);
const PRESET_OPTS = opts([["low_latency", "Baixa latência"], ["balanced", "Equilibrado"], ["quality", "Qualidade (mais suave)"]]);
const CODEC_OPTS = opts([["auto", "Automático"], ["HEVC", "HEVC (recomendado)"], ["H.264", "H.264"]]);
const RES_OPTS = opts([["1280x800", "1280×800 (nativa do Deck)"], ["1920x1080", "1920×1080"], ["1920x1200", "1920×1200"], ["2560x1600", "2560×1600"]]);
const LAYOUT_OPTS = opts([["auto", "Automático (pelo perfil do PC)"], ["desktop", "Área de trabalho (R2/L2 clicam)"], ["game", "Jogo (gatilhos analógicos)"], ["steam", "Não mexer (escolho na Steam)"]]);
const MOTION_OPTS = opts([["off", "Desligado"], ["dsu", "Para emuladores (mantém o Steam Input)"], ["direct", "Direto pelo Moonlight (desliga o Steam Input)"]]);
const FPS_OPTS = opts([[30, "30"], [40, "40"], [60, "60"], [90, "90 (Deck OLED)"]]);

function describeMotion(m: MotionStatus | null): string {
  if (!m) return "";
  if (m.mode === "direct") return "O Steam Input fica desligado no atalho DeckScreen: os trackpads deixam de funcionar como mouse.";
  if (m.mode !== "dsu") return "";
  if (!m.running) return `Não consegui abrir a porta UDP ${m.port}.`;
  const lines = [`No emulador do PC (Cemu, Dolphin, Ryujinx…): fonte de movimento DSU/cemuhook em ${m.deck_ip || "IP do Deck"}:${m.port}.`];
  if (m.error) lines.push("⚠ " + m.error);
  if (m.clients && m.clients.length) {
    lines.push(`Conectado: ${m.clients.join(", ")}`);
    if (!m.imu_active) lines.push("⚠ A Steam não está mandando o giroscópio: no layout do controle do DeckScreen, use o giroscópio em alguma ação (ex.: \"como mouse\" ativado por um botão que você não usa).");
  }
  return lines.join("\n");
}

function describeTest(t: TestResult): string {
  const lines: string[] = [];
  if (t.rtt.ok) lines.push(`Ida e volta: média ${t.rtt.avg} ms (mín ${t.rtt.min}, máx ${t.rtt.max}, variação ${t.rtt.jitter})`);
  if (t.rtt.lost) lines.push(`Perdidos: ${t.rtt.lost}/${t.rtt.count}`);
  if (t.deck.type === "wifi") lines.push(`Deck: Wi-Fi ${t.deck.band} · sinal ${t.deck.signal}% · ${t.deck.rate || ""}`);
  else if (t.deck.type === "ethernet") lines.push("Deck: cabo (dock)");
  if (t.pc_wired !== null && t.pc_wired !== undefined) lines.push(`PC: ${t.pc_wired ? "cabo" : "Wi-Fi"}`);
  return lines.concat(t.tips.map((x) => "• " + x)).join("\n");
}

// ------------------------------------------------------------------ main panel
function Content() {
  const [s, setS] = useState(null as DeckSettings | null);
  const [status, setStatus] = useState(null as Result<HostStatus> | null);
  const [moonlight, setMoonlight] = useState(null as boolean | null);
  const [mlUpdate, setMlUpdate] = useState(null as { current?: string; latest?: string; available?: boolean } | null);
  const [busy, setBusy] = useState("");
  const [found, setFound] = useState(null as Found[] | null);
  const [ip, setIp] = useState("");
  const [adding, setAdding] = useState(false);
  const [, force] = useState(0);
  const [rulesText, setRulesText] = useState(null as string | null);
  const [cmdText, setCmdText] = useState(null as string | null);
  const [test, setTest] = useState(null as TestResult | null);
  const [checks, setChecks] = useState(null as Check[] | null);
  const [showVideo, setShowVideo] = useState(false);
  const [motion, setMotion] = useState(null as MotionStatus | null);

  const refresh = async () => {
    const ns = await call<DeckSettings>("get_settings");
    setS(ns);
    if (ns.host && ns.host.paired) {
      let st = await call<Result<HostStatus>>("host_status");
      if (!st.ok && (await call<{ ok: boolean; moved?: boolean }>("reach_host")).moved)
        st = await call<Result<HostStatus>>("host_status");
      setStatus(st);
    } else setStatus(null);
    setMotion(ns.motion === "off" ? null : await call<MotionStatus>("motion_status"));
  };

  useEffect(() => {
    refresh();
    call<{ installed: boolean }>("moonlight_status").then((m) => {
      setMoonlight(m.installed);
      if (m.installed) call<any>("moonlight_update_check").then((u) => u && u.ok && setMlUpdate(u));
    });
    const l = () => force((n: number) => n + 1);
    listeners.add(l);
    const t = setInterval(refresh, 4000);
    return () => { clearInterval(t); listeners.delete(l); };
  }, []);

  const withBusy = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try { await fn(); } finally { setBusy(""); }
  };

  if (!s) return h(PanelSection, null, h(Row, null, h(Spinner, { style: { height: "32px" } })));

  const updateDeck = async (patch: any) => {
    const ns = await call<DeckSettings>("save_settings", patch);
    setS(ns);
    if (("layout" in patch || "motion" in patch) && ns.shortcut_app_id)
      await applyLayout(ns.shortcut_app_id, patch.layout === "desktop" || patch.layout === "game");
    if ("motion" in patch) {
      if (ns.shortcut_app_id) applyMotion(ns.shortcut_app_id, ns.motion);
      setMotion(ns.motion === "off" ? null : await call<MotionStatus>("motion_status"));
    }
  };

  // ---------- Moonlight
  const updateMoonlight = () => withBusy("ml-update", async () => {
    toast("DeckScreen", "Atualizando o Moonlight… pode levar alguns minutos.");
    const r = await call<{ ok: boolean; error?: string; before?: string; after?: string; changed?: boolean }>("update_moonlight");
    if (!r.ok) { toast("DeckScreen", r.error || "Falha ao atualizar o Moonlight"); return; }
    toast("DeckScreen", r.changed ? `Moonlight atualizado: ${r.before} → ${r.after}` : `O Moonlight já está na versão mais nova (${r.after}).`);
    setMlUpdate({ current: r.after, available: false });
  });
  const moonlightUpdate = moonlight && mlUpdate?.available && h(PanelSection, { title: "Moonlight" },
    h(Row, null, h(Note, null, `Atualização disponível: ${mlUpdate.current || "?"} → ${mlUpdate.latest}`)),
    h(Btn, { label: busy === "ml-update" ? "Atualizando…" : "Atualizar Moonlight", disabled: !!busy || !!status?.data?.display.active, onClick: updateMoonlight }),
  );
  const moonlightSection = moonlight === false && h(PanelSection, { title: "Moonlight" },
    h(Row, null, h(Note, null, "O DeckScreen usa o Moonlight para receber a tela do PC. Ele ainda não está instalado.")),
    h(Btn, {
      label: busy === "moonlight" ? "Instalando…" : "Instalar Moonlight", disabled: !!busy,
      onClick: () => withBusy("moonlight", async () => {
        toast("DeckScreen", "Instalando o Moonlight (Flathub)… pode levar alguns minutos.");
        const r = await call<{ ok: boolean; error?: string }>("install_moonlight");
        if (r.ok) { setMoonlight(true); toast("DeckScreen", "Moonlight instalado!"); }
        else toast("Falha ao instalar o Moonlight", r.error || "erro desconhecido");
      }),
    }));

  // ---------- choose / add a PC
  if (!s.host || adding) {
    const addHost = (addr: string, port: number) => withBusy("add", async () => {
      const r = await call<{ ok: boolean; error?: string }>("add_host", addr, port);
      if (!r.ok) toast("DeckScreen", r.error || "Erro");
      else { setAdding(false); setFound(null); setIp(""); await refresh(); }
    });
    return h(Fragment, null,
      moonlightSection, moonlightUpdate,
      h(PanelSection, { title: s.hosts.length ? "Adicionar PC" : "1. Escolha o PC" },
        h(Row, null, h(Note, null, "Instale o DeckScreen no PC (AppImage ou install.sh) e deixe-o ligado na mesma rede.")),
        h(Btn, {
          label: busy === "discover" ? "Procurando…" : "Procurar PC na rede", disabled: !!busy,
          onClick: () => withBusy("discover", async () => setFound(await call<Found[]>("discover"))),
        }),
        found && found.length === 0 && h(Row, null, h(Note, null, "Nenhum PC encontrado. Digite o IP abaixo.")),
        ...((found as Found[] | null) || []).map((f: Found) => h(Btn, {
          label: `Usar ${f.name}`, desc: `${f.ip}${f.capability === "mirror" ? " · só espelha" : ""}`, disabled: !!busy,
          onClick: () => addHost(f.ip, f.port),
        })),
        h(Row, null, h(TextField, { label: "IP do PC", value: ip, placeholder: "192.168.0.10", onChange: (e: any) => setIp(e.target.value) })),
        h(Btn, { label: "Usar este IP", disabled: !!busy || !ip.trim(), onClick: () => addHost(ip.trim(), 47555) }),
        s.hosts.length > 0 && h(Btn, { label: "Cancelar", onClick: () => setAdding(false) })));
  }

  const host = s.host;
  const pcPicker = s.hosts.length > 1 && h(Drop, {
    label: "PC", options: s.hosts.map((x) => ({ data: x.id, label: x.name })), value: s.active,
    onChange: async (id: string) => { await call("select_host", id); setStatus(null); setTest(null); setChecks(null); await refresh(); },
  });

  // ---------- pair
  if (!host.paired) {
    const pair = pairState;
    return h(Fragment, null,
      moonlightSection, moonlightUpdate,
      h(PanelSection, { title: "2. Parear" },
        pcPicker,
        h(Row, null, h(Field, { label: host.name, description: host.ip })),
        pair
          ? h(Fragment, null,
              pair.state === "requesting" && h(Row, null, h(Note, null, "Solicitando pareamento…")),
              pair.pin && h(Row, null, h("div", { style: { fontSize: "40px", fontWeight: "bold", textAlign: "center", letterSpacing: "8px" } }, pair.pin)),
              pair.state !== "requesting" && h(Row, null, h(Note, null, pair.state === "approved"
                ? "PC aceitou. Finalizando o pareamento do Moonlight…"
                : "No PC, clique em “Aceitar” na notificação (confira se o PIN é este). Sem notificação? Use o widget DeckScreen na bandeja ou rode: deckscreen-host accept")))
          : h(Btn, { label: "Parear com este PC", disabled: !!busy || moonlight === false, onClick: () => { runPairing().then(refresh); } }),
        h(Btn, { label: "Adicionar outro PC", disabled: !!pair, onClick: () => setAdding(true) }),
        h(Btn, {
          label: "Remover este PC", disabled: !!busy || !!pair,
          onClick: () => withBusy("forget", async () => { await call("forget_host", host.id); await refresh(); }),
        })));
  }

  // ---------- connected
  const st = status?.ok ? status.data! : null;
  const hs = st?.settings;
  const active = !!st?.display.active;
  const online = !!st;
  const capability = st?.capability || host.capability;
  const updateHost = async (patch: any) => {
    const r = await call<Result<HostSettings>>("host_update_settings", patch);
    if (!r.ok) toast("DeckScreen", r.error || "Erro ao salvar no PC");
    if ("profile" in patch && s && s.shortcut_app_id && s.layout === "auto") await applyLayout(s.shortcut_app_id);
    await refresh();
  };

  const warnings: string[] = [];
  if (st) {
    if (capability === "mirror") {
      warnings.push(st.desktop === "gnome"
        ? "No GNOME o Deck espelha a tela por enquanto. Virar monitor extra depende de uma opção proposta ao Sunshine oficial; quando ela sair, o DeckScreen ativa sozinho."
        : `Este PC (${st.desktop}) só espelha a tela: para virar monitor extra use KDE Plasma Wayland, GNOME ou Hyprland.`);
    }
    if (st.diagnostics.desktop === "kde" && !st.diagnostics.krfb) warnings.push("PC sem o pacote krfb (tela virtual).");
    if (!st.diagnostics.sunshine_api) warnings.push("O DeckScreen do PC não acessa o Sunshine (parado ou senha errada: rode 'deckscreen-host install').");
    if (st.display.last_error) warnings.push(st.display.last_error);
  }
  const statusLine = status === null ? "Verificando…"
    : st ? (active && st.display.session
        ? `Tela do Deck ativa · ${st.display.session.width}×${st.display.session.height} @ ${st.display.session.fps}`
        : `Online · ${host.ip}${host.wired === false ? " · PC no Wi-Fi" : ""}`)
    : (wakeState || status.error || "Offline");

  return h(Fragment, null,
    moonlightSection, moonlightUpdate,
    h(PanelSection, { title: "PC" },
      pcPicker,
      h(Row, null, h(Field, { label: st ? st.name : host.name, description: statusLine })),
      ...warnings.map((w) => h(Row, null, h(Note, { color: "#ffb84d" }, `⚠ ${w}`))),
      h(Btn, {
        label: busy === "connect" ? (wakeState || "Abrindo…") : !online && host.mac ? "Ligar o PC e conectar" : active ? "Reabrir tela" : "Conectar",
        disabled: !!busy || moonlight === false || (!online && !host.mac),
        onClick: () => withBusy("connect", () => connect(online)),
      }),
      !online && host.mac && h(Btn, {
        label: busy === "wake" ? "Acordando…" : "Só ligar o PC (Wake-on-LAN)", disabled: !!busy,
        onClick: () => withBusy("wake", async () => { if (await wakeAndWait()) await refresh(); }),
      }),
      online && h(Btn, {
        label: "Encerrar", disabled: !!busy,
        onClick: () => withBusy("stop", async () => {
          await call("host_stop");
          if (s.shortcut_app_id) terminateShortcut(s.shortcut_app_id);
          await refresh();
        }),
      })),

    hs && capability !== "mirror" && h(PanelSection, { title: "Tela no PC" },
      h(Drop, { label: "Modo", options: MODE_OPTS, value: hs.mode, onChange: (v) => updateHost({ mode: v }) }),
      hs.mode === "extend" && h(Drop, { label: "Posição do Deck", options: POS_OPTS, value: hs.position, onChange: (v) => updateHost({ position: v }) }),
      hs.mode !== "mirror" && h(Drop, { label: "Escala", options: SCALE_OPTS, value: hs.scale, onChange: (v) => updateHost({ scale: v }) }),
      h(Drop, { label: "Orientação", options: ORIENT_OPTS, value: hs.orientation, onChange: (v) => updateHost({ orientation: v }) }),
      h(Row, null, h(Note, null, st?.desktop === "gnome"
        ? "Mudanças valem na próxima conexão. No GNOME, trocar de/para Espelhar reinicia o Sunshine no PC. Na 1ª conexão, aceite no PC o \"Compartilhar tela\" escolhendo \"Monitor virtual\" e marcando \"Lembrar\"."
        : "Mudanças valem na próxima conexão."))),

    hs && h(PanelSection, { title: "Perfil" },
      h(Drop, { label: "Perfil", options: PROFILE_OPTS, value: hs.profile, onChange: (v) => updateHost({ profile: v }) }),
      hs.profile === "cemu" && h(Row, null, h(Note, null,
        "Modo Wii U: a janela “GamePad View” do Cemu vai para o Deck em tela cheia. No Cemu, ative Options → Separate GamePad view.")),
      hs.profile !== "desktop" && st?.desktop === "gnome" && h(Row, null, h(Note, { color: "#ffb84d" },
        "No GNOME as janelas não podem ser movidas automaticamente: leve a janela para o Deck com Super+Shift+→ (ou arraste).")),
      hs.profile !== "desktop" && h(Toggle, { label: "Abrir o app ao conectar", checked: hs.open_app, onChange: (v) => updateHost({ open_app: v }) }),
      hs.profile !== "desktop" && h(Toggle, { label: "Fechar o app ao desconectar", checked: hs.close_app, onChange: (v) => updateHost({ close_app: v }) }),
      hs.profile === "custom" && h(Fragment, null,
        h(Row, null, h(TextField, {
          label: "Janelas para o Deck (títulos, separados por vírgula)", value: rulesText ?? hs.custom.rules.join(", "),
          onChange: (e: any) => setRulesText(e.target.value),
        })),
        h(Row, null, h(TextField, {
          label: "Comando do app (opcional)", value: cmdText ?? hs.custom.command, placeholder: "melonDS",
          onChange: (e: any) => setCmdText(e.target.value),
        })),
        h(Toggle, { label: "Janelas em tela cheia", checked: hs.custom.fullscreen, onChange: (v) => updateHost({ custom: { fullscreen: v } }) }),
        h(Btn, {
          label: "Salvar perfil",
          onClick: async () => {
            await updateHost({ custom: {
              rules: (rulesText ?? hs.custom.rules.join(", ")).split(",").map((x: string) => x.trim()).filter(Boolean),
              command: cmdText ?? hs.custom.command,
            } });
            setRulesText(null); setCmdText(null);
            toast("DeckScreen", "Perfil salvo no PC.");
          },
        }))),

    h(PanelSection, { title: "Deck" },
      h(Drop, { label: "Latência", options: PRESET_OPTS, value: s.preset, onChange: (v) => updateDeck({ preset: v }) }),
      h(Toggle, { label: "Mostrar medidor de atraso", desc: "Sobreposição do Moonlight com o tempo de rede e decodificação.", checked: s.overlay, onChange: (v) => updateDeck({ overlay: v }) }),
      h(Toggle, { label: "Toque = clique direto", desc: "Tocar na tela clica onde você tocou.", checked: s.absolute_touch, onChange: (v) => updateDeck({ absolute_touch: v }) }),
      h(Toggle, { label: "Som no PC", desc: "Desligado: o som sai no Deck.", checked: s.audio_on_host, onChange: (v) => updateDeck({ audio_on_host: v }) }),
      h(Drop, { label: "Controles", options: LAYOUT_OPTS, value: s.layout, onChange: (v) => updateDeck({ layout: v }) }),
      (() => { const d = describeLayout(layoutState); return d && h(Row, null, h(Note, { color: d.color }, d.text)); })(),
      s.layout !== "steam" && s.shortcut_app_id ? h(Btn, {
        label: "Aplicar layout do DeckScreen", disabled: !!busy,
        onClick: () => withBusy("layout", async () => { await applyLayout(s.shortcut_app_id, true); }),
      }) : null,
      layoutState?.state === "not_switched" && h(Btn, {
        label: "Reiniciar a Steam", disabled: !!busy,
        onClick: () => { try { SteamClient.User.StartRestart(false); } catch { toast("DeckScreen", "Reinicie a Steam pelo menu de energia."); } },
      }),
      h(Drop, { label: "Giroscópio", options: MOTION_OPTS, value: s.motion, onChange: (v) => updateDeck({ motion: v }) }),
      motion && h(Row, null, h(Note, null, describeMotion(motion))),
      moonlight && !mlUpdate?.available && h(Btn, {
        label: busy === "ml-check" ? "Procurando…" : `Moonlight ${mlUpdate?.current || ""}: procurar atualização`.replace("  ", " "),
        disabled: !!busy,
        onClick: () => withBusy("ml-check", async () => {
          const u = await call<any>("moonlight_update_check", true);
          if (!u.ok) { toast("DeckScreen", u.error || "Não consegui consultar o Flathub"); return; }
          setMlUpdate(u);
          if (!u.available) toast("DeckScreen", `O Moonlight já está na versão mais nova (${u.current}).`);
        }),
      }),
      h(Toggle, { label: "Opções de vídeo", checked: showVideo, onChange: setShowVideo }),
      showVideo && h(Fragment, null,
        h(Drop, { label: "Codec", options: CODEC_OPTS, value: s.codec, onChange: (v) => updateDeck({ codec: v }) }),
        h(Drop, { label: "Resolução", options: RES_OPTS, value: s.resolution, onChange: (v) => updateDeck({ resolution: v }) }),
        h(Drop, { label: "FPS", options: FPS_OPTS, value: s.fps, onChange: (v) => updateDeck({ fps: v }) }),
        h(Row, null, h(SliderField, {
          label: "Bitrate", value: Math.round(s.bitrate / 1000), min: 5, max: 80, step: 5, showValue: true, valueSuffix: " Mbps",
          onChange: (v: number) => updateDeck({ bitrate: v * 1000 }),
        })))),

    h(PanelSection, { title: "Rede e diagnóstico" },
      h(Btn, {
        label: busy === "test" ? "Testando…" : "Testar conexão", disabled: !!busy,
        onClick: () => withBusy("test", async () => setTest(await call<TestResult>("test_connection"))),
      }),
      test && h(Row, null, h(Note, null, test.ok ? describeTest(test) : test.error)),
      st?.sunshine_update && h(Row, null, h(Note, { color: "#ffb347" },
        `Sunshine ${st.sunshine_update.current} → ${st.sunshine_update.latest} disponível. No PC, rode: ${st.sunshine_update.how}`)),
      h(Btn, {
        label: busy === "doctor" ? "Verificando…" : "Diagnóstico do PC", disabled: !!busy || !online,
        onClick: () => withBusy("doctor", async () => {
          const r = await call<Result<{ checks: Check[] }>>("host_doctor");
          if (r.ok && r.data) setChecks(r.data.checks); else toast("DeckScreen", r.error || "Falhou");
        }),
      }),
      checks && h(Row, null, h(Note, null, checks.map((c: Check) =>
        `${c.status === "ok" ? "✔" : c.status === "warn" ? "!" : "✘"} ${c.label}: ${c.detail}`).join("\n"))),
      h(Btn, { label: "Adicionar outro PC", onClick: () => setAdding(true) }),
      h(Btn, {
        label: "Esquecer este PC", disabled: !!busy,
        onClick: () => withBusy("forget", async () => { await call("forget_host", host.id); setStatus(null); await refresh(); }),
      })));
}

export default function () {
  return {
    name: PLUGIN_NAME,
    titleView: h("div", { className: staticClasses.Title }, "DeckScreen"),
    content: h(Content, null),
    icon: h(Icon, null),
    onDismount() { listeners.clear(); },
  };
}
