/* The Deep Space Explorer 2027 — calendar maker front end. No framework; the heavy
   lifting happens in worker.js (the kit's Python, run by Pyodide). */
"use strict";
(() => {
const CFG = window.SITE_CONFIG || {};
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
};
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
};
const getJSON = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`); return r.json(); };

const SLOTS = ["cover", "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
  "November", "December"];
const slotName = (s) => (s === "cover" ? "Cover" : MONTHS[+s - 1]);
const PAPER = { ISO: { wall: "A3 portrait", desk: "A5 landscape" }, US: { wall: "Tabloid 11×17 in", desk: "Half-letter landscape" } };
const SRC_NAME = { eso: "ESO", esahubble: "ESA/Hubble", esawebb: "ESA/Webb", noirlab: "NOIRLab", commons: "Wikimedia Commons",
  licensed: "Photographer", own: "Your photo" };

let CITIES = [], LIB = { slots: [], images: {} }, BUILD = {}, SAMPLE = null, HOLS = [], READY = null, FESTS = [];
const holCache = new Map();
const state = {
  code: null, format: "wall", paper: null, week: null, dpi: 200, title: "", subtitle: "",
  hol: "auto",  // "auto" = the city's country, "" = none, or a holiday file key such as "IN"
  fest: "auto", // "auto" = the city's default festival set, "" = none, or a set key such as "bengali"
  images: {},   // slot -> image id
  extra: {},    // id -> metadata for images added on this site (ESO/ESA lookups and own photos)
  adjust: {},   // slot -> your framing and tone for that page's photo (photo editor)
};
const uploads = new Map(); // own-photo id -> {bytes: ArrayBuffer, ext, url}
const sent = new Set();    // own photos already handed to the worker

const imgInfo = (id) => LIB.images[id] || state.extra[id];
const cityOf = (code) => CITIES.find((c) => c.code === code);

/* ------------------------------------------------------------ boot */
async function boot() {
  bindRedLight();
  try {
    [CITIES, LIB, BUILD] = await Promise.all([getJSON("data/cities.json"), getJSON("data/library.json"),
      getJSON("data/build.json")]);
  } catch (e) {
    $("#hero-city").textContent = "The site data is missing — run make_site.py and push again.";
    console.error(e);
    return;
  }
  await checkCommons();
  [SAMPLE, HOLS, READY, FESTS] = await Promise.all([getJSON("sample/pages.json").catch(() => null),
    getJSON("data/holidays.json").catch(() => []), getJSON("data/downloads.json").catch(() => null),
    getJSON("data/festivals.json").catch(() => [])]);
  restore();
  renderEditions();
  fillCities();
  fillHolidays();
  fillPreviewPages();
  syncForm();
  renderTiles();
  bindForm();
  renderSample("wall");
  renderDonate();
  hero();
  if (CFG.author) { $("#author").textContent = CFG.author.name; $("#author").href = CFG.author.url; }
  $("#build-info").textContent = BUILD.built ? ` · data updated ${BUILD.built.slice(0, 10)}` : "";
}

/** Commons photos the kit hasn't licence-checked: check them now, in the browser. Ones that
    fail (licence, size, or Commons unreachable within a few seconds) leave the library. */
async function checkCommons() {
  const todo = Object.values(LIB.images).filter((i) => i.pending && i.commons_title);
  if (!todo.length || !window.Commons) return;
  let res = null;
  try {
    res = await Promise.race([Commons.info(todo.map((i) => i.commons_title)),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 6000))]);
  } catch (e) { console.warn("Commons check:", e.message); }
  for (const i of todo) {
    const r = res && res.get(i.commons_title);
    if (r && r.ok) {
      Object.assign(i, { pending: false, license: r.license, license_url: r.license_url, page: r.page || i.page,
        pixels: r.pixels, file_url: r.file_url, thumb_url: r.thumb_url, credit: i.credit || r.credit,
        gfdl: !!r.gfdl });
    } else {
      if (r) console.info(`${i.id} left out: ${r.reason}`);
      delete LIB.images[i.id];
    }
  }
  // GNU FDL photos need the licence text page; without the file on this site they're left out
  const fdl = Object.values(LIB.images).filter((i) => /GFDL/i.test(i.license || ""));
  if (fdl.length) {
    const ok = await fetch("data/licences/fdl-1.3.txt", { method: "HEAD" }).then((r) => r.ok).catch(() => false);
    if (!ok) {
      console.info("GNU FDL text missing (run `npm run build` or fetch_images.py); left out:", fdl.map((i) => i.id).join(", "));
      fdl.forEach((i) => delete LIB.images[i.id]);
    }
  }
  for (const s of LIB.slots) s.options = s.options.filter((id) => LIB.images[id]);
}

/* ------------------------------------------------------------ state */
function defaults() {
  const out = {};
  for (const s of LIB.slots) {
    const ds = [].concat(s.default);
    out[s.slot] = ds.find((id) => LIB.images[id] && !LIB.images[id].pending) || s.options[0];
  }
  return out;
}
function detectCode() {
  let tz = "";
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { /* old browser */ }
  const exact = CITIES.filter((c) => c.tz === tz);
  if (exact.length) return (exact.find((c) => c.print_edition) || exact[0]).code;
  const off = -new Date(2027, 0, 15).getTimezoneOffset();
  let best = null, bestD = 1e9;
  for (const c of CITIES) {
    const o = tzOffset(c.tz);
    if (o != null && Math.abs(o - off) < bestD) { bestD = Math.abs(o - off); best = c; }
  }
  return (best || CITIES.find((c) => c.code === "UK") || CITIES[0]).code;
}
function tzOffset(tz) {
  try {
    const d = new Date(Date.UTC(2027, 0, 15, 12));
    const s = d.toLocaleString("en-US", { timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    const [md, t] = s.split(", ");
    const [mo, da, yr] = md.split("/").map(Number);
    const [hh, mi] = t.split(":").map(Number);
    return (Date.UTC(yr, mo - 1, da, hh % 24, mi) - d) / 60000;
  } catch (e) { return null; }
}
function restore() {
  const saved = store.get("dse27", {});
  Object.assign(state, { format: "wall", dpi: 200 }, saved);
  state.images = Object.assign(defaults(), saved.images || {});
  // drop own photos (their bytes aren't kept between visits) and unknown ids
  for (const s of SLOTS) {
    const i = imgInfo(state.images[s]);
    if (!i || i.source === "own") state.images[s] = defaults()[s];
  }
  for (const [id, m] of Object.entries(state.extra)) if (m.source === "own") delete state.extra[id];
  state.adjust = Object.assign({}, saved.adjust || {});
  for (const s of Object.keys(state.adjust)) if (!SLOTS.includes(s) || state.adjust[s].id !== state.images[s]) delete state.adjust[s];
  fromHash();
  if (!state.code || !cityOf(state.code)) state.code = detectCode();
}
function save() {
  const { code, format, paper, week, dpi, title, subtitle, images, extra, hol, fest, adjust } = state;
  store.set("dse27", { code, format, paper, week, dpi, title, subtitle, images, extra, hol, fest, adjust });
}
function shareURL() {
  const d = defaults();
  const p = new URLSearchParams({ city: state.code, fmt: state.format, dpi: state.dpi });
  if (state.paper) p.set("paper", state.paper);
  if (state.week != null) p.set("week", state.week);
  if (state.hol !== "auto") p.set("hol", state.hol || "none");
  const changed = SLOTS.filter((s) => state.images[s] !== d[s] && imgInfo(state.images[s])?.source !== "own")
    .map((s) => {
      const i = imgInfo(state.images[s]);
      return `${s}.${i.id}${LIB.images[i.id] ? "" : "." + i.source}`;
    });
  if (changed.length) p.set("img", changed.join(","));
  return `${location.origin}${location.pathname}#${p}`;
}
function fromHash() {
  if (!location.hash.includes("=")) return;
  const p = new URLSearchParams(location.hash.slice(1));
  if (p.get("city")) state.code = p.get("city");
  if (["wall", "desk"].includes(p.get("fmt"))) state.format = p.get("fmt");
  if (["150", "200", "300"].includes(p.get("dpi"))) state.dpi = +p.get("dpi");
  if (["ISO", "US"].includes(p.get("paper"))) state.paper = p.get("paper");
  if (["0", "6"].includes(p.get("week"))) state.week = +p.get("week");
  if (p.get("hol")) state.hol = p.get("hol") === "none" ? "" : p.get("hol");
  const pending = [];
  for (const part of (p.get("img") || "").split(",").filter(Boolean)) {
    const [slot, id, src] = part.split(".");
    if (!SLOTS.includes(slot)) continue;
    if (LIB.images[id]) state.images[slot] = id;
    else if (["eso", "esahubble", "esawebb"].includes(src)) pending.push([slot, id, src]);
  }
  // images added by ID: look them up, then select
  pending.forEach(async ([slot, id, src]) => {
    try {
      const m = await lookup(id, src);
      state.extra[m.id] = m;
      state.images[slot] = m.id;
      renderTiles(); save();
    } catch (e) { console.warn("could not restore", id, e); }
  });
}

/* ------------------------------------------------------------ hero */
async function hero() {
  const c = cityOf(state.code);
  if (!c) return;
  try {
    const ed = await getJSON(`data/editions/${c.code}.json`);
    const dark = Object.values(ed.illum).filter((v) => v <= 25).length;
    const ecl = ed.events.filter((e) => e.cat === "eclipse" && e.local_visible).length;
    const met = ed.events.filter((e) => e.cat === "meteor").length;
    const com = ed.events.filter((e) => e.cat === "comet").length;
    const ul = $("#stats");
    ul.innerHTML = "";
    const chip = (n, label) => h("li", {}, h("b", {}, String(n)), ` ${label}`);
    ul.append(h("li", { class: "city" }, `From ${c.city} in 2027:`), chip(dark, "dark-sky nights"),
      chip(ecl, ecl === 1 ? "eclipse you can see" : "eclipses you can see"), chip(met, "meteor-shower peaks"), chip(com, "comets"));
    countUp(ul);
    ticker(ed, c);
  } catch (e) { console.warn(e); }
}
function countUp(ul) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  $$("b", ul).forEach((b) => {
    const to = +b.textContent, t0 = performance.now();
    const step = (t) => { const k = Math.min(1, (t - t0) / 900); b.textContent = String(Math.round(to * (1 - (1 - k) ** 3))); if (k < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  });
}
/** A slow band of 2027's highlights, as seen from the visitor's city. */
function ticker(ed, c) {
  const box = $("#ticker");
  if (!box) return;
  const big = (e) => e.cat === "eclipse" || e.cat === "conj_planet" || e.cat === "interstellar"
    || (e.cat === "meteor" && (parseInt(e.zhr, 10) >= 50 || /outburst/i.test(e.name)))
    || (e.cat === "planet" && /opposition/i.test(e.name)) || (e.cat === "moon_extreme" && /Supermoon/.test(e.name))
    || (e.cat === "comet" && /mag/.test(e.short));
  const seen = new Set();
  const items = ed.events.filter(big).filter((e) => !seen.has(e.short) && seen.add(e.short)).map((e) => {
    const d = new Date(e.local_date + "T12:00:00Z");
    const when = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
    const note = e.cat === "eclipse" ? (e.local_visible ? `visible from ${c.city}` : "not visible here")
      : e.cat === "meteor" && e.zhr ? `up to ${e.zhr} an hour` : "";
    const name = e.short === e.short.toUpperCase() ? e.name.split(" — ")[0] : e.short;
    return h("li", { class: e.cat === "eclipse" && e.local_visible ? "hot" : null },
      h("time", { datetime: e.local_date }, when), h("b", {}, name), note ? h("span", {}, note) : null);
  });
  if (!items.length) return;
  const list = h("ul", {}, items);
  box.innerHTML = "";
  const copy = list.cloneNode(true);
  copy.setAttribute("aria-hidden", "true");
  box.append(list, copy);
  box.style.setProperty("--dur", `${Math.max(40, items.length * 4.5)}s`);
  $("#ticker-wrap").hidden = false;
}

/* ------------------------------------------------------------ ready-made */
function renderEditions() {
  const box = $("#editions");
  box.innerHTML = "";
  if (!READY || !READY.items || !READY.items.length) {
    box.append(h("p", { class: "ed-empty" }, "Ready-made calendars are being prepared. Meanwhile, make your own below."));
    return;
  }
  for (const it of READY.items) {
    const f = it.files;
    const link = (fmt, label) => f[fmt] ? h("a", { href: f[fmt].file, download: "", "aria-label": `Download the ${it.label} ${label.toLowerCase()} calendar, ${f[fmt].paper}, ${f[fmt].mb} MB PDF` },
      h("span", {}, label), h("small", {}, `${f[fmt].paper.split(" ")[0]} · ${Math.round(f[fmt].mb)} MB`)) : null;
    box.append(h("article", { class: "ed" },
      h("img", { src: it.cover, alt: `Cover of the ${it.label} edition`, loading: "lazy", width: 112, height: 158 }),
      h("div", {},
        h("h3", {}, it.label),
        h("p", { class: "meta" }, `${it.tzname}, computed for ${it.city}`),
        h("span", { class: "hol" }, it.holidays ? h("i") : null, it.holidays ? `${it.holidays} public holidays` : "No public holidays"),
        it.festivals ? h("span", { class: "hol" }, h("i", { class: "f" }), it.festivals) : null,
        h("div", { class: "dl" }, link("wall", "Wall"), link("desk", "Desk")))));
  }
}

/* ------------------------------------------------------------ holidays */
function fillHolidays() {
  const sel = $("#holidays");
  sel.innerHTML = "";
  sel.append(h("option", { value: "" }, "No holidays"));
  const c = cityOf(state.code);
  const local = c && c.holiday_key && c.holiday_key.includes("-") ? c.holiday_key : null;
  if (local) sel.append(h("option", { value: local }, `${HOLS.find((x) => x.key === c.country)?.name || c.country} (${local.split("-")[1]})`));
  const g = h("optgroup", { label: "Countries" });
  for (const x of HOLS) g.append(h("option", { value: x.key }, x.name));
  sel.append(g);
}
function holKey() {
  if (state.hol !== "auto") return state.hol;
  const c = cityOf(state.code);
  const k = c && c.holiday_key;
  if (!k) return "";
  const base = k.split("-")[0];
  return HOLS.some((x) => x.key === base) ? k : "";
}
function festKey() {
  const c1 = cityOf(state.code);
  if (state.fest && state.fest !== "auto" && !FESTS.some((f) => f.key === state.fest && f.country === (c1 && c1.country))) return "";
  if (state.fest !== "auto") return state.fest;
  const c = cityOf(state.code);
  return (c && c.festivals) || "";
}
async function festivalSpec() {
  const key = festKey();
  if (!key) return null;
  if (!holCache.has("f:" + key)) holCache.set("f:" + key, await getJSON(`data/festivals/${key}.json`));
  const d = holCache.get("f:" + key);
  return { name: d.name, days: d.days };
}
async function holidaySpec() {
  const key = holKey();
  if (!key) return null;
  if (!holCache.has(key)) holCache.set(key, await getJSON(`data/holidays/${key}.json`));
  const d = holCache.get(key);
  return { country: d.name, days: d.days };
}

/* ------------------------------------------------------------ red light */
function bindRedLight() {
  const b = $("#redlight");
  const on = () => document.documentElement.dataset.theme === "red";
  b.setAttribute("aria-pressed", on());
  b.addEventListener("click", () => {
    if (on()) delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = "red";
    b.setAttribute("aria-pressed", on());
    try { localStorage.setItem("dse27-red", on() ? "1" : "0"); } catch (e) { /* ignore */ }
  });
}

/* ------------------------------------------------------------ sample */
function renderSample(fmt) {
  const strip = $("#strip");
  strip.innerHTML = "";
  strip.className = "strip " + fmt;
  if (!SAMPLE) { strip.append(h("p", { class: "hint" }, "Sample pages appear here after make_site.py runs.")); return; }
  const ed = cityOf(SAMPLE.edition);
  $("#sample-ed").textContent = ed ? ed.label : SAMPLE.edition;
  const names = SAMPLE.pages[fmt] || [];
  const label = (i) => (i === 0 ? "Cover" : i === 1 ? "How to read" : i === names.length - 1 ? "Year at a glance" : MONTHS[i - 2]);
  names.forEach((n, i) => {
    strip.append(h("figure", { style: "margin:0" },
      h("button", { type: "button", "aria-label": `Open ${label(i)}`, onclick: () => openLightbox(fmt, i) },
        h("img", { src: `sample/${n}`, alt: `${label(i)} page`, loading: i < 3 ? "eager" : "lazy" })),
      h("figcaption", {}, label(i))));
  });
}
let lb = { fmt: "wall", i: 0 };
function openLightbox(fmt, i) {
  lb = { fmt, i };
  showLb();
  $("#lightbox").showModal();
}
function showLb() {
  const names = SAMPLE.pages[lb.fmt];
  lb.i = (lb.i + names.length) % names.length;
  $("#lb-img").src = `sample/${names[lb.i]}`;
}
$("#lightbox .prev").addEventListener("click", () => { lb.i--; showLb(); });
$("#lightbox .next").addEventListener("click", () => { lb.i++; showLb(); });
$("#lightbox").addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") { lb.i--; showLb(); }
  if (e.key === "ArrowRight") { lb.i++; showLb(); }
});
$("#lightbox").addEventListener("click", (e) => { if (e.target.id === "lightbox") $("#lightbox").close(); });

