//==================================================================
// CONFIG
//==================================================================
// The sheet address and passcode are entered in the app's Settings and stay on
// the phone. Never write them in this file.

// Starter categories, used until the phone is linked to a sheet that has its own.
// The fixed ids mean that sending them twice cannot create copies.
const DEFAULT_CATEGORIES = [
  { id: "starter-food",       name: "food",       color: "#ff6b6b" },
  { id: "starter-commute",    name: "commute",    color: "#8e8e93" },
  { id: "starter-grocery",    name: "grocery",    color: "#4a8c3a" },
  { id: "starter-drink",      name: "drink",      color: "#1ab7d4" },
  { id: "starter-shopping",   name: "shopping",   color: "#e8a5a5" },
  { id: "starter-daily-life", name: "daily life", color: "#8b7fff" },
  { id: "starter-billing",    name: "Billing",    color: "#5a8bb5" },
  { id: "starter-rental",     name: "Rental",     color: "#2d7a85" },
].map((c, i) => ({ ...c, sortOrder: i }));

// Color palette for category creation
const COLOR_PALETTE = [
  "#8e8e93", "#2d7a85", "#1ab7d4", "#5a8bb5", "#4dbb84", "#4a8c3a",
  "#5a8a3a", "#7a96b8", "#3a6a8c", "#2563eb", "#3a3aaa", "#8b7fff",
  "#a39cff", "#b964c7", "#7a3a7a", "#9c2a4d", "#6b1f3a", "#ff6b6b",
  "#e8704a", "#d96e8c", "#e8a5a5", "#ff9f0a", "#e8b73a", "#a8d92a",
];

const BATCH_SIZE = 40;
const REQUEST_TIMEOUT_MS = 45000;
const RETRY_MS = 60000;
const UNASSIGNED = "(unassigned)";
const NO_DATE = "0000-00";

//==================================================================
// DATA
//==================================================================
// base:      what the sheet held at the last sync
// localCats: categories the sheet has not confirmed yet
// ops:       changes made here that the sheet has not confirmed yet, in order
// What the screen shows is always base + localCats + ops (see rebuild), so a
// sync can never hide a change that has not been saved.
let data = { base: { entries: [], categories: [] }, localCats: [], ops: [], lastSync: null };
let link = { url: "", passcode: "" };

let state = {
  view: "track",      // "track" | "review" | "detail"
  entries: [],
  categories: [],     // includes deleted ones, for old expenses
  month: null,        // month open in Review, like "2026-12"
  detail: null,       // what the detail list shows: { type, id }, see LISTS
  syncing: false,
  syncError: null,    // { badge, message }

  overlay: null,      // "entry" | "category" | "actions" | "settings"
  editEntryId: null,
  activeCategoryId: null,
  amountExpr: "",
  entryName: "",
  entryDate: "",      // what the date field holds
  entryTime: null,    // exact time behind it, kept unless the field is changed
  catEditorTarget: null,
  catEditorName: "",
  catEditorColor: COLOR_PALETTE[10],
  actionSheetCat: null,
};

const DATA_KEY = "expense_tracker_v3";
const LINK_KEY = "expense_tracker_link";
const OLD_KEY = "expense_tracker_v2";
const THEME_KEY = "expense_tracker_theme";

function readJson(key) {
  try { return JSON.parse(localStorage.getItem(key)); }
  catch (e) { console.warn("Could not read " + key, e); return null; }
}
function saveLocal() {
  try { localStorage.setItem(DATA_KEY, JSON.stringify(data)); }
  catch (e) { console.warn("Save failed", e); toast("This phone could not save the change"); }
}
function loadLocal() {
  link = { ...link, ...readJson(LINK_KEY) };
  const saved = readJson(DATA_KEY);
  if (saved) { data = { ...data, ...saved }; return; }
  const old = readJson(OLD_KEY);
  if (old) data = fromOldVersion(old);
  if (data.localCats.length === 0) data.localCats = DEFAULT_CATEGORIES.map(c => ({ ...c }));
  saveLocal();
}

// Carries over what the previous version kept on this phone, unsent items included.
function fromOldVersion(old) {
  const queue = old.queue || [];
  const queued = new Set(queue.map(e => e.id));
  const used = new Set([...(old.entries || []), ...queue].map(e => e.category));
  const ops = [];
  for (const m of old.catQueue || []) {
    const cat = m.category || (old.categories || []).find(c => c.id === m.id);
    if (m.action === "deleteCategory") {
      ops.push({ opId: makeId(), type: "deleteCategory", category: cat || { id: m.id, name: "(deleted)", color: "#666666", sortOrder: 0 } });
    } else if (cat) {
      // The old version could queue the starter categories many times over.
      const repeated = m.action === "addCategory" && !used.has(cat.id) &&
        DEFAULT_CATEGORIES.some(d => d.name === cat.name && d.color === cat.color);
      if (!repeated) ops.push({ opId: makeId(), type: "saveCategory", category: { ...cat } });
    }
  }
  for (const entry of queue) ops.push({ opId: makeId(), type: "addEntry", entry });
  return {
    base: { entries: (old.entries || []).filter(e => !queued.has(e.id)), categories: [] },
    localCats: old.categories || [],
    ops,
    lastSync: null,
  };
}