/* ------------------------------------------------------------ form */
function fillCities() {
  const sel = $("#city");
  const regions = [...new Set(CITIES.map((c) => c.region))];
  for (const r of regions) {
    const g = h("optgroup", { label: r });
    for (const c of CITIES.filter((x) => x.region === r).sort((a, b) => a.label.localeCompare(b.label))) {
      g.append(h("option", { value: c.code }, c.label.includes(c.city) ? c.label : `${c.label} — ${c.city}`));
    }
    sel.append(g);
  }
}
function fillPreviewPages() {
  const sel = $("#pv-page");
  sel.append(h("option", { value: "cover" }, "Cover"));
  MONTHS.forEach((m, i) => sel.append(h("option", { value: `month:${i + 1}` }, m)));
  sel.append(h("option", { value: "legend" }, "How to read"), h("option", { value: "year" }, "Year at a glance"));
  sel.value = "month:1";
}
const effPaper = () => state.paper || cityOf(state.code).paper;
const effWeek = () => (state.week != null ? state.week : cityOf(state.code).week_start);
function syncForm() {
  const c = cityOf(state.code);
  $("#city").value = state.code;
  $("#city-hint").textContent = `Times in ${c.tzname}, daylight saving included. Eclipse visibility, occultations and when each target is highest are computed for ${c.city} (${Math.abs(c.lat).toFixed(1)}° ${c.lat >= 0 ? "N" : "S"}).`;
  $$('input[name="format"]').forEach((r) => (r.checked = r.value === state.format));
  $$('input[name="paper"]').forEach((r) => (r.checked = r.value === effPaper()));
  $$('input[name="week"]').forEach((r) => (r.checked = +r.value === effWeek()));
  $$('input[name="dpi"]').forEach((r) => (r.checked = +r.value === state.dpi));
  $("#wall-size").textContent = `${PAPER[effPaper()].wall}, 15 pages`;
  $("#desk-size").textContent = `${PAPER[effPaper()].desk}, 15 pages`;
  const big = state.dpi === 300 && state.format === "wall";
  $("#dpi-hint").textContent = big
    ? "300 dpi wall calendars are large (~40 MB) and need a desktop or laptop browser with plenty of memory."
    : state.dpi === 150 ? "Fastest; fine for an office or home printer." : "Sharp on home and most online print services.";
  $("#title").placeholder = "The Deep Space Explorer";
  $("#subtitle").placeholder = "An astronomer's Eye on the Cosmos";
  $("#title").value = state.title || "";
  fillHolidays();
  const hk = holKey();
  $("#holidays").value = hk;
  const c0 = cityOf(state.code);
  const fset = FESTS.find((f) => f.country === (c0 && c0.country));
  $("#fest-row").hidden = !fset;
  if (fset) {
    $("#fest-name").textContent = fset.name;
    $("#fest-list").textContent = fset.list;
    $("#festivals").checked = festKey() === fset.key;
    $("#festivals").dataset.key = fset.key;
  }
  $("#hol-hint").textContent = hk
    ? "Shown in red on their dates. Holidays set by moon sighting are marked as estimates."
    : "A pure sky calendar: no public holidays.";
  $("#subtitle").value = state.subtitle || "";
}
function bindForm() {
  $("#city").addEventListener("change", (e) => { state.code = e.target.value; state.paper = null; state.week = null; if (state.hol) state.hol = "auto"; state.fest = "auto"; changed(); hero(); });
  $("#festivals").addEventListener("change", (e) => {
    const c = cityOf(state.code);
    const want = e.target.checked ? e.target.dataset.key : "";
    state.fest = want === ((c && c.festivals) || "") ? "auto" : want;
    changed();
  });
  $("#holidays").addEventListener("change", (e) => {
    const c = cityOf(state.code);
    state.hol = e.target.value === (c && c.holiday_key) ? "auto" : e.target.value;
    changed();
  });
  $$('input[name="format"]').forEach((r) => r.addEventListener("change", () => { state.format = r.value; changed(); }));
  $$('input[name="paper"]').forEach((r) => r.addEventListener("change", () => { state.paper = r.value; changed(); }));
  $$('input[name="week"]').forEach((r) => r.addEventListener("change", () => { state.week = +r.value; changed(); }));
  $$('input[name="dpi"]').forEach((r) => r.addEventListener("change", () => { state.dpi = +r.value; changed(false); }));
  $$('input[name="sfmt"]').forEach((r) => r.addEventListener("change", () => renderSample(r.value)));
  let t;
  for (const id of ["title", "subtitle"]) {
    $("#" + id).addEventListener("input", (e) => {
      state[id] = e.target.value.trim();
      clearTimeout(t);
      t = setTimeout(() => changed(false, stage.slot === "cover"), 600);
    });
  }
  $("#reset-images").addEventListener("click", () => { state.images = defaults(); renderTiles(); changed(); });
  $("#pv-go").addEventListener("click", () => {
    const box = $("#pv-box"), open = box.hidden;
    box.hidden = !open;
    $("#stage").classList.toggle("exact", open);
    $("#pv-go").textContent = open ? "Back to quick view" : "Exact print preview";
    if (open) {
      $("#pv-page").value = stage.slot === "cover" ? "cover" : `month:${+stage.slot}`;
      $("#pv-canvas").classList.remove("on");
      $("#pv-empty").hidden = false;
      $("#pv-empty").textContent = engineUsed ? "Drawing…" : "Loading the calendar engine (about 40 MB, once)…";
      preview();
    }
  });
  $("#stage-change").addEventListener("click", () => openPicker(stage.slot));
  $("#stage-adjust").addEventListener("click", () => openEditor(stage.slot));
  bindEditor();
  $("#build").addEventListener("click", buildAll);
  $("#share").addEventListener("click", async () => {
    const url = shareURL();
    try { await navigator.clipboard.writeText(url); $("#share").textContent = "Link copied"; }
    catch (e) { prompt("Copy this link", url); }
    setTimeout(() => ($("#share").textContent = "Copy a link to these settings"), 2500);
  });
}
function changed(redraw = true, force = false) {
  syncForm();
  save();
  renderStage();
  $("#result").hidden = true;
  if (engineUsed && !$("#pv-box").hidden && (redraw || force)) schedulePreview();
}

/* ------------------------------------------------------------ tiles */
const IC = window.ImgCheck;
/** The observatories' own small renditions, loaded straight from their CDNs (an <img> needs no
    CORS), so previews never depend on this site's /api/img. */
const CDN = {
  eso: (id, r) => `https://cdn.eso.org/images/${r}/${id}.jpg`,
  esahubble: (id, r) => `https://cdn.esahubble.org/archives/images/${r}/${id}.jpg`,
  esawebb: (id, r) => `https://cdn.esawebb.org/archives/images/${r}/${id}.jpg`,
  noirlab: (id, r) => `https://noirlab.edu/public/media/archives/images/${r}/${id}.jpg`,
};
/** Every place a preview can come from, best first. */
function thumbURLs(img, big = false) {
  if (!img) return [];
  if (img.source === "own") return [uploads.get(img.id)?.url || ""];
  // this site's own copies first (site/previews, site/thumbs), the original host only as a fallback.
  // The standard paths are tried even when library.json doesn't list them, so a stale list
  // can never send a visitor to the observatory for a picture the site already has.
  const stored = !img.pending && /^[\w.-]+$/.test(img.id || "");
  const own = (d) => (stored ? `${d}/${img.id}.jpg` : null);
  const mine = [...new Set((big ? [img.preview, own("previews"), img.thumb, own("thumbs")]
    : [img.thumb, own("thumbs"), img.preview, own("previews")]).filter(Boolean))];
  if (img.source === "licensed") return [...mine, img.file].filter(Boolean);
  if (img.source === "commons") {
    return [...mine, img.thumb_url, img.commons_title && window.Commons && Commons.thumb(img.commons_title)].filter(Boolean);
  }
  const r = big ? "thumb700x" : "thumb300y";
  const cdn = CDN[img.source];
  return [...mine, cdn && cdn(img.id, r), cdn && cdn(img.id, "screen"),
    `api/img?src=${img.source}&id=${img.id}&r=${img.source === "noirlab" ? "screen" : r}`].filter(Boolean);
}
const thumbURL = (img, big = false) => thumbURLs(img, big)[0] || "";
/** <img> that never disappears: on error it tries the observatory's other size, then
    becomes a drawn placeholder with the object's name. */