// Works out what to show: the sheet's copy with this phone's own changes on top.
function rebuild() {
  const entries = new Map(data.base.entries.map(e => [e.id, e]));
  const cats = new Map(data.base.categories.map(c => [c.id, c]));
  for (const c of data.localCats) if (!cats.has(c.id)) cats.set(c.id, c);
  for (const op of data.ops) {
    const flag = { pending: true, error: op.error };
    if (op.type === "addEntry") entries.set(op.entry.id, { ...op.entry, ...flag });
    else if (op.type === "updateEntry") { if (entries.has(op.entry.id)) entries.set(op.entry.id, { ...op.entry, ...flag }); }
    else if (op.type === "deleteEntry") entries.delete(op.id);
    else if (op.type === "saveCategory") cats.set(op.category.id, { deleted: cats.get(op.category.id)?.deleted, ...op.category });
    else if (op.type === "deleteCategory") cats.set(op.category.id, { ...op.category, deleted: true });
  }
  state.entries = [...entries.values()];
  state.categories = [...cats.values()].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
}

function change(op) {
  data.ops.push({ opId: makeId(), ...op });
  rebuild();
  saveLocal();
  sync();
}

//==================================================================
// SYNC
//==================================================================
class SyncError extends Error {
  constructor(badge, message) { super(message); this.badge = badge; }
}

const SERVER_ERRORS = {
  BAD_PASSCODE: ["check settings", "The passcode does not match the one in your Google script."],
  NO_PASSCODE: ["check settings", "Your Google script has no passcode yet. Add PASSCODE, at least 16 characters, in its Script properties."],
  BUSY: ["will retry", "Another sync was still running. The app will try again."],
};

async function callScript(payload) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
  let text;
  try {
    // Sent as plain text on purpose: Apps Script cannot answer the extra
    // permission request that browsers make before sending JSON.
    const res = await fetch(link.url, {
      method: "POST",
      body: JSON.stringify({ ...payload, passcode: link.passcode }),
      signal: abort.signal,
    });
    text = await res.text();
  } catch (e) {
    if (abort.signal.aborted) throw new SyncError("will retry", "Google took too long to answer. The app will try again.");
    throw await explainNoAnswer();
  } finally {
    clearTimeout(timer);
  }

  let reply;
  try { reply = JSON.parse(text); }
  catch (e) { throw new SyncError("check settings", "The address did not open your Google script. Check that it is the Web app address and ends in /exec."); }
  if (reply.ok) return reply;
  if (SERVER_ERRORS[reply.code]) throw new SyncError(...SERVER_ERRORS[reply.code]);
  if (!reply.code) throw new SyncError("check settings", "This address runs an older version of the Google script. Publish the new version, then try again.");
  throw new SyncError("sync problem", "Google reported a problem: " + reply.error);
}

// Browsers report "no internet" and "Google refused" the same way. A second
// request that ignores the answer tells them apart.
async function explainNoAnswer() {
  try {
    if (navigator.onLine === false) throw new Error("offline");
    await fetch(link.url, { mode: "no-cors", signal: AbortSignal.timeout?.(10000) });
  } catch (e) {
    return new SyncError("offline", "No connection to Google. Your changes are kept on this phone and will be sent later.");
  }
  return new SyncError("check settings", "Google refused the request. In the script's deployment, set \"Who has access\" to \"Anyone\", and check the address.");
}

function isLinked() { return !!(link.url && link.passcode); }

let retryTimer;
async function sync() {
  if (!isLinked() || state.syncing) { refresh(); return; }
  clearTimeout(retryTimer);
  state.syncing = true;
  for (const op of data.ops) delete op.error; // give refused changes another try
  refresh();
  let usedLink;
  try {
    // Go round again if changes, or new settings, arrived in the meantime.
    do { usedLink = link; await syncOnce(); } while (usedLink !== link || data.ops.some(op => !op.error));
    state.syncError = null;
  } catch (e) {
    if (usedLink !== link) { state.syncing = false; return sync(); }
    if (!(e instanceof SyncError)) console.error(e);
    state.syncError = e instanceof SyncError ? e : new SyncError("sync problem", "Something went wrong: " + e.message);
    if (data.ops.length) retryTimer = setTimeout(sync, RETRY_MS);
  }
  state.syncing = false;
  refresh();
}

async function syncOnce() {
  const batch = data.ops.filter(op => !op.error).slice(0, BATCH_SIZE);
  const needed = categoriesInUse();
  const seeds = data.localCats.map(c => ({ ...c, needed: needed.has(c.id) }));
  const reply = await callScript({ action: "sync", ops: batch, seeds, have: data.base.version });

  const results = new Map(reply.results.map(r => [r.opId, r]));
  if (batch.some(op => !results.has(op.opId))) throw new Error("the reply was incomplete");
  data.ops = data.ops.filter(op => !results.get(op.opId)?.ok);
  for (const op of data.ops) {
    const result = results.get(op.opId);
    if (result) op.error = result.error || "refused";
  }
  // The script leaves the list out when it is the same as the one kept here.
  if (!reply.unchanged) data.base = { entries: reply.entries, categories: reply.categories, version: reply.version };
  // Keep a starter category only if a change made during this sync uses it.
  const known = new Set(data.base.categories.map(c => c.id));
  const stillNeeded = categoriesInUse();
  data.localCats = data.localCats.filter(c => !known.has(c.id) && stillNeeded.has(c.id));
  data.lastSync = new Date().toISOString();
  rebuild();
  saveLocal();
}

// Categories that unsent expenses refer to.
function categoriesInUse() {
  return new Set(data.ops.filter(op => op.entry).map(op => op.entry.category));
}

//==================================================================
// CHANGES
//==================================================================
function addEntry(entry) { change({ type: "addEntry", entry }); }
function updateEntry(entry) { change({ type: "updateEntry", entry }); }
function deleteEntry(id) {
  // Earlier unsent changes to this expense no longer matter.
  data.ops = data.ops.filter(op => op.entry?.id !== id);
  change({ type: "deleteEntry", id });
}