function photo(img, { big = false, cls = "" } = {}) {
  const wrap = h("span", { class: "ph " + cls });
  if (!img) return wrap;
  const urls = thumbURLs(img, big);
  let n = 0;
  const el = h("img", { src: urls[0] || "", alt: "", loading: "lazy", decoding: "async", referrerpolicy: "no-referrer" });
  el.addEventListener("load", () => wrap.classList.add("loaded"));
  el.addEventListener("error", () => {
    if (++n < urls.length) { el.src = urls[n]; return; }
    el.remove();
    wrap.classList.add("none");
    wrap.append(h("span", { class: "ph-fallback" }, h("b", {}, img.object || img.title || "Picture"),
      h("small", {}, "Preview unavailable · prints at full size")));
  });
  wrap.append(el);
  return wrap;
}
/** How sharply a picture prints on the current page and paper. */
function printFit(img, slot) {
  if (!IC || !img || !img.pixels || !img.pixels[0]) return null;
  const a = slot && adjFor(slot);
  const ppi = a && a.ppi && a.ppi[slotKind(slot)] ? a.ppi[slotKind(slot)]  // measured in the photo editor
    : IC.quickPpi(img.pixels[0], img.pixels[1], a ? a.fit : img.fit, state.format, effPaper(), slot) / ((a && a.zoom) || 1);
  return { ppi, level: ppi >= 180 ? "pass" : ppi >= 120 ? "warn" : "fail",
    label: ppi >= 240 ? "Print sharp" : ppi >= 180 ? "Sharp" : ppi >= 120 ? "Soft up close" : "Too small" };
}
/** Re-run the full checks on an uploaded photo for the current format and paper. */
function ownVerdict(img, slot) {
  const u = img && uploads.get(img.id);
  if (!IC || !u || !u.info) return null;
  return IC.evaluate(Object.assign({}, u.info, ownCtx(slot, img.fit), { tones: u.tones[slotKind(slot)] || u.info.tones }));
}
const slotKind = (slot) => `${state.format}-${effPaper()}-${slot === "cover" ? "cover" : "month"}`;
function ownCtx(slot, fit) {
  return { fit: fit || "cover", format: state.format, paper: effPaper(), slot, dpi: state.dpi,
    paperName: (effPaper() === "ISO" ? { wall: "A3", desk: "A5" } : { wall: "Tabloid", desk: "half-letter" })[state.format] };
}
function renderTiles() {
  const ol = $("#tiles");
  ol.innerHTML = "";
  const d = defaults();
  renderStage();
  for (const s of SLOTS) {
    const img = imgInfo(state.images[s]);
    const v = img && img.source === "own" ? ownVerdict(img, s) : null;
    const ownFit = img && img.source === "own" && adjFor(s) ? printFit(img, s) : null;
    const bad = (v && v.some((x) => x.level === "fail")) || (ownFit && ownFit.level === "fail");
    const fit = img && img.source !== "own" ? printFit(img, s) : null;
    const flag = bad ? "fail" : fit && fit.level !== "pass" ? fit.level : "";
    ol.append(h("li", { class: [state.images[s] !== d[s] ? "changed" : "", adjFor(s) ? "adj" : "", flag ? "flag-" + flag : "", s === stage.slot ? "on" : ""].join(" ").trim() || null },
      h("button", { class: "tile-btn", type: "button", "aria-current": s === stage.slot ? "true" : null,
        onclick: () => (s === stage.slot ? openPicker(s) : showSlot(s)),
        title: s === stage.slot ? "Change this picture" : `Show ${slotName(s)}`,
        "aria-label": `${slotName(s)}: ${img?.object || "no picture"}${bad ? " (doesn't fit this page)" : ""}. ${s === stage.slot ? "Change picture" : "Show this page"}` },
        photo(img),
        h("span", { class: "cap" }, h("span", { class: "m" }, slotName(s)), h("span", { class: "o" }, img?.object || "—")),
        flag ? h("span", { class: "flag", title: bad ? "This photo doesn't fit the current page" : fit.label }, "!") : null)));
  }
}