function plainCategory(c) { return { id: c.id, name: c.name, color: c.color, sortOrder: c.sortOrder || 0 }; }
function createCategory(name, color) {
  const sortOrder = Math.max(-1, ...state.categories.map(c => c.sortOrder || 0)) + 1;
  change({ type: "saveCategory", category: { id: makeId(), name: name.trim(), color, sortOrder } });
}
function updateCategory(id, updates) {
  const cat = getCategory(id);
  if (cat) change({ type: "saveCategory", category: { ...plainCategory(cat), ...updates } });
}
function deleteCategory(id) {
  const cat = getCategory(id);
  if (cat) change({ type: "deleteCategory", category: plainCategory(cat) });
}

//==================================================================
// HELPERS
//==================================================================
function makeId() { return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8); }
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function fmtMoney(n) { return Math.round(n).toLocaleString(); }
function fmtMoney2(n) { return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function getCategory(id) { return state.categories.find(c => c.id === id); }
function activeCategories() { return state.categories.filter(c => !c.deleted); }
function catColor(c) { return c && /^#[0-9a-f]{3,8}$/i.test(c.color) ? c.color : "#666666"; }
function catName(c) { return c ? c.name + (c.deleted ? " (deleted)" : "") : "No category"; }
// Expenses whose category is not in the sheet at all are grouped together.
function groupId(e) { return getCategory(e.category) ? e.category : UNASSIGNED; }

// Everything that can appear in a total: active categories, then deleted ones
// and "No category" when an expense still uses them.
function groups() {
  const used = new Set(state.entries.map(groupId));
  const list = state.categories.filter(c => !c.deleted || used.has(c.id))
    .map(c => ({ id: c.id, name: catName(c), color: catColor(c) }));
  if (used.has(UNASSIGNED)) list.push({ id: UNASSIGNED, name: "No category", color: "#666666" });
  return list;
}

function monthOf(d) {
  if (isNaN(d)) return NO_DATE;
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}
function currentMonth() { return monthOf(new Date()); }
function entryMonth(e) { return monthOf(new Date(e.date)); }
function monthLabel(ym) {
  if (ym === NO_DATE) return "No date";
  const [y, m] = ym.split("-").map(Number);
  const months = ["January","February","March","April","May","June","July","August","September","October","November","December"];
  return months[m-1] + " " + y;
}
function addMonths(ym, n) {
  const [y, m] = ym.split("-").map(Number);
  return monthOf(new Date(y, m - 1 + n, 1));
}
function monthName(ym) { return monthLabel(ym).split(" ")[0]; }
function shortMonth(ym) { return monthName(ym).slice(0, 3); }
function sum(entries) { return entries.reduce((total, e) => total + e.amount, 0); }
function totalsByGroup(entries) {
  const totals = {};
  for (const e of entries) totals[groupId(e)] = (totals[groupId(e)] || 0) + e.amount;
  return totals;
}
function entriesIn(ym) { return state.entries.filter(e => entryMonth(e) === ym); }
// Local time in the form that a date and time field expects.
function toDateField(iso) {
  let d = new Date(iso);
  if (isNaN(d)) d = new Date();
  const pad = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function evalExpression(expr) {
  const sanitized = expr.replace(/[^0-9+\-*/.]/g, "")
    .replace(/[+\-*/.]+$/, "")                  // "35+" means 35 so far
    .replace(/(^|[^0-9.])0+(?=\d)/g, "$1");     // "05" means 5
  if (!sanitized) return 0;
  const [first, ...rest] = sanitized.match(/[\d.]+|[+\-*/]/g);
  let total = 0, term = Number(first); // × and ÷ go into the term, + and − start a new one
  for (let i = 0; i < rest.length; i += 2) {
    const n = Number(rest[i + 1]);
    if (rest[i] === "*") term *= n;
    else if (rest[i] === "/") term /= n;
    else { total += term; term = rest[i] === "+" ? n : -n; }
  }
  const result = total + term;
  return isFinite(result) ? result : 0;
}

//==================================================================
// RENDER ROUTER
//==================================================================
const app = document.getElementById("app");
function render() {
  if (state.view === "track") renderTrack();
  else if (state.view === "review") renderReview();
  else renderDetail();
  document.querySelectorAll("[data-tab]").forEach(b => { b.onclick = () => openTab(b.dataset.tab); });
  renderOverlay();
}

function openTab(view) {
  state.view = view;
  state.month = currentMonth();
  render();
}
function tabBar() {
  const on = state.view === "track" ? "track" : "review";
  const tab = (id, name) => `<button class="tab ${id === on ? "on" : ""}" data-tab="${id}" ${id === on ? 'aria-current="page"' : ""}>${name}</button>`;
  return `<nav class="tabs">${tab("track", "Track")}${tab("review", "Review")}</nav>`;
}

// Used by the background sync. It leaves an open sheet alone, so that syncing
// never interrupts typing; closing the sheet draws the latest data.
function refresh() {
  if (!state.overlay) {
    const top = document.querySelector(".view")?.scrollTop || 0;
    render();
    document.querySelector(".view").scrollTop = top;
    return;
  }
  const badge = document.getElementById("syncBadge");
  if (badge) badge.outerHTML = syncBadge();
  const status = document.getElementById("linkStatus");
  if (status) status.outerHTML = linkStatus();
}

function syncBadge() {
  const refused = data.ops.filter(op => op.error).length;
  let text = "", cls = "";
  if (!isLinked()) { text = "not linked"; cls = "queued"; }
  else if (state.syncing) text = "syncing…";
  else if (state.syncError) { text = state.syncError.badge; cls = "error"; }
  else if (refused) { text = refused + " not saved"; cls = "error"; }
  if (data.ops.length && !state.syncing && !(refused && !state.syncError)) text += " · " + data.ops.length + " waiting";
  return `<button class="sync-status ${cls}" id="syncBadge">${escapeHtml(text)}</button>`;
}

function segments(totals, whole) {
  return groups().map(g => {
    const w = whole > 0 ? Math.max(0, (totals[g.id] || 0) / whole * 100) : 0;
    return w > 0 ? `<div class="seg" style="width:${w}%;background:${g.color}"></div>` : "";
  }).join("");
}

//==================================================================
// DAY AND NIGHT
//==================================================================
// The button shows the mode it switches to.
const SUN = '<circle cx="12" cy="12" r="4"/><path d="M12 3v1.5M12 19.5V21M3 12h1.5M19.5 12H21M5.6 5.6l1.1 1.1M17.3 17.3l1.1 1.1M5.6 18.4l1.1-1.1M17.3 6.7l1.1-1.1"/>';
const MOON = '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>';

function isDay() { return document.documentElement.dataset.theme === "day"; }
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === "day" ? "day" : "night";
  document.querySelector('meta[name="theme-color"]').content = isDay() ? "#ffffff" : "#000000";
}
function switchTheme() {
  applyTheme(isDay() ? "night" : "day");
  try { localStorage.setItem(THEME_KEY, JSON.stringify(document.documentElement.dataset.theme)); }
  catch (e) { console.warn("Could not save the mode", e); }
  refresh();
}

//==================================================================
// TRACK
//==================================================================
function renderTrack() {
  const ym = currentMonth();
  const entries = entriesIn(ym);
  const totals = totalsByGroup(entries);
  const monthTotal = sum(entries);

  const cats = activeCategories();
  const cardsHtml = cats.map(c => `
      <div class="cat-card" style="background:${catColor(c)}">
        <button class="cat-main" data-cat="${escapeHtml(c.id)}">
          <span class="name">${escapeHtml(c.name)}</span>
          <span class="amount">${fmtMoney(totals[c.id] || 0)}</span>
        </button>
        <button class="menu-dots" data-menu="${escapeHtml(c.id)}" aria-label="Options for ${escapeHtml(c.name)}">⋯</button>
      </div>
    `).join("") + `<button class="add-cat" id="addCatBtn">+ Category</button>`;

  app.innerHTML = `
    <div class="header">
      ${syncBadge()}
      <div class="buttons">
        <button class="gear" id="themeBtn" aria-label="${isDay() ? "Switch to night mode" : "Switch to day mode"}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${isDay() ? MOON : SUN}</svg>
        </button>
        <button class="gear" id="settingsBtn" aria-label="Settings">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="3"/><circle cx="8" cy="17" r="3"/></svg>
        </button>
      </div>
    </div>
    <div class="view">
      <div class="month-label">${monthLabel(ym)}</div>
      <div class="total">THB ${fmtMoney(monthTotal)}</div>
      <div class="stack-bar">${segments(totals, monthTotal)}</div>
      <div class="grid">${cardsHtml}</div>
    </div>
    ${tabBar()}
    <div id="overlays"></div>
  `;

  document.getElementById("addCatBtn").onclick = () => openCategoryEditor(null);
  document.getElementById("themeBtn").onclick = switchTheme;
  document.getElementById("settingsBtn").onclick = () => openOverlay("settings");
  document.querySelectorAll("[data-cat]").forEach(b => { b.onclick = () => openNewEntry(b.dataset.cat); });
  document.querySelectorAll("[data-menu]").forEach(b => { b.onclick = () => openCategoryActions(b.dataset.menu); });
}

//==================================================================
// OVERLAYS
//==================================================================
const OVERLAYS = {
  entry: [renderEntrySheet, bindEntrySheet],
  category: [renderCategoryEditor, bindCategoryEditor],
  actions: [renderActionSheet, bindActionSheet],
  settings: [renderSettings, bindSettings],
};

function renderOverlay() {
  const root = document.getElementById("overlays");
  if (!state.overlay) { root.innerHTML = ""; return; }
  const [draw, bind] = OVERLAYS[state.overlay];
  root.innerHTML = `<div class="modal-backdrop open" id="backdrop"></div>` + draw();
  document.getElementById("backdrop").onclick = closeOverlay;
  bind();
}
function openOverlay(name) { state.overlay = name; render(); }
function closeOverlay() { state.overlay = null; render(); }

//------------------ ENTRY SHEET ------------------
function openNewEntry(catId) {
  const now = new Date().toISOString();
  Object.assign(state, { editEntryId: null, activeCategoryId: catId, amountExpr: "", entryName: "", entryDate: toDateField(now), entryTime: now });
  openOverlay("entry");
}
function openEditEntry(id) {
  const e = state.entries.find(x => x.id === id);
  if (!e) return;
  Object.assign(state, {
    editEntryId: id, activeCategoryId: e.category, amountExpr: String(e.amount),
    entryName: e.name || "", entryDate: toDateField(e.date), entryTime: isNaN(new Date(e.date)) ? null : e.date,
  });
  openOverlay("entry");
}

function renderEntrySheet() {
  const cat = getCategory(state.activeCategoryId);
  const editing = !!state.editEntryId;
  const error = editing && state.entries.find(e => e.id === state.editEntryId)?.error;

  const choices = activeCategories();
  if (cat && cat.deleted) choices.push(cat);
  const meta = (!editing ? "" : `<select class="meta-chip" id="catSelect" aria-label="Category">
         ${cat ? "" : `<option value="" selected>Choose category</option>`}
         ${choices.map(c => `<option value="${escapeHtml(c.id)}" ${c.id === state.activeCategoryId ? "selected" : ""}>${escapeHtml(catName(c))}</option>`).join("")}
       </select>`) + `
       <input class="meta-chip" id="dateInput" type="datetime-local" aria-label="Date" value="${state.entryDate}" />`;

  return `
    <div class="sheet open" id="entrySheet">
      <div class="entry-header">
        <div class="entry-cat-name" style="--cat:${catColor(cat)}">${editing ? "Edit expense" : escapeHtml(catName(cat))}</div>
        <button class="close-btn" id="closeEntry" aria-label="Close">✕</button>
      </div>
      ${error ? `<div class="note error">Not saved to your sheet: ${escapeHtml(error)}</div>` : ""}
      <div class="entry-meta">${meta}</div>
      <input class="name-input" id="nameInput" placeholder="Name" maxlength="200" value="${escapeHtml(state.entryName)}" />
      <div class="amount-display">
        <span id="amtDisplay">${escapeHtml(state.amountExpr || "0")}</span>
        <button class="backspace" id="backspaceBtn" aria-label="Delete digit">⌫</button>
      </div>
      <div class="ops-row">
        <button class="key op" data-key="*">×</button>
        <button class="key op" data-key="/">÷</button>
        <button class="key op" data-key="+">+</button>
        <button class="key op" data-key="-">−</button>
      </div>
      <div class="keypad">
        ${[1,2,3,4,5,6,7,8,9,".",0].map(n => `<button class="key" data-key="${n}">${n}</button>`).join("")}
        <button class="key submit" id="submitBtn" aria-label="Save">↵</button>
      </div>
      ${editing ? `<button class="danger-btn" id="deleteEntryBtn">Delete expense</button>` : ""}
    </div>
  `;
}
function bindEntrySheet() {
  document.getElementById("closeEntry").onclick = closeOverlay;
  document.getElementById("nameInput").oninput = (e) => { state.entryName = e.target.value; };
  document.querySelectorAll("[data-key]").forEach(b => { b.onclick = () => pressKey(b.dataset.key); });
  document.getElementById("backspaceBtn").onclick = () => setAmount(state.amountExpr.slice(0, -1));
  document.getElementById("submitBtn").onclick = submitEntry;
  document.getElementById("dateInput").onchange = (e) => { state.entryDate = e.target.value; };
  if (!state.editEntryId) return;
  document.getElementById("catSelect").onchange = (e) => { state.activeCategoryId = e.target.value; };
  document.getElementById("deleteEntryBtn").onclick = () => {
    if (!confirm("Delete this expense? It is also removed from your sheet.")) return;
    deleteEntry(state.editEntryId);
    toast("Expense deleted");
    closeOverlay();
  };
}
function setAmount(expr) {
  state.amountExpr = expr;
  const d = document.getElementById("amtDisplay");
  if (d) d.textContent = expr || "0";
}
function pressKey(k) {
  const expr = state.amountExpr;
  if ("+-*/".includes(k)) {
    if (!expr) return;
    setAmount("+-*/".includes(expr.slice(-1)) ? expr.slice(0, -1) + k : expr + k);
    return;
  }
  if (k === "." && expr.split(/[+\-*/]/).pop().includes(".")) return;
  if (k === "0" && !expr) return;
  setAmount(expr + k);
}
function submitEntry() {
  const amount = Math.round(evalExpression(state.amountExpr) * 100) / 100;
  if (amount <= 0) { toast("Enter an amount"); return; }
  const picked = new Date(state.entryDate);
  if (isNaN(picked)) { toast("Choose a date"); return; }
  // The field has no seconds, so keep the exact time unless it was changed.
  const date = state.entryTime && state.entryDate === toDateField(state.entryTime) ? state.entryTime : picked.toISOString();
  const fields = { date, category: state.activeCategoryId, amount, name: state.entryName.trim() };

  if (!state.editEntryId) {
    addEntry({ id: makeId(), ...fields });
    // Track shows this month only, so say where an expense for another month went.
    const month = monthOf(picked) === currentMonth() ? "" : " in " + monthLabel(monthOf(picked));
    toast("Added " + catName(getCategory(fields.category)) + " THB " + fmtMoney2(amount) + month);
    closeOverlay();
    return;
  }

  const before = state.entries.find(e => e.id === state.editEntryId);
  if (!before) { toast("This expense was deleted"); closeOverlay(); return; }
  updateEntry({ id: before.id, ...fields });
  toast("Expense updated");
  closeOverlay();
}

//------------------ CATEGORY EDITOR ------------------
function openCategoryEditor(cat) {
  state.catEditorTarget = cat ? cat.id : null;
  state.catEditorName = cat ? cat.name : "";
  state.catEditorColor = cat ? catColor(cat) : COLOR_PALETTE[10];
  openOverlay("category");
}

function renderCategoryEditor() {
  const isEdit = !!state.catEditorTarget;
  const canSave = state.catEditorName.trim().length > 0;
  const swatches = COLOR_PALETTE.map(c =>
    `<button class="color-swatch ${c === state.catEditorColor ? "selected" : ""}" data-color="${c}" style="background:${c}"></button>`
  ).join("");

  return `
    <div class="sheet full open" id="catEditor">
      <div class="nav-bar">
        <button class="back" id="catBack">‹ Back</button>
        <div class="title">${isEdit ? "Edit Category" : "New Category"}</div>
        <button class="action ${canSave ? "" : "disabled"}" id="catSave">${isEdit ? "Save" : "Add"}</button>
      </div>
      <div class="sheet-body">
        <div class="cat-preview" style="background:${state.catEditorColor}"></div>
        <div class="field-row">
          <label class="field-label" for="catNameInput">Name</label>
          <input class="field-input" id="catNameInput" placeholder="Category Name" maxlength="200" value="${escapeHtml(state.catEditorName)}" />
        </div>
        <div class="color-grid">${swatches}</div>
        ${isEdit ? `<button class="danger-btn" id="catDelete">Delete Category</button>` : ""}
      </div>
    </div>
  `;
}
function bindCategoryEditor() {
  document.getElementById("catBack").onclick = closeOverlay;
  document.getElementById("catNameInput").oninput = (e) => {
    state.catEditorName = e.target.value;
    document.getElementById("catSave").classList.toggle("disabled", e.target.value.trim().length === 0);
  };
  document.querySelectorAll("[data-color]").forEach(b => {
    b.onclick = () => {
      state.catEditorColor = b.dataset.color;
      document.querySelectorAll(".color-swatch").forEach(s => s.classList.remove("selected"));
      b.classList.add("selected");
      document.querySelector(".cat-preview").style.background = b.dataset.color;
    };
  });
  document.getElementById("catSave").onclick = () => {
    const name = state.catEditorName.trim();
    if (!name) return;
    if (state.catEditorTarget) {
      updateCategory(state.catEditorTarget, { name, color: state.catEditorColor });
      toast("Category updated");
    } else {
      createCategory(name, state.catEditorColor);
      toast("Category added");
    }
    closeOverlay();
  };
  const delBtn = document.getElementById("catDelete");
  if (delBtn) delBtn.onclick = () => { if (confirmDeleteCategory(state.catEditorTarget)) closeOverlay(); };
}
function confirmDeleteCategory(id) {
  const cat = getCategory(id);
  if (!cat) return true;
  const count = state.entries.filter(e => e.category === id).length;
  const kept = count > 0 ? ` Its ${count} expense${count === 1 ? "" : "s"} will stay in your history.` : "";
  if (!confirm(`Delete "${cat.name}"?${kept}`)) return false;
  deleteCategory(id);
  toast("Category deleted");
  return true;
}

//------------------ ACTION SHEET ------------------
function openCategoryActions(catId) {
  state.actionSheetCat = catId;
  openOverlay("actions");
}
function renderActionSheet() {
  return `
    <div class="action-sheet open" id="actionSheet">
      <div class="action-group">
        <button class="action-btn" id="actLog">Log Expense</button>
        <button class="action-btn" id="actEdit">Edit Category</button>
        <button class="action-btn destructive" id="actDelete">Delete Category</button>
      </div>
      <div class="action-cancel">
        <button class="action-btn cancel" id="actCancel">Cancel</button>
      </div>
    </div>
  `;
}
function bindActionSheet() {
  const id = state.actionSheetCat;
  document.getElementById("actLog").onclick = () => openNewEntry(id);
  document.getElementById("actEdit").onclick = () => openCategoryEditor(getCategory(id));
  document.getElementById("actDelete").onclick = () => { confirmDeleteCategory(id); closeOverlay(); };
  document.getElementById("actCancel").onclick = closeOverlay;
}

//------------------ SETTINGS ------------------
function linkStatus() {
  let text, cls = "";
  if (!isLinked()) text = "Not linked yet. Expenses are kept on this phone only.";
  else if (state.syncing) text = "Syncing…";
  else if (state.syncError) { text = state.syncError.message; cls = "error"; }
  else if (data.lastSync) { text = "Linked. Last synced " + new Date(data.lastSync).toLocaleString() + "."; cls = "ok"; }
  else text = "";
  const n = data.ops.length;
  if (n) text += ` ${n} change${n === 1 ? "" : "s"} not in your sheet yet.`;
  return `<div class="note ${cls}" id="linkStatus" role="status">${escapeHtml(text)}</div>`;
}
function renderSettings() {
  return `
    <div class="sheet full open" id="settings">
      <div class="nav-bar">
        <button class="back" id="setBack">‹ Back</button>
        <div class="title">Settings</div>
        <div style="min-width:60px"></div>
      </div>
      <div class="sheet-body">
        ${linkStatus()}
        <label class="stack-label" for="urlInput">Google script address</label>
        <input class="name-input" id="urlInput" type="url" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false"
          placeholder="https://script.google.com/macros/s/…/exec" value="${escapeHtml(link.url)}" />
        <label class="stack-label" for="passInput">Passcode</label>
        <input class="name-input" id="passInput" type="password" autocapitalize="off" autocorrect="off" spellcheck="false"
          placeholder="Same as PASSCODE in the script" value="${escapeHtml(link.passcode)}" />
        <button class="link-btn" id="newPass">Create a random passcode</button>
        <button class="primary-btn" id="saveLink">Save and sync</button>
        <p class="hint">Both are kept on this phone only. Anyone who has both can read your expenses.</p>
        <button class="danger-btn" id="eraseBtn">Erase data on this phone</button>
      </div>
    </div>
  `;
}
// 24 characters without look-alikes such as 0 and O, in groups for easy reading.
function randomPasscode() {
  const letters = "abcdefghjkmnpqrstuvwxyz23456789";
  const limit = 256 - 256 % letters.length; // values above it would favor some letters
  let code = "";
  while (code.length < 24) {
    for (const n of crypto.getRandomValues(new Uint8Array(32))) {
      if (n < limit && code.length < 24) code += letters[n % letters.length];
    }
  }
  return code.match(/.{6}/g).join("-");
}
function eraseThisPhone() {
  const n = data.ops.length;
  const lost = n ? `${n} change${n === 1 ? " is" : "s are"} not in your sheet yet and will be lost for good. ` : "";
  if (!confirm(lost + "Erase the expenses, address and passcode from this phone? Your Google Sheet is not changed.")) return;
  for (const key of [DATA_KEY, LINK_KEY, OLD_KEY, THEME_KEY]) localStorage.removeItem(key);
  location.reload();
}
function bindSettings() {
  document.getElementById("setBack").onclick = closeOverlay;
  document.getElementById("newPass").onclick = () => {
    const field = document.getElementById("passInput");
    field.type = "text"; // so that it can be compared with the one in the script
    field.value = randomPasscode();
    const done = () => toast("Copied. Paste it as PASSCODE in the script");
    const failed = () => toast("Copy it to PASSCODE in the script");
    if (navigator.clipboard) navigator.clipboard.writeText(field.value).then(done, failed);
    else failed();
  };
  document.getElementById("eraseBtn").onclick = eraseThisPhone;
  document.getElementById("saveLink").onclick = () => {
    const url = document.getElementById("urlInput").value.trim();
    const passcode = document.getElementById("passInput").value.trim();
    if (!/^https:\/\/script\.google\.com\/(a\/(macros\/)?[^/]+\/)?macros\/s\/[\w-]+\/exec$/.test(url)) {
      toast("The address should end in /exec"); return;
    }
    if (!passcode) { toast("Enter the passcode"); return; }
    link = { url, passcode };
    try { localStorage.setItem(LINK_KEY, JSON.stringify(link)); }
    catch (e) { toast("This phone could not save the settings"); }
    document.activeElement?.blur();
    sync();
  };
}

//==================================================================
// REVIEW
//==================================================================
// "THB 720 less than Nov 1–25". The current month is compared with the same
// days of the month before, so a part month is never set against a full one.
function comparison(ym) {
  const before = addMonths(ym, -1);
  let now = entriesIn(ym), then = entriesIn(before), period = monthName(before);
  if (ym > currentMonth() || then.length === 0) return "";
  if (ym === currentMonth()) {
    const today = new Date().getDate();
    const [y, m] = ym.split("-").map(Number);
    const lastDay = Math.min(today, new Date(y, m - 1, 0).getDate());
    const upToToday = e => new Date(e.date).getDate() <= today;
    now = now.filter(upToToday);
    then = then.filter(upToToday);
    period = `${shortMonth(before)} 1${lastDay > 1 ? "–" + lastDay : ""}`;
  }
  const diff = Math.round(sum(now)) - Math.round(sum(then));
  if (diff === 0) return "Same as " + period;
  return `THB ${fmtMoney(Math.abs(diff))} ${diff > 0 ? "more" : "less"} than ${period}`;
}

function share(amount, total) {
  if (total <= 0 || amount <= 0) return "";
  const percent = Math.round(amount / total * 100);
  return percent < 1 ? "<1%" : percent + "%";
}

// Six months ending with this one, moved only when an older or later month is open.
function chartMonths(ym) {
  let last = currentMonth();
  if (ym > last) last = ym;
  if (ym < addMonths(last, -5)) last = addMonths(ym, 5);
  return [-5, -4, -3, -2, -1, 0].map(n => addMonths(last, n));
}

function renderReview() {
  const ym = state.month;
  const entries = entriesIn(ym);
  const total = sum(entries);
  const totals = totalsByGroup(entries);
  const used = state.entries.map(entryMonth).filter(m => m !== NO_DATE).concat(currentMonth()).sort();

  const problems = ["noCategory", "noDate", "notSaved"].map(type => {
    const n = LISTS[type].entries().length;
    return n ? `<button class="note warn" data-list="${type}">${n} expense${n === 1 ? "" : "s"} ${LISTS[type].problem(n)} ›</button>` : "";
  }).join("");

  const catRows = groups().filter(g => g.id in totals).sort((a, b) => totals[b.id] - totals[a.id]).map(g => `
    <button class="cat-row" data-group="${escapeHtml(g.id)}">
      <span class="row-top">
        <span class="c-name">${escapeHtml(g.name)}</span>
        <span class="c-amount">${fmtMoney(totals[g.id])} <span class="c-share">${escapeHtml(share(totals[g.id], total))}</span></span>
      </span>
      <span class="bar"><span class="fill" style="width:${total > 0 ? Math.min(100, Math.max(0, totals[g.id] / total * 100)) : 0}%;background:${g.color}"></span></span>
    </button>
  `).join("");

  const months = chartMonths(ym).map(m => ({ ym: m, total: sum(entriesIn(m)) }));
  const highest = Math.max(1, ...months.map(m => m.total));
  const bars = months.map(m => `
    <button class="${m.ym === ym ? "on" : ""}" data-month="${m.ym}" aria-label="${monthLabel(m.ym)}, THB ${fmtMoney(m.total)}">
      <span class="col">
        <span class="value">${m.total ? fmtMoney(m.total) : ""}</span>
        <span class="col-bar" style="height:${Math.max(0, m.total / highest * 100)}px"></span>
      </span>${shortMonth(m.ym)}
    </button>
  `).join("");

  app.innerHTML = `
    <div class="month-nav">
      <button class="step" id="prevMonth" aria-label="Previous month" ${ym <= used[0] ? "disabled" : ""}>‹</button>
      <div class="title">${monthLabel(ym)}</div>
      <button class="step" id="nextMonth" aria-label="Next month" ${ym >= used[used.length - 1] ? "disabled" : ""}>›</button>
    </div>
    <div class="view">
      <div class="review-total">THB ${fmtMoney(total)}</div>
      <div class="compare">${comparison(ym)}</div>
      ${problems}
      ${catRows || `<div class="empty">No expenses in ${monthLabel(ym)}.</div>`}
      ${entries.length ? `<button class="all-btn" data-list="all">All ${entries.length} expense${entries.length === 1 ? "" : "s"} ›</button>` : ""}
      <div class="section-label">Six months</div>
      <div class="chart">${bars}</div>
    </div>
    ${tabBar()}
    <div id="overlays"></div>
  `;

  const show = month => { state.month = month; render(); };
  document.getElementById("prevMonth").onclick = () => show(addMonths(ym, -1));
  document.getElementById("nextMonth").onclick = () => show(addMonths(ym, 1));
  document.querySelectorAll("[data-month]").forEach(b => { b.onclick = () => show(b.dataset.month); });
  document.querySelectorAll("[data-group]").forEach(b => { b.onclick = () => openDetail("category", b.dataset.group); });
  document.querySelectorAll("[data-list]").forEach(b => { b.onclick = () => openDetail(b.dataset.list); });
}

//==================================================================
// EXPENSE LIST
//==================================================================
// The lists that Review opens. Those with a "problem" cover every month.
const LISTS = {
  category: {
    title: () => groups().find(g => g.id === state.detail.id)?.name || catName(getCategory(state.detail.id)),
    entries: () => entriesIn(state.month).filter(e => groupId(e) === state.detail.id),
  },
  all: { title: () => "All expenses", entries: () => entriesIn(state.month) },
  noCategory: {
    title: () => "No category",
    problem: n => (n === 1 ? "has" : "have") + " no category. Tap to choose one",
    entries: () => state.entries.filter(e => groupId(e) === UNASSIGNED),
  },
  noDate: {
    title: () => "No date",
    problem: n => (n === 1 ? "has" : "have") + " no valid date. Tap to correct",
    entries: () => state.entries.filter(e => entryMonth(e) === NO_DATE),
  },
  notSaved: {
    title: () => "Not saved",
    problem: () => "not saved to your sheet. Tap to see why",
    entries: () => state.entries.filter(e => e.error),
  },
};

function openDetail(type, id) {
  state.detail = { type, id };
  state.view = "detail";
  render();
}

function dayLabel(iso, withMonth) {
  const d = new Date(iso);
  if (isNaN(d)) return "No date";
  const day = d.toLocaleDateString("en-US", { weekday: "long" }) + " " + d.getDate();
  return withMonth ? day + " " + monthLabel(monthOf(d)) : day;
}

function renderDetail() {
  const { type } = state.detail;
  const list = LISTS[type];
  const entries = list.entries().sort((a, b) => (new Date(b.date) || 0) - (new Date(a.date) || 0));

  let day;
  const rows = entries.map(e => {
    const cat = getCategory(e.category);
    const label = dayLabel(e.date, !!list.problem);
    const heading = label === day ? "" : `<div class="day-label">${label}</div>`;
    day = label;
    const mixed = type !== "category";
    return heading + `
      <button class="entry-row" data-id="${escapeHtml(e.id)}">
        ${mixed ? `<span class="e-dot" style="background:${catColor(cat)}"></span>` : ""}
        <span class="e-info">
          <span class="e-name">${escapeHtml(e.name || catName(cat))}</span>
          ${mixed && e.name ? `<span class="e-cat">${escapeHtml(catName(cat))}</span>` : ""}
          ${e.pending ? `<span class="e-pending ${e.error ? "error" : ""}">${e.error ? "not saved" : "waiting"}</span>` : ""}
        </span>
        <span class="e-amount">${fmtMoney2(e.amount)}</span>
      </button>
    `;
  }).join("");

  app.innerHTML = `
    <div class="nav-bar">
      <button class="back" id="backBtn">‹ ${list.problem ? "Review" : monthName(state.month)}</button>
    </div>
    <div class="view">
      <div class="detail-head">
        <div class="d-name">${escapeHtml(list.title())}</div>
        <div class="d-total">THB ${fmtMoney(sum(entries))}</div>
      </div>
      ${rows || `<div class="empty">No expenses here.</div>`}
    </div>
    ${tabBar()}
    <div id="overlays"></div>
  `;

  document.getElementById("backBtn").onclick = () => { state.view = "review"; render(); };
  document.querySelectorAll("[data-id]").forEach(r => { r.onclick = () => openEditEntry(r.dataset.id); });
}

//==================================================================
// TOAST
//==================================================================
let toastTimer;
function toast(msg) {
  let el = document.querySelector(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  requestAnimationFrame(() => el.classList.add("show"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2000);
}

//==================================================================
// INIT
//==================================================================
function start() {
  applyTheme(readJson(THEME_KEY));
  loadLocal();
  rebuild();
  render();
  sync();

  // The badge is redrawn often, so listen for its taps in one place.
  document.addEventListener("click", (e) => { if (e.target.closest("#syncBadge")) openOverlay("settings"); });
  window.addEventListener("online", sync);
  // A Home Screen app is resumed rather than reloaded when you return to it.
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(e => console.warn("Offline mode is unavailable", e));
  }
}

// Another website must not show this app inside its own page, where it could
// trick you into tapping something.
if (window.top === window.self) start();
else document.body.textContent = "Open this app in its own window.";