/* ------------------------------------------------------------ the month's target */
// Each month's suggested picture is a galaxy, nebula or cluster that stands highest in the
// evening sky that month; the calendar prints when, for the chosen city. This is the same
// sum as kit/skycalc.py transit_simple (within about a minute).
const hms = (v) => { const t = String(v).trim(), sg = t.startsWith("-") ? -1 : 1; const [a, b = 0, c = 0] = t.replace(/^[-+]/, "").split(":").map(Number); return sg * (a + b / 60 + c / 3600); };
function tzMinutes(tz, d) {
  try {
    const s = d.toLocaleString("en-US", { timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    const [md, t] = s.split(", "), [mo, da, yr] = md.split("/").map(Number), [hh, mi] = t.split(":").map(Number);
    return (Date.UTC(yr, mo - 1, da, hh % 24, mi) - d) / 60000;
  } catch (e) { return 0; }
}
/** {time:"22:18", alt:56} for the 15th of month m, or null when the picture has no sky position. */
function highest(img, m, c = cityOf(state.code)) {
  if (!img || !img.ra || !img.dec || !c || !m) return null;
  const dec = hms(img.dec), rad = Math.PI / 180;
  let ra = hms(img.ra) * 15;
  ra += (27 + (m - 0.5) / 12) * (3.075 + 1.336 * Math.sin(ra * rad) * Math.tan(dec * rad)) * 15 / 3600;
  const noon = new Date(Date.UTC(2027, m - 1, 15, 12));
  const t0 = new Date(noon.getTime() - tzMinutes(c.tz, noon) * 60000);
  const jd = t0.getTime() / 86400000 + 2440587.5;
  const lst = (((280.46061837 + 360.98564736629 * (jd - 2451545)) + c.lon) % 360 + 360) % 360;
  const tt = new Date(t0.getTime() + ((((ra - lst) % 360) + 360) % 360) / 360.98564736629 * 86400000);
  const time = tt.toLocaleTimeString("en-GB", { timeZone: c.tz, hour: "2-digit", minute: "2-digit", hour12: false });
  return { time, alt: Math.round(90 - Math.abs(c.lat - dec)) };
}
/** One sentence on why this picture is on this page. */
function whyText(slot, img) {
  const c = cityOf(state.code);
  if (!img) return "";
  if (slot === "cover") return "The cover is chosen to look good on the wall; it isn't tied to a date.";
  const m = +slot, name = img.object || img.title || "This object";
  const hi = highest(img, m, c);
  if (!hi) return img.source === "own"
    ? "Add the object's position (RA and Dec) to your photo to get its best viewing time printed on the page."
    : `${name} is a landscape, so this page has no target time.`;
  const when = `highest at ${hi.time} on 15 ${MONTHS[m - 1]} from ${c.city}`;
  if (hi.alt <= 0) return `${name} never rises above the horizon from ${c.city}. It still prints, but you can't observe it from there; another picture may suit you better.`;
  if (hi.alt < 20) return `Target of the month: ${name}, ${when}, but only ${hi.alt}° up, low in the sky from there.`;
  return `Target of the month: ${name}, ${when}, ${hi.alt}° above the horizon.`;
}

/* ------------------------------------------------------------ stage: a live mock of one page */
const stage = { slot: "01" };
const edCache = new Map();
function edition() {
  const code = state.code;
  if (!edCache.has(code)) edCache.set(code, getJSON(`data/editions/${code}.json`).catch(() => null));
  return edCache.get(code);
}
function showSlot(slot) {
  if (slot === stage.slot) return;
  const fwd = SLOTS.indexOf(slot) > SLOTS.indexOf(stage.slot);
  stage.slot = slot;
  $("#pv-page").value = slot === "cover" ? "cover" : `month:${+slot}`;
  const go = () => { renderTiles(); };
  const page = $("#stage-page");
  if (still() || !page) { go(); return; }
  page.classList.remove("in-l", "in-r");
  page.classList.add(fwd ? "out-l" : "out-r");
  setTimeout(() => {
    go();
    page.classList.remove("out-l", "out-r");
    void page.offsetWidth;
    page.classList.add(fwd ? "in-r" : "in-l");
  }, 180);
  requestAnimationFrame(() => $("#tiles .on")?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" }));
}
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
let stageToken = 0;
async function renderStage() {
  const box = $("#stage-page");
  if (!box) return;
  const tok = ++stageToken;
  const slot = stage.slot, img = imgInfo(state.images[slot]);
  const fmt = state.format;
  $("#stage").dataset.format = fmt;
  $("#stage").dataset.slot = slot === "cover" ? "cover" : "month";
  const z = PE.zone(fmt, effPaper(), slot);
  box.style.setProperty("--pg-ar", `${z.page.w} / ${z.page.h}`);
  box.style.setProperty("--zone", `${((z.kind === "desk" ? z.w / z.page.w : z.h / z.page.h) * 100).toFixed(2)}%`);
  const swap = h("span", { class: "sp-swap" }, "Adjust photo");
  const pic = h("button", { class: "sp-photo", type: "button", onclick: () => openEditor(slot),
    "aria-label": `Adjust the ${slotName(slot)} photo` }, photo(img, { big: true }), swap);
  if (img && img.fit === "band") pic.classList.add("band");
  const credit = h("p", { class: "sp-credit" }, img ? `Image: ${img.credit}` : "");
  let body;
  if (slot === "cover") {
    body = [pic, h("div", { class: "sp-cover" },
      h("small", {}, state.subtitle || "An astronomer's Eye on the Cosmos"),
      h("b", {}, "2027"),
      h("span", {}, state.title || "The Deep Space Explorer"),
      h("em", {}, `${cityOf(state.code).city} edition`)), credit];
  } else {
    const m = +slot, ed = await edition();
    if (tok !== stageToken) return;
    const hi = highest(img, m);
    body = [pic, h("div", { class: "sp-head" }, h("b", {}, MONTHS[m - 1].toUpperCase()),
      h("span", {}, img ? [img.object, img.constellation, hi && hi.alt > 0 ? `highest ${hi.time}` : ""].filter(Boolean).join(" · ") : "")), monthGrid(m, ed), credit];
  }
  box.replaceChildren(...body);
  if (img) framed(img, slot, paramsFor(slot), box.clientWidth || 400).then((cv) => {
    if (tok === stageToken && cv) { cv.classList.add("sp-canvas"); pic.insertBefore(cv, swap); }
  });
  const ab = $("#stage-adjust");
  if (ab) ab.textContent = adjFor(slot) ? "Edit adjustments" : "Adjust photo";
  const why = $("#why");
  if (why) {
    why.textContent = whyText(slot, img);
    const hi = slot !== "cover" && highest(img, +slot);
    why.classList.toggle("low", !!hi && hi.alt < 20);
  }
}
function monthGrid(m, ed) {
  const ws = effWeek(); // 0 = Monday, 6 = Sunday
  const names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const order = ws === 6 ? [6, 0, 1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5, 6];
  const first = (new Date(Date.UTC(2027, m - 1, 1)).getUTCDay() + 6) % 7; // Monday = 0
  const lead = (first - order[0] + 7) % 7;
  const days = new Date(Date.UTC(2027, m, 0)).getUTCDate();
  const evs = new Map();
  if (ed) for (const e of ed.events) {
    if (e.local_date && +e.local_date.slice(5, 7) === m && e.cat !== "moon_phase" && e.cat !== "history") {
      evs.set(+e.local_date.slice(8), e.cat);
    }
  }
  const g = h("div", { class: "sp-grid" }, ...order.map((i) => h("i", {}, names[i])));
  for (let i = 0; i < lead; i++) g.append(h("span", { class: "x" }));
  for (let d = 1; d <= days; d++) {
    const key = `2027-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const lit = ed && ed.illum ? ed.illum[key] : null;
    const c = evs.get(d);
    g.append(h("span", { class: [lit != null && lit <= 25 ? "dark" : "", c ? "ev ev-" + c : ""].join(" ").trim() || null,
      style: `--k:${d}` }, String(d)));
  }
  return g;
}

/* ------------------------------------------------------------ photo editor */
// You set how each page's photo sits: fill or band, position, zoom, rotation, and its
// tone. photoedit.js does the same sums as the engine, so the editor shows what prints.
const PE = window.PhotoEdit;
const adjFor = (slot) => { const a = state.adjust[slot]; return a && a.id === state.images[slot] ? a : null; };
const zoneOf = (slot) => PE.zone(state.format, effPaper(), slot);
const shapeOf = (slot) => `${slot === "cover" ? "cover" : "month"}-${state.format}`;
/** How a page shows a picture before you touch it: the engine's automatic framing for that
    page shape (precomputed in library.json), or measured here for your own photos. */
const autoFrames = new Map();
function baseParams(img, slot) {
  const z = zoneOf(slot), band = img && img.fit === "band";
  const fr = img && img.frame && img.frame[shapeOf(slot)];
  const own = img && autoFrames.get(`${img.id}|${shapeOf(slot)}`);
  return { fit: band ? "band" : "cover",
    zoom: band ? (img.zoom || 1) : fr ? fr[2] : own ? own.zoom : (img && img.zoom) || null,
    angle: band ? 0 : fr ? fr[3] : PE.angleFor(img && img.rotate, img && img.axis, z.w, z.h),
    focus: band ? (img.focus || null) : fr ? [fr[0], fr[1]] : own ? own.focus : (img && img.focus) || null,
    soft: 0.06, backdrop: "blur", tone: Object.assign({}, PE.TONE) };
}
const paramsFor = (slot) => { const a = adjFor(slot); return a ? JSON.parse(JSON.stringify(a)) : baseParams(imgInfo(state.images[slot]), slot); };

/** A copy of the picture the browser can read pixels from (this site's preview, your
    upload, or a host that allows it). */
const editable = new Map();
function loadEditable(img) {
  if (!editable.has(img.id)) {
    const own = img.source === "own";
    const stored = !own && !img.pending && /^[\w.-]+$/.test(img.id || "");
    const urls = [...new Set(own ? [uploads.get(img.id)?.url] : [img.preview, stored && `previews/${img.id}.jpg`,
      img.thumb_url, img.thumb, stored && `thumbs/${img.id}.jpg`])].filter(Boolean);
    const p = (async () => {
      for (const u of urls) {
        try {
          const el = new Image();
          if (/^https?:/.test(u)) el.crossOrigin = "anonymous";
          el.src = u;
          await el.decode();
          return el;
        } catch (e) { /* try the next copy */ }
      }
      throw new Error("no readable copy of this picture");
    })();
    p.catch(() => editable.delete(img.id));
    editable.set(img.id, p);
  }
  return editable.get(img.id);
}
const toneCache = new Map();
function tonedFor(img, el, tone) {
  const k = `${img.id}|${JSON.stringify(tone || {})}`;
  if (!toneCache.has(k)) {
    toneCache.set(k, PE.toned(el, tone || PE.TONE));
    while (toneCache.size > 6) toneCache.delete(toneCache.keys().next().value);
  }
  return toneCache.get(k);
}
const layoutCaches = new WeakMap();
const cacheOf = (src) => { if (!layoutCaches.has(src)) layoutCaches.set(src, {}); return layoutCaches.get(src); };
/** A canvas (cssW wide) with the photo framed exactly as it prints in this slot. */
async function framed(img, slot, p, cssW) {
  try {
    const el = await loadEditable(img);
    const z = zoneOf(slot), src = tonedFor(img, el, p.tone);
    const L = PE.layout(src, z, p, cacheOf(src));
    if (!L.band && !p.focus) autoFrames.set(`${img.id}|${shapeOf(slot)}`, { focus: L.focus, zoom: L.zoom });
    const cv = document.createElement("canvas");
    cv.width = Math.round(Math.min(1400, cssW * (devicePixelRatio || 1)));
    cv.height = Math.round((cv.width * z.h) / z.w);
    PE.draw(cv.getContext("2d"), L, z, cv.width, cv.height);
    cv.setAttribute("aria-hidden", "true");
    return cv;
  } catch (e) { return null; }
}
const fitLevel = (ppi) => ({ ppi, level: ppi >= 180 ? "pass" : ppi >= 120 ? "warn" : "fail",
  label: ppi >= 240 ? "Print sharp" : ppi >= 180 ? "Sharp" : ppi >= 120 ? "Soft up close" : "Too small" });

const ed = { slot: null, img: null, el: null, p: null, base: null, start: null, L: null, src: null, compare: false, raf: 0 };
async function openEditor(slot) {
  const img = imgInfo(state.images[slot]);
  if (!img) return;
  const dlg = $("#editor");
  Object.assign(ed, { slot, img, p: paramsFor(slot), base: baseParams(img, slot), compare: false, L: null });
  ed.start = JSON.stringify(ed.p);
  $("#ed-title").textContent = `Adjust the ${slotName(slot)} photo`;
  $("#ed-sub").textContent = `${img.object || img.title || "Your photo"} · drag to move, scroll or pinch to zoom. What you see is what prints.`;
  const st = $("#ed-stage");
  st.dataset.format = state.format;
  st.dataset.slot = slot === "cover" ? "cover" : "month";
  dlg.showModal();
  $("#ed-busy").hidden = false;
  try { ed.el = await loadEditable(img); }
  catch (e) { $("#ed-busy").textContent = "This picture can't be opened for editing here. Try again in a moment."; return; }
  $("#ed-busy").hidden = true;
  await edPage();
  edPanel();
  edDraw();
}
/* Where the engine prints each piece of text, in % of the page [left, top, width, height],
   measured from its own PDFs (kit/render.py), and the shading it lays over the photo
   (kit/backgrounds.py wall_month, desk_month, full_bleed). */
const PRINT_TEXT = {
  wall: { title: [5.9, 4.7, 60, 8], meta: [6.1, 4.4, 88, 1], sub: [6.1, 13, 50, 1.3], target: [5.9, 40.4, 49, 7.6],
    credit: [55, 47.9, 39, 1.4], grid: [6, 50.9, 88, 31.6], list: [6.1, 85.9, 88, 8.6], foot: [6.1, 96.5, 88, 0.8] },
  desk: { meta: [5.2, 7.5, 30, 1.7], title: [45.6, 8.3, 40, 9], grid: [46.3, 17.4, 48.5, 50.6], list: [47.2, 74.2, 47, 14],
    target: [3.8, 76.2, 38.5, 14.2], credit: [5.2, 92.5, 34, 3] },
  coverwall: { brand: [30, 5.3, 40, 1], kicker: [25, 29.9, 50, 1.8], year: [20, 31.2, 60, 17], sub: [25, 48, 50, 1.7],
    hl: [25, 67.3, 50, 11.5], foot: [20, 94.2, 60, 2.1] },
  coverdesk: { brand: [30, 8.1, 40, 1.8], kicker: [25, 23.6, 50, 3.1], year: [20, 26.4, 60, 25.5], sub: [25, 51.3, 50, 2.8],
    hl: [25, 61.1, 50, 14.2], foot: [20, 90.3, 60, 3.7] },
};
const INK = "7,9,15";
const SHADE = {
  wall: `radial-gradient(42% 7.5% at 30% 8.5%, rgba(${INK},.30), transparent),
    linear-gradient(rgba(${INK},.74) 0%, rgba(${INK},0) 25%, rgba(${INK},0) 42%, rgba(${INK},.62) 52.5%, rgba(${INK},.62) 80%, rgba(${INK},.78) 100%)`,
  desk: `linear-gradient(90deg, transparent 37.8%, rgba(${INK},.64) 48.4%),
    linear-gradient(rgba(${INK},.55), rgba(${INK},0) 14%, rgba(${INK},0) 50%, rgba(${INK},.62)) 0 0 / 47% 100% no-repeat`,
  coverwall: `radial-gradient(55% 16% at 50% 39%, rgba(${INK},.42), transparent),
    linear-gradient(rgba(${INK},.55), rgba(${INK},0) 30%, rgba(${INK},0) 52%, rgba(${INK},.86))`,
  coverdesk: `radial-gradient(55% 16% at 50% 33%, rgba(${INK},.42), transparent),
    linear-gradient(rgba(${INK},.35), rgba(${INK},0) 30%, rgba(${INK},0) 45%, rgba(${INK},.85))`,
};
/** The page as it prints: blurred dark copy, the photo zone, the shading, then the text. */
async function edPage() {
  const page = $("#ed-page"), z = zoneOf(ed.slot), img = ed.img, cover = ed.slot === "cover";
  const kind = cover ? `cover${state.format}` : state.format;
  page.style.setProperty("--pg-ar", `${z.page.w} / ${z.page.h}`);
  page.style.setProperty("--ar", String(z.page.w / z.page.h));
  page.dataset.kind = kind;
  const box = (k, cls, ...kids) => {
    const [l, t, w, hh] = PRINT_TEXT[kind][k];
    return h("div", { class: `ep-t ep-${cls || k}`, style: `left:${l}%;top:${t}%;width:${w}%;height:${hh}%` }, ...kids);
  };
  const base = h("canvas", { id: "ed-base", class: "ep-base", "aria-hidden": "true" });
  const cv = h("canvas", { id: "ed-canvas", tabindex: "0", "aria-label": "The photo: drag to move it, use + and - to zoom" });
  const zw = z.kind === "desk" ? (z.w / z.page.w) * 100 : 100, zh = z.kind === "wall" ? (z.h / z.page.h) * 100 : 100;
  const zoneEl = h("div", { class: `ep-zone ep-zone-${z.kind}`, style: `width:${zw}%;height:${zh}%` }, cv);
  const shade = h("div", { class: "ep-shade", style: `background:${SHADE[kind]}`, "aria-hidden": "true" });
  const city = cityOf(state.code);
  const credit = `Image: ${img.credit || ""}`;
  let text;
  if (cover) {
    text = [box("brand", "", "ARCHISMANCODER"), box("kicker", "", (state.title || "The Deep Space Explorer").toUpperCase()),
      box("year", "", "2027"), box("sub", "", state.subtitle || "An astronomer's Eye on the Cosmos"),
      box("hl", "", h("b", {}, `2027 HIGHLIGHTS FROM ${city.city.toUpperCase()}`), ...["JAN 3 — Quadrantids peak", "AUG 2 — Total solar eclipse", "AUG 13 — Perseids peak", "DEC 14 — Geminids peak"].map((x) => h("span", {}, x))),
      box("foot", "", `${city.city} edition · ${credit}`)];
  } else {
    const m = +ed.slot, hi = highest(img, m);
    const tgt = [h("small", {}, `TARGET OF THE MONTH${img.catalog ? ` · ${img.catalog}` : ""}`), h("b", {}, img.object || img.title || "Your photo"),
      h("span", {}, [img.kind, img.constellation, img.distance].filter(Boolean).join(" · ")),
      hi ? h("span", {}, `Highest ${hi.time} · ${hi.alt}° up from ${city.city}`) : null];
    const grid = h("div", { class: "ep-cells" });
    for (let i = 0; i < 42; i++) grid.append(h("i"));
    text = state.format === "wall"
      ? [box("meta", "", `${String(m).padStart(2, "0")} · 2027`), box("title", "", MONTHS[m - 1].toUpperCase()),
        box("sub", "", "This month's highlight"), box("target", "card", ...tgt), box("credit", "", credit),
        box("grid", "", grid), box("list", "lines"), box("foot", "", "ARCHISMANCODER · THE DEEP SPACE EXPLORER 2027")]
      : [box("meta", "", `${city.city.toUpperCase()}`), box("title", "", MONTHS[m - 1].toUpperCase()), box("grid", "", grid),
        box("list", "lines"), box("target", "card", ...tgt), box("credit", "", credit)];
  }
  page.replaceChildren(base, zoneEl, shade, h("div", { class: "ep-text", "aria-hidden": "true" }, ...text));
  page.classList.toggle("no-text", !$("#ed-text").checked);
  edPointer(cv);
}
function edDraw() {
  cancelAnimationFrame(ed.raf);
  ed.raf = requestAnimationFrame(() => {
    const cv = $("#ed-canvas");
    if (!cv || !ed.el) return;
    const p = ed.compare ? ed.base : ed.p, z = zoneOf(ed.slot);
    const src = tonedFor(ed.img, ed.el, p.tone);
    const L = PE.layout(src, z, p, cacheOf(src));
    const r = cv.getBoundingClientRect();
    const w = Math.round(Math.max(200, r.width) * (devicePixelRatio || 1));
    if (cv.width !== w) { cv.width = w; cv.height = Math.round((w * z.h) / z.w); }
    PE.draw(cv.getContext("2d"), L, z, cv.width, cv.height);
    const bc = $("#ed-base");
    if (bc) {
      const pw = 120, ph = Math.round((pw * z.page.h) / z.page.w);
      if (bc.width !== pw) { bc.width = pw; bc.height = ph; }
      const x = bc.getContext("2d");
      x.filter = "blur(3px) saturate(.75) brightness(.4)";
      x.fillStyle = "#07090F"; x.fillRect(0, 0, pw, ph);
      x.drawImage(cv, 0, 0, cv.width, cv.height, -6, -6, pw + 12, ph + 12);
      x.filter = "none";
    }
    if (!ed.compare) { ed.L = L; ed.src = src; }
    edReadouts(L, src, z);
  });
}
function edReadouts(L, src, z) {
  const img = ed.img, full = img.pixels && img.pixels[0];
  const q = $("#ed-q");
  if (full) {
    const f = fitLevel(PE.ppi(L, z, full, ed.el.naturalWidth || src.width));
    ed.ppi = Math.round(f.ppi);
    q.className = `ed-q q-${f.level}`;
    const paper = (effPaper() === "ISO" ? { wall: "A3", desk: "A5" } : { wall: "Tabloid", desk: "half-letter" })[state.format];
    q.textContent = `${f.label} · ${ed.ppi} ppi on ${paper}`;
    q.title = f.level === "fail" ? "Zoomed in too far for a sharp print: zoom out or choose a larger picture." : "";
  } else { q.textContent = ""; ed.ppi = null; }
  if (!src.toneOK) q.textContent += " · colour changes can't be previewed for this picture";
  for (const [k, el] of Object.entries(ed.outs || {})) el.textContent = ed.fmt[k](edGet(k));
  for (const [k, el] of Object.entries(ed.ins || {})) if (document.activeElement !== el) el.value = edGet(k);
  $("#ed-auto-pos").disabled = !ed.p.focus;
  ed.fitZoom = L.fit || 1;
  const zi = ed.ins && ed.ins.zoom;
  if (zi && !L.band) zi.min = Math.max(0.25, Math.min(0.9, +(L.fit * 0.8).toFixed(2)));
  for (const r of $$("#ed-panel input[name=ed-bd]")) r.checked = r.value === (ed.p.backdrop || "blur");
  $("#ed-out").hidden = L.band;
  $("#ed-apply").disabled = img.source === "own" && full && ed.ppi < 120;
  $("#ed-own-warn").hidden = !$("#ed-apply").disabled;
  for (const r of $$("#ed-panel input[name=ed-fit]")) r.checked = r.value === ed.p.fit;
  $("#ed-rot").hidden = ed.p.fit === "band";
}
const edGet = (k) => (k in PE.TONE ? ed.p.tone[k] : k === "zoom" ? (ed.p.zoom ?? (ed.L && ed.L.zoom) ?? 1) : k === "soft" ? (ed.p.soft ?? 0.06) : ed.p[k]);
function edSet(k, v) {
  if (k in PE.TONE) ed.p.tone[k] = v;
  else {
    if (k === "zoom" && !ed.p.focus && ed.L && !ed.L.band) ed.p.focus = ed.L.focus.slice();  // keep the spot, change the size
    ed.p[k] = v;
  }
  edDraw();
}
/** The controls: framing, light and colour, each a labelled slider (double-click resets). */
function edPanel() {
  ed.outs = {}; ed.ins = {}; ed.fmt = {};
  const pct = (v) => `${v > 0 ? "+" : ""}${Math.round(v * 100)}`;
  const row = (k, label, min, max, step, fmt, reset) => {
    ed.fmt[k] = fmt;
    const id = `ed-${k}`, out = h("output", { for: id }), inp = h("input", { id, type: "range", min, max, step, value: edGet(k) });
    inp.addEventListener("input", () => edSet(k, +inp.value));
    const lab = h("label", { for: id, title: "Double-click to reset" }, label);
    const r = h("div", { class: "ed-row" }, lab, out, inp);
    r.addEventListener("dblclick", () => { edSet(k, reset); inp.value = reset; });
    ed.outs[k] = out; ed.ins[k] = inp;
    return r;
  };
  const band = ed.p.fit === "band";
  $("#ed-framing").replaceChildren(
    row("zoom", "Zoom", band ? 1 : 0.25, band ? 6 : 4, 0.01, (v) => `${(+v).toFixed(2)}×`, 1),
    h("div", { class: "ed-btns" },
      band ? null : h("button", { type: "button", class: "chip", title: "Zoom out until the whole picture shows",
        onclick: () => { ed.p.focus = [0.5, 0.5]; ed.p.zoom = +(ed.fitZoom || 1).toFixed(3); edDraw(); } }, "Fit whole picture"),
      band ? null : h("button", { type: "button", class: "chip", title: "Fill the whole area (crops the picture)",
        onclick: () => { if (ed.L && !ed.p.focus) ed.p.focus = ed.L.focus.slice(); ed.p.zoom = 1; edDraw(); } }, "Fill the area"),
      h("button", { type: "button", class: "chip", id: "ed-auto-pos", title: "The automatic framing: position and zoom",
        onclick: () => { ed.p.focus = null; ed.p.zoom = ed.p.fit === "band" ? 1 : null; edDraw(); } }, "Auto frame")),
    h("div", { id: "ed-out" },
      row("soft", "Soft edges", 0, 0.25, 0.005, (v) => `${Math.round(v * 100)}`, 0.06),
      h("div", { class: "ed-bd-row" }, h("span", {}, "Around the photo"),
        h("div", { class: "seg ed-bd", role: "radiogroup", "aria-label": "What shows around a zoomed-out photo" },
          ...[["blur", "Blurred photo"], ["dark", "Dark sky"]].map(([v, t]) => h("label", {},
            h("input", { type: "radio", name: "ed-bd", value: v, onchange: () => { ed.p.backdrop = v; edDraw(); } }), h("span", {}, t)))))),
    h("div", { id: "ed-rot" },
      row("angle", "Rotate", -180, 180, 0.1, (v) => `${(+v).toFixed(1)}°`, 0),
      h("div", { class: "ed-btns" },
        h("button", { type: "button", class: "chip", onclick: () => edSet("angle", PE.norm180(ed.p.angle + 90)) }, "⟲ 90°"),
        h("button", { type: "button", class: "chip", onclick: () => edSet("angle", PE.norm180(ed.p.angle - 90)) }, "⟳ 90°"),
        h("button", { type: "button", class: "chip", onclick: () => edSet("angle", 0) }, "Level"),
        ed.img.axis ? h("button", { type: "button", class: "chip", title: "Lay the galaxy along the long side",
          onclick: () => { const z = zoneOf(ed.slot); edSet("angle", PE.angleFor("auto", ed.img.axis, z.w, z.h)); } }, "Align galaxy") : null)),
  );
  $("#ed-light").replaceChildren(
    row("exposure", "Exposure", -2, 2, 0.05, (v) => `${v > 0 ? "+" : ""}${(+v).toFixed(2)} EV`, 0),
    row("black", "Black point", 0, 0.3, 0.005, (v) => `${Math.round(v * 100)}`, 0),
    row("contrast", "Contrast", -0.5, 0.8, 0.01, pct, 0),
    row("shadows", "Shadows", -1, 1, 0.01, pct, 0),
    row("highlights", "Highlights", -1, 1, 0.01, pct, 0));
  $("#ed-colour").replaceChildren(
    row("saturation", "Saturation", 0, 2, 0.01, (v) => `${Math.round(v * 100)}%`, 1),
    row("warmth", "Warmth", -1, 1, 0.01, pct, 0));
}
/** Auto tone: lift the darkest sky to black and the brightest light to just under white. */
function edAutoTone() {
  const c = document.createElement("canvas"), s = Math.min(1, 400 / Math.max(ed.el.naturalWidth, ed.el.naturalHeight));
  c.width = Math.round(ed.el.naturalWidth * s); c.height = Math.round(ed.el.naturalHeight * s);
  const x = c.getContext("2d", { willReadFrequently: true });
  x.drawImage(ed.el, 0, 0, c.width, c.height);
  let d;
  try { d = x.getImageData(0, 0, c.width, c.height).data; } catch (e) { return; }
  const L = new Float32Array(d.length / 4);
  for (let i = 0, j = 0; j < L.length; i += 4, j++) L[j] = (d[i] * 0.2126 + d[i + 1] * 0.7152 + d[i + 2] * 0.0722) / 255;
  L.sort();
  const lo = L[Math.floor(L.length * 0.005)], hi = Math.max(0.05, L[Math.floor(L.length * 0.997)]);
  const black = Math.min(0.15, Math.max(0, lo * 0.9));
  const gain = (0.92 * (1 - black) + black) / hi;
  Object.assign(ed.p.tone, { black: +black.toFixed(3), exposure: +Math.max(-1, Math.min(1.5, Math.log2(gain))).toFixed(2), contrast: 0.08 });
  edDraw();
}
/** Drag to move, wheel or pinch to zoom (about the pointer), arrows and +/- from the keyboard. */
function edPointer(cv) {
  const pts = new Map();
  let last = null, pinch = null;
  const zoomMax = () => (ed.p.fit === "band" ? 6 : 4);
  const pan = (dx, dy) => {
    const L = ed.L, z = zoneOf(ed.slot), r = cv.getBoundingClientRect();
    if (!L) return;
    let [fx, fy] = L.focus;
    if (L.band) {
      const [, , cw, ch] = L.win, sw = L.src.width, sh = L.src.height;
      fx -= (dx * cw) / r.width / sw;
      fy -= (dy * ch) / ((L.bandH * r.width) / z.w) / sh;
      fx = Math.min(1, Math.max(0, fx)); fy = Math.min(1, Math.max(0, fy));
    } else {
      const [, , bw, bh] = L.box, P = L.P;
      const dzx = (dx * z.w) / r.width, dzy = (dy * z.h) / r.height;
      fx -= P.cropX ? dzx / P.nw : z.w - P.dst[2] > 1 ? dzx / (z.w - P.dst[2]) : 0;
      fy -= P.cropY ? dzy / P.nh : z.h - P.dst[3] > 1 ? dzy / (z.h - P.dst[3]) : 0;
      const rg = PE.focusRange(bw, bh, z.w, z.h, L.zoom);
      fx = Math.min(rg.x[1], Math.max(rg.x[0], fx)); fy = Math.min(rg.y[1], Math.max(rg.y[0], fy));
    }
    ed.p.focus = [+fx.toFixed(4), +fy.toFixed(4)];
    edDraw();
  };
  const zoomAt = (k, cx, cy) => {
    const L = ed.L, r = cv.getBoundingClientRect();
    if (!L) return;
    const old = ed.p.zoom || L.zoom || 1;
    const nz = Math.min(zoomMax(), Math.max(L.band ? 1 : +($("#ed-zoom")?.min || 0.25), old * k));
    if (nz === old) return;
    // keep the point under the pointer where it is
    const u = (cx - r.left) / r.width, v = (cy - r.top) / r.height;
    let [fx, fy] = L.focus;
    if (!L.band && (old < 1 || nz < 1)) {  // zoomed out: shrink or grow in place
      fx = L.focus[0]; fy = L.focus[1];
    } else if (!L.band) {
      const [, , bw, bh] = L.box, [wx, wy, ww, wh] = L.win;
      const X = wx + u * ww, Y = wy + v * wh, nww = (ww * old) / nz, nwh = (wh * old) / nz;
      fx = (X - u * nww + nww / 2) / bw; fy = (Y - v * nwh + nwh / 2) / bh;
      const rg = PE.focusRange(bw, bh, zoneOf(ed.slot).w, zoneOf(ed.slot).h, nz);
      fx = Math.min(rg.x[1], Math.max(rg.x[0], fx)); fy = Math.min(rg.y[1], Math.max(rg.y[0], fy));
    } else {
      const [wx, , ww] = L.win, X = wx + u * ww, nww = (ww * old) / nz;
      fx = Math.min(1, Math.max(0, (X - u * nww + nww / 2) / L.src.width));
    }
    ed.p.zoom = +nz.toFixed(3);
    ed.p.focus = [+fx.toFixed(4), +fy.toFixed(4)];
    edDraw();
  };
  cv.addEventListener("pointerdown", (e) => {
    cv.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    last = [e.clientX, e.clientY];
    cv.classList.add("grabbing");
    if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); }
  });
  cv.addEventListener("pointermove", (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (pts.size === 2 && pinch) {
      const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      zoomAt(d / pinch, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
      pinch = d;
    } else if (pts.size === 1 && last) {
      pan(e.clientX - last[0], e.clientY - last[1]);
      last = [e.clientX, e.clientY];
    }
  });
  const up = (e) => { pts.delete(e.pointerId); pinch = null; last = pts.size ? [...pts.values()][0] : null; if (!pts.size) cv.classList.remove("grabbing"); };
  cv.addEventListener("pointerup", up);
  cv.addEventListener("pointercancel", up);
  cv.addEventListener("wheel", (e) => { e.preventDefault(); zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY); }, { passive: false });
  cv.addEventListener("dblclick", () => { ed.p.focus = null; ed.p.zoom = ed.p.fit === "band" ? 1 : null; edDraw(); });
  cv.addEventListener("keydown", (e) => {
    const r = cv.getBoundingClientRect(), step = e.shiftKey ? 40 : 8;
    const k = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (k) { e.preventDefault(); pan(...k); }
    else if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomAt(1.1, r.left + r.width / 2, r.top + r.height / 2); }
    else if (e.key === "-") { e.preventDefault(); zoomAt(1 / 1.1, r.left + r.width / 2, r.top + r.height / 2); }
  });
}
function edApply() {
  const p = ed.p, slot = ed.slot;
  const tone = {};
  for (const [k, v] of Object.entries(PE.TONE)) tone[k] = +(+(p.tone[k] ?? v)).toFixed(3);
  const L = ed.L || {};
  const focus = p.focus || L.focus || null;  // resolved, so the print matches what you saw
  const out = { id: ed.img.id, fit: p.fit, zoom: +(+(p.zoom ?? L.zoom ?? 1)).toFixed(3), angle: p.fit === "band" ? 0 : +(+p.angle || 0).toFixed(2),
    focus: focus ? focus.map((v) => +(+v).toFixed(4)) : null, soft: +(+(p.soft ?? 0.06)).toFixed(3), backdrop: p.backdrop || "blur", tone };
  const base = baseParams(ed.img, slot);
  const near = (a, b) => JSON.stringify((a || []).map((v) => +(+v).toFixed(3))) === JSON.stringify((b || []).map((v) => +(+v).toFixed(3)));
  const same = out.fit === base.fit && Math.abs(out.zoom - (base.zoom ?? out.zoom)) < 1e-3 && Math.abs(out.angle - (base.angle || 0)) < 0.01
    && (base.focus ? near(out.focus, base.focus) : !p.focus) && Math.abs(out.soft - 0.06) < 1e-3 && out.backdrop === "blur" && !PE.toneChanged(out.tone);
  if (same) delete state.adjust[slot];
  else {
    out.ppi = Object.assign({}, (state.adjust[slot] && state.adjust[slot].ppi) || {});
    if (ed.ppi) out.ppi[slotKind(slot)] = ed.ppi;
    state.adjust[slot] = out;
  }
  $("#editor").close();
  renderTiles();
  changed();
}
function bindEditor() {
  const dlg = $("#editor");
  $("#ed-cancel").addEventListener("click", () => dlg.close());
  $("#ed-apply").addEventListener("click", edApply);
  $("#ed-reset").addEventListener("click", () => { ed.p = baseParams(ed.img, ed.slot); edPanel(); edDraw(); });
  $("#ed-autotone").addEventListener("click", edAutoTone);
  $("#ed-tone-reset").addEventListener("click", () => { ed.p.tone = Object.assign({}, PE.TONE); edDraw(); });
  $("#ed-text").addEventListener("change", () => $("#ed-page").classList.toggle("no-text", !$("#ed-text").checked));
  for (const r of $$("#ed-panel input[name=ed-fit]")) r.addEventListener("change", () => {
    ed.p.fit = r.value; ed.p.focus = null; ed.p.zoom = r.value === "band" ? 1 : null;
    if (r.value === "band") ed.p.angle = 0;
    edPanel(); edDraw();
  });
  const cmp = $("#ed-compare");
  const on = (v) => () => { ed.compare = v; cmp.classList.toggle("on", v); edDraw(); };
  cmp.addEventListener("pointerdown", on(true));
  for (const ev of ["pointerup", "pointerleave", "pointercancel"]) cmp.addEventListener(ev, on(false));
  cmp.addEventListener("keydown", (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); on(true)(); } });
  cmp.addEventListener("keyup", (e) => { if (e.key === " " || e.key === "Enter") on(false)(); });
  dlg.addEventListener("cancel", (e) => {  // Esc with unsaved changes asks first
    if (JSON.stringify(ed.p) !== ed.start && !confirm("Discard your changes to this photo?")) e.preventDefault();
  });
  new ResizeObserver(() => { if (dlg.open) edDraw(); }).observe($("#ed-stage"));
}

/* ------------------------------------------------------------ picker */
const pk = { slot: "01", view: "lib", filter: "suggested", src: "", q: "", focus: null };
const SRC_FILTERS = [["", "Every source"], ["eso", "ESO"], ["esahubble", "Hubble"], ["esawebb", "Webb"], ["noirlab", "NOIRLab"], ["commons", "Commons"]];
function openPicker(slot) {
  pk.slot = slot; pk.view = "lib"; pk.filter = "suggested"; pk.q = ""; pk.src = "";
  pk.focus = state.images[slot];
  renderPicker();
  const d = $("#picker");
  if (!d.open) d.showModal();
  requestAnimationFrame(() => $("#pk-rail .on")?.scrollIntoView({ block: "nearest", inline: "center" }));
}
$("#picker").addEventListener("click", (e) => { if (e.target.id === "picker") $("#picker").close(); });
$("#picker").addEventListener("close", () => { if (pk.slot !== stage.slot) { stage.slot = pk.slot; $("#pv-page").value = pk.slot === "cover" ? "cover" : `month:${+pk.slot}`; } renderTiles(); });
function choose(id, { close = false } = {}) {
  if (state.images[pk.slot] !== id) delete state.adjust[pk.slot];
  state.images[pk.slot] = id;
  pk.focus = id;
  renderTiles();
  $("#pv-page").value = pk.slot === "cover" ? "cover" : `month:${+pk.slot}`;
  changed();
  if (close) { $("#picker").close(); return; }
  renderPicker({ keepScroll: true });
}
function renderPicker({ keepScroll = false } = {}) {
  const grid = $("#pk-body .pk-grid");
  const top = keepScroll && grid ? grid.scrollTop : 0;
  $("#pk-title").textContent = pk.slot === "cover" ? "Cover picture" : `${slotName(pk.slot)} picture`;
  $("#pk-sub").textContent = pk.slot === "cover"
    ? "Fills the whole front page. Any picture works; the cover isn't tied to a date."
    : `Suggested pictures are objects that stand highest in the ${slotName(pk.slot)} evening sky. The one you pick becomes the month's target, with the time it's highest from ${cityOf(state.code).city}.`;
  // month rail
  const rail = $("#pk-rail");
  rail.innerHTML = "";
  for (const s of SLOTS) {
    const img = imgInfo(state.images[s]);
    rail.append(h("button", { type: "button", class: s === pk.slot ? "on" : null, "aria-current": s === pk.slot ? "true" : null,
      onclick: () => { pk.slot = s; pk.focus = state.images[s]; pk.filter = "suggested"; renderPicker(); } },
      photo(img), h("span", {}, s === "cover" ? "Cover" : MONTHS[+s - 1].slice(0, 3))));
  }
  $$("#pk-views button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.view === pk.view)));
  const body = $("#pk-body");
  body.innerHTML = "";
  body.dataset.view = pk.view;
  if (pk.view === "lib") libView(body, top);
  else if (pk.view === "id") idTab(body);
  else ownTab(body);
}
$$("#pk-views button").forEach((b) => b.addEventListener("click", () => { pk.view = b.dataset.view; renderPicker(); }));
$("#pk-done").addEventListener("click", () => $("#picker").close());

function libList() {
  const all = [...Object.values(LIB.images), ...Object.values(state.extra).filter((m) => !LIB.images[m.id])];
  let list;
  if (pk.filter === "suggested" && !pk.q) {
    const s = LIB.slots.find((x) => x.slot === pk.slot);
    list = (s ? s.options : []).map((id) => LIB.images[id]).filter(Boolean);
    const cur = imgInfo(state.images[pk.slot]);
    if (cur && !list.includes(cur)) list.unshift(cur);
  } else {
    const q = pk.q.toLowerCase();
    list = all.filter((m) => (!pk.src || m.source === pk.src)
      && (!q || [m.object, m.title, m.catalog, m.constellation, m.kind, m.id, m.credit].join(" ").toLowerCase().includes(q)));
  }
  return list;
}
function libView(body, top) {
  const count = Object.keys(LIB.images).length + Object.values(state.extra).filter((m) => !LIB.images[m.id]).length;
  const search = h("input", { type: "search", placeholder: "Search: Orion, M31, nebula, Webb…", value: pk.q, autocomplete: "off", spellcheck: "false", "aria-label": "Search pictures" });
  let t;
  search.addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => { pk.q = search.value.trim(); if (pk.q) pk.filter = "all"; drawGrid(); syncChips(); }, 120); });
  const chip = (key, label) => h("button", { type: "button", class: "chip", "data-k": key, onclick: () => { pk.filter = key; if (key === "suggested") { pk.q = ""; search.value = ""; pk.src = ""; } drawGrid(); syncChips(); } }, label);
  const srcSel = h("select", { "aria-label": "Source", onchange: (e) => { pk.src = e.target.value; pk.filter = "all"; drawGrid(); syncChips(); } },
    SRC_FILTERS.map(([v, l]) => h("option", { value: v, selected: v === pk.src ? true : null }, l)));
  const chips = h("div", { class: "chips" }, chip("suggested", pk.slot === "cover" ? "Suggested for the cover" : `Suggested for ${slotName(pk.slot)}`), chip("all", `All pictures · ${count}`));
  const syncChips = () => $$(".chip", chips).forEach((c) => c.setAttribute("aria-pressed", String(c.dataset.k === pk.filter)));
  const grid = h("div", { class: "pk-grid", role: "listbox", "aria-label": "Pictures" });
  const aside = h("aside", { class: "pk-detail", "aria-live": "polite" });
  const drawGrid = () => {
    const list = libList();
    grid.innerHTML = "";
    if (!list.length) grid.append(h("p", { class: "pk-empty" }, "Nothing matches. Try another word, or look it up by ID."));
    list.forEach((m, i) => grid.append(card(m, i)));
    drawDetail(aside, imgInfo(pk.focus) || list[0]);
  };
  syncChips();
  body.append(h("div", { class: "pk-tools" }, chips, h("div", { class: "pk-find" }, search, srcSel)),
    h("div", { class: "pk-main" }, grid, aside));
  drawGrid();
  grid.scrollTop = top || 0;
  grid.addEventListener("mouseleave", () => drawDetail(aside, imgInfo(pk.focus) || imgInfo(state.images[pk.slot])));
  grid.addEventListener("keydown", (e) => {
    const cards = $$(".card", grid), i = cards.indexOf(document.activeElement);
    if (i < 0) return;
    const cols = Math.max(1, Math.round(grid.clientWidth / cards[0].offsetWidth));
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, ArrowDown: i + cols, ArrowUp: i - cols }[e.key];
    if (to != null && cards[to]) { e.preventDefault(); cards[to].focus(); }
  });
}
function card(img, i) {
  const on = state.images[pk.slot] === img.id;
  const fit = img.source === "own" ? null : printFit(img, pk.slot);
  const own = img.source === "own" ? ownVerdict(img, pk.slot) : null;
  const ownBad = own && own.some((x) => x.level === "fail");
  const b = h("button", { class: "card" + (on ? " on" : ""), type: "button", role: "option", "aria-selected": String(on), style: `--i:${Math.min(i, 14)}`,
    onclick: () => { if (ownBad) { pk.focus = img.id; drawDetail($(".pk-detail"), img); return; } choose(img.id); },
    onmouseenter: () => drawDetail($(".pk-detail"), img), onfocus: () => drawDetail($(".pk-detail"), img) },
    photo(img),
    h("span", { class: "badges" },
      h("span", { class: "src" }, SRC_NAME[img.source] || img.source),
      img.fit === "band" ? h("span", { class: "src" }, "Panorama") : null),
    h("span", { class: "cap" }, h("span", { class: "t" }, img.object || img.title),
      h("span", { class: "s" }, [img.kind, img.constellation].filter(Boolean).join(" · ") || img.title || ""),
      fit ? h("span", { class: `q q-${fit.level}`, title: `${Math.round(fit.ppi)} ppi on this page` }, fit.label) : null,
      (() => { const hi = pk.slot !== "cover" && highest(img, +pk.slot);
        return hi && hi.alt <= 0 ? h("span", { class: "q q-sky" }, `Not visible from ${cityOf(state.code).city}`) : null; })(),
      ownBad ? h("span", { class: "q q-fail" }, "Doesn't fit this page") : null),
    h("span", { class: "tick", "aria-hidden": "true", html: '<svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' }));
  return b;
}
function drawDetail(aside, img) {
  if (!aside) return;
  aside.innerHTML = "";
  if (!img) return;
  const on = state.images[pk.slot] === img.id;
  const fit = img.source === "own" ? null : printFit(img, pk.slot);
  const px = img.pixels && img.pixels[0] ? `${img.pixels[0].toLocaleString()} × ${img.pixels[1].toLocaleString()} px` : "";
  const facts = [["Type", img.kind], ["Catalogue", img.catalog], ["Constellation", img.constellation], ["Distance", img.distance],
    ["Size", px], ["Licence", img.license || (img.source === "own" ? "" : "CC BY 4.0")]].filter(([, v]) => v);
  const v = img.source === "own" ? ownVerdict(img, pk.slot) : null;
  const bad = v && v.some((x) => x.level === "fail");
  aside.append(
    photo(img, { big: true, cls: "pk-hero" }),
    h("div", { class: "pk-info" },
      h("p", { class: "eyebrow" }, SRC_NAME[img.source] || img.source, img.source === "own" ? "" : ` · ${img.id}`),
      h("h4", {}, img.object || img.title),
      img.title && img.title !== img.object ? h("p", { class: "dim" }, img.title) : null,
      pk.slot !== "cover" ? h("p", { class: "skyline" }, whyText(pk.slot, img)) : null,
      fit ? h("p", { class: `fitline q-${fit.level}` }, h("i"), `${fit.label}: ${Math.round(fit.ppi)} ppi on ${paperLabel()}`) : null,
      v ? checklist(v, true) : null,
      h("dl", {}, facts.flatMap(([k, val]) => [h("dt", {}, k), h("dd", {}, val)])),
      h("p", { class: "credit" }, h("span", {}, "Credit "), img.credit || "—"),
      img.note ? h("p", { class: "note" }, img.note) : null,
      img.page ? h("a", { class: "src-link", href: img.page, target: "_blank", rel: "noopener" }, "Open the original page") : null),
    h("div", { class: "pk-act" },
      bad ? h("p", { class: "warn" }, "This photo can't be used on this page as it is.")
        : on ? h("button", { class: "btn ghost wide", type: "button", onclick: () => $("#picker").close() }, "Selected · Done")
          : h("button", { class: "btn primary wide", type: "button", onclick: () => choose(img.id, { close: true }) }, `Use for ${pk.slot === "cover" ? "the cover" : slotName(pk.slot)}`)));
}
const paperLabel = () => `${(effPaper() === "ISO" ? { wall: "A3", desk: "A5" } : { wall: "Tabloid", desk: "half-letter" })[state.format]} ${state.format === "wall" ? "wall" : "desk"} ${pk.slot === "cover" ? "cover" : "pages"}`;
function checklist(items, compact = false) {
  const shown = compact ? items.filter((x) => x.level !== "pass" || ["ppi", "light", "crop"].includes(x.id)) : items;
  return h("ul", { class: "checks" + (compact ? " compact" : "") }, shown.map((x) => h("li", { class: x.level },
    h("i", { "aria-hidden": "true" }), h("div", {}, h("b", {}, x.title), x.detail && !compact ? h("span", {}, x.detail) : null,
      h("span", { class: "sr" }, ` (${x.level === "pass" ? "OK" : x.level === "warn" ? "warning" : "problem"})`)))));
}

/* ------------------------------------------------------------ look up by ID */
async function lookup(text, src) {
  const ct = window.Commons && Commons.title(text);
  if (ct) {  // Commons: checked in the browser, no proxy needed
    const known = Object.values(LIB.images).find((i) => i.commons_title === ct && !i.pending);
    if (known) return known;  // already in the collection (e.g. the Hamois Andromeda)
    const r = (await Commons.info(ct)).get(ct);
    if (!r || !r.ok) throw new Error(`This photo can't be used in a calendar: ${r ? r.reason : "not found"}${r && r.license ? ` (licence: ${r.license})` : ""}.`);
    const slug = ct.toLowerCase().replace(/^file:/, "").replace(/\.(jpe?g|png|tiff?)$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 36);
    const [w, hh] = r.pixels;
    return { id: `wm-${slug}`, source: "commons", commons_title: ct, title: r.title_text, credit: r.credit, license: r.license,
      page: r.page, pixels: r.pixels, renditions: [], file_url: r.file_url, thumb_url: r.thumb_url, gfdl: !!r.gfdl,
      object: "", catalog: "", kind: "", constellation: "", distance: "", ra: "", dec: "",
      fit: w / Math.max(1, hh) > 2.6 ? "band" : "cover", focus: null, zoom: 1, rotate: "auto",
      note: r.sa ? "CC BY-SA: the calendar page that uses it is shared under the same licence." :
        r.gfdl ? "GNU FDL: the calendar adds the full licence text as its last page." : "" };
  }
  const q = new URLSearchParams({ id: text.trim() });
  if (src) q.set("src", src);
  const r = await fetch(`api/meta?${q}`);
  let j = {};
  try { j = await r.json(); } catch (e) { /* not JSON */ }
  if (!r.ok) throw new Error(j.error || `Lookup failed (HTTP ${r.status}).`);
  return j;
}
const FIELDS = [["object", "Object", true], ["catalog", "Catalogue number"], ["kind", "Type of object"],
  ["constellation", "Constellation"], ["distance", "Distance"], ["ra", "RA (hh:mm:ss)"], ["dec", "Dec (±dd:mm:ss)"]];
function metaForm(m, { own = false, onBand = null } = {}) {
  const wrap = h("div", { class: "form2" });
  const credit = h("textarea", { rows: 2, required: true }, m.credit || "");
  wrap.append(h("label", { class: "field full" }, h("span", {}, own ? "Credit printed under the photo (required)" : "Credit, printed in full under the picture"), credit));
  const inputs = { credit };
  for (const [k, label, req] of FIELDS) {
    const i = h("input", { value: m[k] || "", required: req ? true : null, autocomplete: "off" });
    inputs[k] = i;
    wrap.append(h("label", { class: "field" }, h("span", {}, label + (req ? " (required)" : "")), i));
  }
  const band = h("input", { type: "checkbox" });
  band.checked = m.fit === "band";
  if (onBand) band.addEventListener("change", () => onBand(band.checked));
  wrap.append(h("label", { class: "check full" }, band, h("span", {}, "Panorama: show it whole as a full-width band instead of filling the photo area")));
  inputs.band = band;
  return { el: wrap, band, read: () => {
    const o = {};
    for (const [k] of FIELDS) o[k] = inputs[k].value.trim();
    o.credit = credit.value.trim();
    o.fit = band.checked ? "band" : "cover";
    return o;
  } };
}
function idTab(body) {
  const input = h("input", { placeholder: "eso1733a, weic2326a, heic0506a, or a Wikimedia Commons link", autocomplete: "off", spellcheck: "false" });
  const src = h("select", {}, h("option", { value: "" }, "Guess from the ID"), h("option", { value: "eso" }, "ESO"), h("option", { value: "esahubble" }, "ESA/Hubble"), h("option", { value: "esawebb" }, "ESA/Webb"));
  const go = h("button", { class: "btn primary", type: "submit" }, "Look up");
  const out = h("div");
  const form = h("form", { class: "lookup", onsubmit: async (e) => {
    e.preventDefault();
    out.innerHTML = "";
    if (!input.value.trim()) return;
    go.disabled = true;
    out.append(h("p", { class: "hint" }, "Reading the image's page…"));
    try {
      const m = await lookup(input.value, src.value);
      out.innerHTML = "";
      foundCard(out, m);
    } catch (err) {
      out.innerHTML = "";
      out.append(h("p", { class: "warn" }, err.message));
    } finally { go.disabled = false; }
  } }, h("label", { class: "field" }, h("span", {}, "Image ID or link"), input), h("label", { class: "field narrow" }, h("span", {}, "From"), src), go);
  body.append(h("div", { class: "pk-pane" }, h("p", { class: "lead" }, "Use any picture from ",
    h("a", { href: "https://www.eso.org/public/images/", target: "_blank", rel: "noopener" }, "ESO"), ", ",
    h("a", { href: "https://esahubble.org/images/", target: "_blank", rel: "noopener" }, "ESA/Hubble"), ", ",
    h("a", { href: "https://esawebb.org/images/", target: "_blank", rel: "noopener" }, "ESA/Webb"), " or ",
    h("a", { href: "https://commons.wikimedia.org/wiki/Category:Astronomical_images", target: "_blank", rel: "noopener" }, "Wikimedia Commons"),
    ". Paste its ID or link. The credit, size and licence are read from its page; Commons photos must allow reuse with credit and be at least 4000 px."), form, out));
  setTimeout(() => input.focus(), 30);
}
function foundCard(out, m) {
  const f = metaForm(m);
  const ok = h("input", { type: "checkbox" });
  const use = h("button", { class: "btn primary", type: "button", disabled: true }, `Use for ${slotName(pk.slot)}`);
  ok.addEventListener("change", () => (use.disabled = !ok.checked));
  use.addEventListener("click", () => {
    const v = f.read();
    if (!v.credit || !v.object) { alert("The credit and object name are needed."); return; }
    const meta = Object.assign({}, m, v, { license: m.license || "CC BY 4.0" });
    state.extra[meta.id] = meta;
    choose(meta.id, { close: true });
  });
  const fit = printFit(m, pk.slot);
  const px = m.pixels && m.pixels[0] ? `${m.pixels[0].toLocaleString()} × ${m.pixels[1].toLocaleString()} px` : "size unknown";
  out.append(h("div", { class: "found" },
    h("div", {}, photo(Object.assign({}, m, { thumb: m.source === "commons" ? m.thumb_url : null }), { big: true, cls: "pk-hero" }),
      h("p", { class: "fine" }, `${SRC_NAME[m.source]}${m.source === "commons" ? "" : " " + m.id} · ${px} · ${m.license || "CC BY 4.0"} · `, h("a", { href: m.page, target: "_blank", rel: "noopener" }, "page")),
      fit ? h("p", { class: `fitline q-${fit.level}` }, h("i"), `${fit.label}: ${Math.round(fit.ppi)} ppi on ${paperLabel()}`) : null,
      m.note ? h("p", { class: "fine" }, m.note) : null),
    h("div", {}, h("h4", { class: "found-t" }, m.title),
      m.warning ? h("p", { class: "warn" }, m.warning) : null,
      fit && fit.level === "fail" ? h("p", { class: "warn" }, "This picture is too small for this page; it would print blurry.") : null,
      f.el,
      h("label", { class: "check" }, ok, h("span", {}, "I've checked the credit against the image's page.")),
      use)));
}

/* ------------------------------------------------------------ your own photo */
async function analyse(file, slot, fit) {
  const head = new Uint8Array(await file.slice(0, 1 << 20).arrayBuffer());
  const type = IC.sniff(head);
  const info = Object.assign({ type, bytes: file.size }, IC.header(head, type));
  if (!["jpeg", "png", "webp"].includes(type)) return { info, tones: {} };
  // Decode through an <img> (the browser applies EXIF rotation), then work on a ~1600 px copy.
  const url = URL.createObjectURL(file);
  const el = new Image();
  el.src = url;
  try { await el.decode(); } catch (e) { URL.revokeObjectURL(url); info.w = 0; info.h = 0; return { info, tones: {} }; }
  info.w = el.naturalWidth; info.h = el.naturalHeight;
  const k = Math.min(1, 1600 / Math.max(info.w, info.h));
  const cv = document.createElement("canvas");
  cv.width = Math.max(1, Math.round(info.w * k)); cv.height = Math.max(1, Math.round(info.h * k));
  const cx = cv.getContext("2d", { willReadFrequently: true });
  cx.imageSmoothingQuality = "medium";
  cx.drawImage(el, 0, 0, cv.width, cv.height);
  const rgba = cx.getImageData(0, 0, cv.width, cv.height).data;
  // brightness under the text, for each page shape the photo may land on
  const tones = {};
  for (const format of ["wall", "desk"]) for (const paper of ["ISO", "US"]) for (const kind of ["cover", "month"]) {
    const z = IC.zone(format, paper, kind === "cover" ? "cover" : "01");
    const k2 = IC.keep(cv.width, cv.height, z), a = cv.width / cv.height, b = z.w / z.h;
    const crop = fit === "band" ? [1, 1] : a > b ? [k2, 1] : [1, k2];
    tones[`${format}-${paper}-${kind}`] = IC.tones(rgba, cv.width, cv.height, z.text, crop);
  }
  info.tones = tones[`${state.format}-${effPaper()}-${slot === "cover" ? "cover" : "month"}`];
  // fine detail from a full-resolution 512 px square at the centre
  try {
    const s = Math.min(512, info.w, info.h);
    const c2 = document.createElement("canvas");
    c2.width = c2.height = s;
    const x2 = c2.getContext("2d", { willReadFrequently: true });
    x2.drawImage(el, Math.floor((info.w - s) / 2), Math.floor((info.h - s) / 2), s, s, 0, 0, s, s);
    const d = x2.getImageData(0, 0, s, s).data, g = new Float32Array(s * s);
    for (let i = 0; i < s * s; i++) g[i] = 0.2126 * d[4 * i] + 0.7152 * d[4 * i + 1] + 0.0722 * d[4 * i + 2];
    info.detail = IC.detail(g, s);
  } catch (e) { info.detail = null; }
  URL.revokeObjectURL(url);
  return { info, tones };
}
function framePreview(url, slot, fit) {
  const z = IC.zone(state.format, effPaper(), slot);
  const [x0, y0, x1, y1] = z.text;
  return h("figure", { class: "frame" + (fit === "band" ? " band" : ""), style: `aspect-ratio:${z.w.toFixed(3)} / ${z.h.toFixed(3)}` },
    h("img", { src: url, alt: "How your photo fills the page" }),
    h("span", { class: "textzone", style: `left:${x0 * 100}%;top:${y0 * 100}%;width:${(x1 - x0) * 100}%;height:${(y1 - y0) * 100}%` }, h("span", {}, "Month name, dates and events print here")),
    h("figcaption", {}, `How it fills the ${z.label} (${paperLabel()})`));
}
function ownTab(body) {
  const file = h("input", { type: "file", accept: "image/jpeg,image/png,image/webp", class: "sr" });
  const drop = h("label", { class: "drop" }, file,
    h("span", { class: "drop-ico", "aria-hidden": "true", html: '<svg viewBox="0 0 24 24"><path d="M12 16V4m0 0-4.5 4.5M12 4l4.5 4.5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' }),
    h("b", {}, "Drop your astrophoto here, or choose a file"),
    h("span", {}, "JPEG, PNG or WebP. It's checked and read on this device, never uploaded."));
  const result = h("div", { class: "own-result" });
  const pane = h("div", { class: "pk-pane own" },
    h("p", { class: "lead" }, `Before it can go on ${pk.slot === "cover" ? "the cover" : `the ${slotName(pk.slot)} page`}, your photo is checked for print size, shape, brightness behind the text, sharpness, blown highlights and file format, for the ${paperLabel()} you've chosen.`),
    drop, result);
  body.append(pane);
  ["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, () => drop.classList.remove("over")));
  drop.addEventListener("drop", (e) => { e.preventDefault(); if (e.dataTransfer.files[0]) handle(e.dataTransfer.files[0]); });
  file.addEventListener("change", () => file.files[0] && handle(file.files[0]));

  let picked = null;
  async function handle(f) {
    drop.classList.add("compact");
    $("b", drop).textContent = "Drop another photo, or choose a file";
    result.innerHTML = "";
    result.append(h("div", { class: "checking" }, h("span", { class: "spin" }), "Checking your photo…"));
    if (picked && picked.url) URL.revokeObjectURL(picked.url);
    picked = { file: f, url: URL.createObjectURL(f), fit: "cover" };
    try {
      const a = await analyse(f, pk.slot, "cover");
      Object.assign(picked, a);
      if (a.info.w / a.info.h > 2.6) { picked.fit = "band"; picked = Object.assign(picked, await analyse(f, pk.slot, "band")); }
    } catch (e) {
      picked.info = { type: "unknown", bytes: f.size, w: 0, h: 0 };
      picked.tones = {};
    }
    draw();
  }
  function draw() {
    result.innerHTML = "";
    const items = IC.evaluate(Object.assign({}, picked.info, ownCtx(pk.slot, picked.fit)));
    const fails = items.filter((x) => x.level === "fail"), warns = items.filter((x) => x.level === "warn");
    const verdict = fails.length ? ["fail", "This photo can't be used here", `Fix ${fails.length === 1 ? "the problem" : "the problems"} below and try again, or choose another photo.`]
      : warns.length ? ["warn", "Usable, with a few cautions", "Read the notes below and check the preview before printing."]
        : ["pass", "Ready for print", "It meets every check for this page."];
    const f = metaForm({ fit: picked.fit }, { own: true, onBand: async (on) => { picked.fit = on ? "band" : "cover"; Object.assign(picked, await analyse(picked.file, pk.slot, picked.fit)); draw(); } });
    const ok = h("input", { type: "checkbox" });
    const lic = h("input", { placeholder: "e.g. © 2026 Your Name (optional)", autocomplete: "off" });
    const ack = warns.length && !fails.length ? h("input", { type: "checkbox" }) : null;
    const err = h("p", { class: "warn", hidden: true });
    const use = h("button", { class: "btn primary", type: "button", disabled: fails.length ? true : null }, `Use for ${pk.slot === "cover" ? "the cover" : slotName(pk.slot)}`);
    use.addEventListener("click", async () => {
      const v = f.read();
      const miss = !v.credit ? "Add the credit line." : !v.object ? "Name the object in the photo." : !ok.checked ? "Confirm you may print this photo."
        : ack && !ack.checked ? "Tick that you've read the cautions." : "";
      if (miss) { err.hidden = false; err.textContent = miss; return; }
      use.disabled = true;
      let bytes = await picked.file.arrayBuffer(), ext = picked.info.type === "png" ? "png" : "jpg";
      if (picked.info.type === "webp") {  // the print engine takes JPEG and PNG
        const el = new Image(); el.src = picked.url; await el.decode();
        const c = document.createElement("canvas"); c.width = el.naturalWidth; c.height = el.naturalHeight;
        c.getContext("2d").drawImage(el, 0, 0);
        bytes = await (await new Promise((r) => c.toBlob(r, "image/jpeg", 0.95))).arrayBuffer();
        ext = "jpg";
      }
      const id = `own-${Date.now().toString(36)}`;
      uploads.set(id, { bytes, ext, url: picked.url, info: picked.info, tones: picked.tones });
      picked = null; // keep the object URL alive for the tile
      state.extra[id] = Object.assign({ id, source: "own", title: v.object, license: lic.value.trim(), pixels: [0, 0],
        focus: null, zoom: 1, note: "", renditions: [] }, v);
      state.extra[id].pixels = [uploads.get(id).info.w, uploads.get(id).info.h];
      choose(id, { close: true });
    });
    result.append(h("div", { class: `verdict v-${verdict[0]}` }, h("i"), h("div", {}, h("b", {}, verdict[1]), h("span", {}, verdict[2]))),
      h("div", { class: "own-grid" },
        h("div", {}, picked.info.w ? framePreview(picked.url, pk.slot, picked.fit) : null),
        checklist(items)),
      fails.length ? null : h("div", { class: "own-form" }, f.el,
        h("label", { class: "field" }, h("span", {}, "Licence or copyright line (optional)"), lic),
        h("label", { class: "check" }, ok, h("span", {}, "I took this photo, or I have permission to print it.")),
        ack ? h("label", { class: "check" }, ack, h("span", {}, "I've read the cautions and checked how it looks.")) : null,
        err, use));
  }
}

/* ------------------------------------------------------------ worker */
let worker = null, engineUsed = false, jobN = 0;
const pending = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker("worker.js?v=" + encodeURIComponent(BUILD.kit || ""));
  worker.onmessage = (ev) => {
    const m = ev.data;
    const p = pending.get(m.job);
    if (!p) return;
    if (m.type === "progress") p.onProgress(m.text, m.frac);
    else if (m.type === "done") { pending.delete(m.job); p.resolve(m); }
    else if (m.type === "error") { pending.delete(m.job); p.reject(Object.assign(new Error(m.message), { detail: m.detail })); }
  };
  worker.onerror = (e) => {
    for (const [, p] of pending) p.reject(new Error(e.message || "The calendar engine stopped. Reload the page and try again."));
    pending.clear();
    sent.clear();
    worker = null;
  };
  return worker;
}
function rendition(img) {
  const r = img.renditions || [];
  if (r.includes("publicationjpg")) return "publicationjpg";
  if (r.includes("large")) return "large";
  return r[0] || "screen";
}
function makeSpec(pages, dpi) {
  const images = {}, fetches = [], ups = [];
  for (const s of SLOTS) {
    const i = Object.assign({}, imgInfo(state.images[s]));
    delete i.thumb;
    if (i.source === "own") {
      const u = uploads.get(i.id);
      i._key = i.id; i._ext = u.ext;
      if (!sent.has(i.id)) { ups.push({ key: i.id, ext: u.ext, bytes: u.bytes.slice(0) }); sent.add(i.id); }
    } else {
      // 1. the print copy kept in this site's repo (site/library/, made by make_site.py)
      // 2. the original host: Commons directly (it allows it), the observatories through /api/img
      const urls = [];
      if (i.file) urls.push(i.file);
      if (/^[\w.-]+$/.test(i.id || "") && !urls.includes(`library/${i.id}.jpg`)) urls.push(`library/${i.id}.jpg`);
      if (i.source === "commons" && i.file_url) urls.push(i.file_url, `api/img?src=commons&u=${encodeURIComponent(i.file_url)}`);
      else if (i.source !== "licensed" && i.source !== "commons") urls.push(`api/img?src=${i.source}&id=${i.id}&r=${rendition(i)}`);
      i._key = i.id; i._ext = "jpg";
      if (urls.length && !fetches.some((f) => f.key === i._key)) fetches.push({ key: i._key, id: i.id, url: urls[0], alts: urls.slice(1) });
    }
    // exact framing for the engine: yours from the photo editor, else the automatic one
    // this page shows (so the print matches the preview)
    const a = adjFor(s) || baseParams(i, s);
    if (i.id) {
      Object.assign(i, { fit: a.fit, zoom: a.zoom || 1, rotate: a.fit === "band" ? null : +(a.angle || 0),
        focus: a.focus || null, soft: a.soft ?? 0.06, backdrop: a.backdrop || "blur" });
      if (a.fit !== "band" && a.focus == null && a.zoom == null) delete i.zoom;  // not measured yet: engine decides
      if (PE.toneChanged(a.tone)) i.adjust = a.tone; else delete i.adjust;
    }
    images[s] = i;
  }
  const c = cityOf(state.code);
  return {
    spec: { code: c.code, format: state.format, paper: effPaper(), week_start: effWeek(), dpi, pages,
      title: state.title, subtitle: state.subtitle, images,
      // a GNU FDL photo: the full licence text goes in as the last page
      licence: Object.values(images).some((i) => /GFDL/i.test(i.license || "")) ? "data/licences/fdl-1.3.txt" : null },
    fetches, uploads: ups, edition: `data/editions/${c.code}.json`,
  };
}
async function runJob(pages, dpi, onProgress) {
  const w = getWorker();
  engineUsed = true;
  const job = `j${++jobN}`;
  const m = makeSpec(pages, dpi);
  m.spec.holidays = await holidaySpec().catch(() => null);
  m.spec.festivals = await festivalSpec().catch(() => null);
  const cfg = { pyodide: CFG.pyodide || "https://cdn.jsdelivr.net/pyodide/v0.27.7/full/", reportlab: BUILD.reportlab,
    fonts: BUILD.fonts, version: BUILD.kit };
  return new Promise((resolve, reject) => {
    pending.set(job, { resolve, reject, onProgress });
    w.postMessage(Object.assign({ type: "run", job, cfg }, m), m.uploads.map((u) => u.bytes));
  });
}

/* ------------------------------------------------------------ preview */
let pdfjs = null, pvBusy = false, pvAgain = false, pvTimer = null;
function loadScript(src) {
  return new Promise((ok, bad) => document.head.append(h("script", { src, onload: ok, onerror: () => bad(new Error("Could not load " + src)) })));
}
async function getPdfjs() {
  if (pdfjs) return pdfjs;
  const base = (CFG.cdn && CFG.cdn.pdfjs) || "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/";
  await loadScript(base + "pdf.min.js");
  pdfjs = window.pdfjsLib;
  pdfjs.GlobalWorkerOptions.workerSrc = base + "pdf.worker.min.js";
  return pdfjs;
}
function schedulePreview() { clearTimeout(pvTimer); pvTimer = setTimeout(preview, 400); }
async function preview() {
  if (pvBusy) { pvAgain = true; return; }
  pvBusy = true;
  const box = $("#pv-box"), empty = $("#pv-empty"), go = $("#pv-go");
  box.classList.add("busy");
  go.disabled = true;
  const page = $("#pv-page").value;
  try {
    const dpi = state.format === "wall" ? 60 : 96;
    const [res, lib] = await Promise.all([runJob(page, dpi, (t) => { if (!$("#pv-canvas").classList.contains("on")) empty.textContent = t; go.textContent = "Drawing…"; }), getPdfjs()]);
    const doc = await lib.getDocument({ data: res.pdf }).promise;
    const pg = await doc.getPage(1);
    const vp1 = pg.getViewport({ scale: 1 });
    const maxW = Math.min(box.clientWidth - 32, 900), maxH = window.innerHeight * 0.7;
    const scale = Math.min(maxW / vp1.width, maxH / vp1.height);
    const ratio = window.devicePixelRatio || 1;
    const vp = pg.getViewport({ scale: scale * ratio });
    const cv = $("#pv-canvas");
    cv.width = vp.width; cv.height = vp.height;
    cv.style.width = `${vp.width / ratio}px`; cv.style.height = `${vp.height / ratio}px`;
    await pg.render({ canvasContext: cv.getContext("2d"), viewport: vp }).promise;
    cv.classList.add("on");
    empty.hidden = true;
    showWarnings(res.warnings);
  } catch (e) {
    empty.hidden = false;
    $("#pv-canvas").classList.remove("on");
    empty.textContent = "The preview failed: " + e.message;
    console.error(e.detail || e);
  } finally {
    pvBusy = false;
    box.classList.remove("busy");
    go.disabled = false;
    go.textContent = $("#pv-box").hidden ? "Exact print preview" : "Back to quick view";
    if (pvAgain) { pvAgain = false; preview(); }
  }
}
function showWarnings(list) {
  const w = $("#warn");
  if (!list || !list.length) { w.hidden = true; return; }
  w.hidden = false;
  w.textContent = `Some pictures couldn't be downloaded, so those pages use stand-in art marked PLACEHOLDER: ${list.join("; ")}. Try again, or pick another picture.`;
}

/* ------------------------------------------------------------ build */
let lastUrl = null;
async function buildAll() {
  const btn = $("#build");
  const bad = SLOTS.filter((s) => {
    const i = imgInfo(state.images[s]);
    const v = i && i.source === "own" ? ownVerdict(i, s) : null;
    const f = i && i.source === "own" && adjFor(s) ? printFit(i, s) : null;  // zoomed in too far
    return (v && v.some((x) => x.level === "fail")) || (f && f.level === "fail");
  });
  if (bad.length) {
    $("#warn").hidden = false;
    $("#warn").textContent = `Your photo for ${bad.map(slotName).join(", ")} doesn't fit the current format or paper. Open it to see why, or choose another picture.`;
    return;
  }
  btn.disabled = true;
  $("#result").hidden = true;
  $("#progress").hidden = false;
  $("#warn").hidden = true;
  const bar = $("#bar"), st = $("#status");
  const t0 = performance.now();
  try {
    const res = await runJob("all", state.dpi, (text, frac) => { st.textContent = text; bar.style.width = `${Math.round(frac * 100)}%`; });
    bar.style.width = "100%";
    const c = cityOf(state.code);
    const paperName = effPaper() === "ISO" ? (state.format === "wall" ? "A3" : "A5") : (state.format === "wall" ? "Tabloid" : "HalfLetter");
    const name = `DeepSpaceExplorer2027_${c.code}_${state.format === "wall" ? "Wall" : "Desk"}_${paperName}.pdf`;
    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(new Blob([res.pdf], { type: "application/pdf" }));
    const a = $("#download");
    a.href = lastUrl;
    a.download = name;
    a.textContent = `Download your calendar (${(res.pdf.byteLength / 1e6).toFixed(1)} MB PDF)`;
    $("#result-note").textContent = `Built in ${Math.round((performance.now() - t0) / 1000)} s. Print at 100% ("actual size") on ${PAPER[effPaper()][state.format]} paper; the PDF includes bleed for print shops.`;
    $("#result").hidden = false;
    st.textContent = "Done.";
    showWarnings(res.warnings);
  } catch (e) {
    st.textContent = "";
    $("#warn").hidden = false;
    const mem = /memory|allocation|RangeError/i.test(e.message);
    $("#warn").textContent = mem
      ? "Your browser ran out of memory. Choose Good or Home printer quality, or use a desktop browser."
      : `The build stopped: ${e.message}`;
    console.error(e.detail || e);
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------ donate */
function renderDonate() {
  const d = CFG.donate || {};
  const box = $("#donate");
  const cards = [];
  if (d.upi && d.upi.id) {
    const link = (amt) => `upi://pay?${new URLSearchParams(Object.assign({ pa: d.upi.id, pn: d.upi.name || "", tn: d.upi.note || "", cu: "INR" }, amt ? { am: String(amt) } : {}))}`;
    const qr = h("div", { class: "qr", role: "img", "aria-label": "UPI QR code" });
    const amounts = h("div", { class: "amounts" }, (d.upi.amounts || []).map((a) => h("a", { class: "btn ghost", href: link(a) }, `₹${a}`)),
      h("a", { class: "btn ghost", href: link() }, "Any amount"));
    cards.push(h("div", { class: "give" }, h("h3", {}, "UPI (India)"),
      h("p", {}, "Scan with any UPI app, or tap an amount on your phone."), qr, amounts,
      h("p", { class: "upi-id" }, d.upi.id)));
    loadScript((CFG.cdn && CFG.cdn.qrcode) || "https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js")
      .then(() => new window.QRCode(qr, { text: link(), width: 360, height: 360, correctLevel: window.QRCode.CorrectLevel.M }))
      .catch(() => qr.replaceWith(h("p", { class: "hint" }, "Open this page on your phone to pay by UPI.")));
  }
  const intl = [["kofi", "Ko-fi"], ["buymeacoffee", "Buy Me a Coffee"], ["paypal", "PayPal"], ["github_sponsors", "GitHub Sponsors"]]
    .filter(([k]) => d[k]).map(([k, label]) => h("a", { class: "btn ghost", href: d[k], target: "_blank", rel: "noopener" }, label));
  for (const o of d.other || []) if (o.url) intl.push(h("a", { class: "btn ghost", href: o.url, target: "_blank", rel: "noopener" }, o.label || "Donate"));
  if (intl.length) {
    cards.push(h("div", { class: "give" }, h("h3", {}, "Cards and PayPal"),
      h("p", {}, "From anywhere in the world, one-off or monthly."), h("div", { class: "links" }, intl)));
  }
  cards.push(h("div", { class: "give" }, h("h3", {}, "Other ways to help"),
    h("p", {}, "Share the calendar with your astronomy club or class, print one for a friend, or tell us about a wrong date."),
    h("div", { class: "links" }, h("button", { class: "btn ghost sm", type: "button", onclick: async (e) => {
      const url = location.origin + location.pathname;
      try { if (navigator.share) await navigator.share({ title: "Deep Space Explorer 2027", url }); else { await navigator.clipboard.writeText(url); e.target.textContent = "Link copied"; } }
      catch (err) { /* cancelled */ }
    } }, "Share the site"))));
  if (!(d.upi && d.upi.id) && !intl.length) {
    cards.unshift(h("div", { class: "give" }, h("h3", {}, "Donations open soon"),
      h("p", {}, "Payment links haven't been added yet.")));
  }
  box.append(...cards);
}

boot();
})();
