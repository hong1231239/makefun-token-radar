// Token Launch Radar — dashboard. Reads window.RADAR (data.js, written by
// main.ts from the sealed snapshot) and renders the board. No network, no
// framework: the page, its data and its screenshots are all local files.
// State (tab, filters, sort, compare, open row) lives in location.hash,
// so any view is a shareable, reproducible URL.
const RADAR = window.RADAR;
const rows = RADAR.rows, live = RADAR.live;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const usd = x => x >= 1e9 ? "$" + (x/1e9).toFixed(2) + "B" : x >= 1e6 ? "$" + (x/1e6).toFixed(1) + "M" : x >= 1e3 ? "$" + Math.round(x/1e3) + "K" : "$" + Math.round(x);
const pct = x => x == null ? "n/a" : (x > 0 ? "+" : "") + x.toFixed(1) + "%";
const store = { get(k){ try { return JSON.parse(localStorage.getItem(k) || "[]"); } catch (e) { return []; } },
  set(k, v){ try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} } };
const open = new Set();

// ---- Headline, totals, build hash ---------------------------------------
// One resumable sentence, computed from the data (not hardcoded).
const totalTVL = rows.reduce((a, r) => a + r.tvl_usd, 0);
const totalImplied = rows.reduce((a, r) => a + r.implied_value_usd, 0);
const catsWith5 = new Set(rows.filter(r => r.comparables_used >= 5).map(r => r.category)).size;
$("headline").textContent = `${rows.length} pre-token protocols · ${usd(totalTVL)} total TVL · model implies ${usd(totalImplied)} · ${catsWith5} category multiples from ≥5 comparables`;
$("stats").innerHTML = [
  [RADAR.watchlist_size, "on the watchlist"],
  [rows.length, "shown on the board"],
  [usd(totalTVL), "total TVL on the board"],
  [usd(totalImplied), "total model-implied value"]
].map(([b, s]) => `<div><b>${esc(b)}</b><span>${s}</span></div>`).join("");
$("buildhash").innerHTML = `Board sha256 <code>${esc((RADAR.board_sha256 || "").slice(0, 8))}</code> · snapshot ${esc(RADAR.as_of)} · re-running the program on the sealed snapshot reproduces this board byte for byte.`;

// ---- State + URL hash ----------------------------------------------------
const state = { tab: "all", q: "", cat: "", chain: "", sort: "implied_value_usd", prob: 0, cmpA: rows[0].slug, cmpB: rows[1].slug, open: "" };
function readHash() {
  try {
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get("tab")) state.tab = h.get("tab");
    if (h.get("q") !== null) state.q = h.get("q");
    if (h.get("cat") !== null) state.cat = h.get("cat");
    if (h.get("chain") !== null) state.chain = h.get("chain");
    if (h.get("sort")) state.sort = h.get("sort");
    if (h.get("prob") !== null) state.prob = Number(h.get("prob")) || 0;
    if (h.get("cmpA")) state.cmpA = h.get("cmpA");
    if (h.get("cmpB")) state.cmpB = h.get("cmpB");
    if (h.get("open") !== null) state.open = h.get("open");
  } catch (e) {}
}
function syncHash() {
  const h = new URLSearchParams();
  if (state.tab !== "all") h.set("tab", state.tab);
  if (state.q) h.set("q", state.q);
  if (state.cat) h.set("cat", state.cat);
  if (state.chain) h.set("chain", state.chain);
  if (state.sort !== "implied_value_usd") h.set("sort", state.sort);
  if (state.prob) h.set("prob", String(state.prob));
  if (state.cmpA !== rows[0].slug) h.set("cmpA", state.cmpA);
  if (state.cmpB !== rows[1].slug) h.set("cmpB", state.cmpB);
  if (state.open) h.set("open", state.open);
  const s = h.toString();
  history.replaceState(null, "", s ? "#" + s : location.pathname + location.search);
}

// ---- Tabs -----------------------------------------------------------------
const wlCount = rows.filter(r => r.segment === "watchlist").length;
const erCount = rows.filter(r => r.segment === "early").length;
const TABS = [["all", `All (${rows.length})`], ["watchlist", `Watchlist (${wlCount})`], ["early", `Early (<$50M)`], ["live", `Live Tokens (${live.length})`]];
$("tabs").innerHTML = TABS.map(([k, label]) => `<button type="button" role="tab" data-tab="${k}" aria-selected="${state.tab === k}">${esc(label)}</button>`).join("");
$("tabs").addEventListener("click", e => {
  const b = e.target.closest("button[data-tab]");
  if (!b) return;
  state.tab = b.dataset.tab;
  syncHash();
  render();
});

const uniq = a => [...new Set(a)].sort();
$("cat").innerHTML = '<option value="">All categories</option>' + uniq(rows.map(r => r.category)).map(c => `<option>${esc(c)}</option>`).join("");
$("chain").innerHTML = '<option value="">All chains</option>' + uniq(rows.flatMap(r => r.chains)).map(c => `<option>${esc(c)}</option>`).join("");

// ---- Detail view ----------------------------------------------------------
// Waterfall: TVL -> (curator haircut) -> x multiple -> x maturity ->
// x momentum -> x diversification = implied -> x launch prob = expected.
// Uses tvl_base_usd so the 25% pass-through haircut shows as its own step.
function waterfall(r) {
  const steps = [{ label: "TVL locked", fac: "", value: r.tvl_usd }];
  let v = r.tvl_usd;
  if (r.tvl_base_usd < r.tvl_usd) {
    steps.push({ label: "curator haircut — pass-through TVL counted at 25%", fac: "× 0.25", value: r.tvl_base_usd });
    v = r.tvl_base_usd;
  }
  v = v * r.category_multiple;
  steps.push({ label: r.multiple_source === "category" ? `category multiple (${r.comparables_used} comparables)` : "global median multiple", fac: "× " + r.category_multiple, value: v });
  v = v * r.maturity_factor;
  steps.push({ label: "maturity (age on DefiLlama)", fac: "× " + r.maturity_factor, value: v });
  v = v * r.momentum_factor;
  steps.push({ label: "momentum (7-day TVL change)", fac: "× " + r.momentum_factor, value: v });
  v = v * r.diversification_factor;
  steps.push({ label: "chain diversification", fac: "× " + r.diversification_factor, value: v });
  // The last step shows the row's own implied value (exact); the running
  // product above uses the 3-decimal factors, so it can differ by a hair.
  steps.push({ label: "implied value", fac: "", value: r.implied_value_usd });
  steps.push({ label: "launch probability", fac: "× " + Math.round(r.launch_probability * 100) + "%", value: r.expected_value_usd });
  const base = r.tvl_usd > 0 ? r.tvl_usd : 1;
  return `<div class="wf">` + steps.map(s => {
    const w = Math.max(2, Math.min(100, (s.value / base) * 100)).toFixed(1);
    return `<div class="wf-step"><span class="wf-lab">${esc(s.label)}</span><span class="wf-fac">${esc(s.fac)}</span><b class="wf-val">${usd(s.value)}</b><span class="wf-bar"><i style="width:${w}%"></i></span></div>`;
  }).join("") + `</div>`;
}

function comparablesBlock(r) {
  const conf = r.comparables_used >= 10 ? ["high", "high"] : r.comparables_used >= 5 ? ["medium", "medium"] : ["low", "low"];
  const list = r.comparables.length ? r.comparables.map(c => `${c.name} ${c.multiple}×`).join(", ") : "none";
  const note = r.multiple_source === "category"
    ? `Median of ${r.comparables_used} tokenised comparables in this category. Closest to the median: ${list}.`
    : r.comparables_used === 0
      ? `No tokenised comparable in this category — the board uses the global median (${r.category_multiple}×).`
      : `Only ${r.comparables_used} tokenised comparable${r.comparables_used === 1 ? "" : "s"} in this category, so the board uses the global median (${r.category_multiple}×). The comparable${r.comparables_used === 1 ? "" : "s"}: ${list}.`;
  const lo = r.implied_value_usd * 0.8, hi = r.implied_value_usd * 1.2;
  return `<h3>Comparables <span class="conf conf-${conf[0]}">${conf[1]} confidence</span></h3><p>${esc(note)}</p>
<p>If the multiple were 20% lower or higher, the implied value would be ${usd(lo)}–${usd(hi)}.</p>
<div class="range"><span>${usd(lo)}</span><span class="range-bar"><i></i></span><span>${usd(hi)}</span></div>`;
}

function detail(r) {
  const done = store.get("radar:" + r.slug);
  const steps = r.farm_plan.steps.map(s => `<li><label><input type="checkbox" data-slug="${esc(r.slug)}" data-step="${s.step}" ${done.includes(s.step) ? "checked" : ""}><span class="${done.includes(s.step) ? "done" : ""}"><b>${esc(s.title)}.</b> ${esc(s.detail)}</span></label></li>`).join("");
  const page = `https://defillama.com/protocol/${encodeURIComponent(r.slug)}`;
  return `<div class="det">
<div class="meta"><span><a href="${esc(page)}" target="_blank" rel="noopener noreferrer">DefiLlama page</a></span><span>Chains: ${esc(r.chains.join(", ")) || "n/a"}</span><span>Listed ${esc(r.listed_at ?? "n/a")}</span><span>7d TVL ${pct(r.change_7d)}</span><span>Launch prob ${Math.round(r.launch_probability * 100)}%</span></div>
${r.launch_note ? `<p class="note"><b>Note.</b> ${esc(r.launch_note)}</p>` : ""}
<h3>Why it ranks here</h3><p>${esc(r.thesis)}</p>
<div class="calc">${usd(r.tvl_usd)} TVL × ${r.category_multiple} (${r.multiple_source === "category" ? r.comparables_used + " comparables" : "global median"}) × ${r.maturity_factor} maturity × ${r.momentum_factor} momentum × ${r.diversification_factor} chains = <b>${usd(r.implied_value_usd)}</b> implied; × ${Math.round(r.launch_probability*100)}% launch prior = <b>${usd(r.expected_value_usd)}</b> expected</div>
<h3>Valuation waterfall</h3>
${waterfall(r)}
${comparablesBlock(r)}
<h3>Farm plan <span class="sub">(${esc(r.farm_plan.difficulty)}, about $${r.farm_plan.estimated_cost_usd} in fees plus your deposit, about ${r.farm_plan.estimated_time_minutes} min to set up)</span></h3>
<ol class="steps">${steps}</ol>
<h3>Risks</h3><ul>${r.risks.map(x => `<li>${esc(x)}</li>`).join("")}</ul></div>`;
}

// ---- Board rows -----------------------------------------------------------
// The progress bar shows the revaluation multiple (implied/TVL), not the
// implied value again: the bar says which rows the model thinks are
// undervalued relative to their TVL.
const maxRatio = Math.max(...rows.map(r => r.tvl_usd > 0 ? r.implied_value_usd / r.tvl_usd : 0));
function boardRow(r) {
  const ratio = r.tvl_usd > 0 ? r.implied_value_usd / r.tvl_usd : 0;
  const barW = Math.max(2, (ratio / maxRatio) * 100).toFixed(1);
  const probBand = r.launch_probability >= 0.7 ? "hi" : r.launch_probability >= 0.5 ? "mid" : "lo";
  const chgCls = r.change_7d == null ? "" : r.change_7d >= 0 ? "up" : "dn";
  return `<div class="row" data-slug="${esc(r.slug)}">
<button type="button" aria-expanded="${open.has(r.slug)}">
<span class="rk">${r.rank}</span>
<span class="nm">${esc(r.name)} <span class="badge ${r.segment === "watchlist" ? "wl" : "er"}">${r.segment === "watchlist" ? "Watchlist" : "Early"}</span><br><span class="sub">${esc(r.category ?? "")} · ${esc(r.primary_chain)}${r.chains.length > 1 ? " +" + (r.chains.length - 1) : ""}</span><br><span class="pills"><span class="pill prob ${probBand}">${Math.round(r.launch_probability * 100)}% prob</span><span class="pill chg ${chgCls}">7d ${pct(r.change_7d)}</span></span></span>
<span class="num tv">${usd(r.tvl_usd)}<br><span class="sub">TVL</span></span>
<span class="ev"><b>${usd(r.implied_value_usd)}</b><span class="sub">implied · ${usd(r.expected_value_usd)} expected</span><div class="bar" title="implied/TVL ${ratio.toFixed(3)}×"><i style="width:${barW}%"></i></div></span>
<span class="num sc" title="Score: 100 × √(expected value / max expected value)">${r.score}<br><span class="sub">score</span><br><span class="sub">EV-based</span></span></button>${open.has(r.slug) ? detail(r) : ""}</div>`;
}

// ---- Live view (calibration) ----------------------------------------------
const liveRatios = live.filter(p => p.mcap_usd).map(p => p.implied_value_usd / p.mcap_usd).sort((a, b) => a - b);
// Conventional median: for an even count, the average of the two middle
// values (not the upper middle).
const liveMedianRatio = liveRatios.length
  ? liveRatios.length % 2
    ? liveRatios[Math.floor(liveRatios.length / 2)]
    : (liveRatios[liveRatios.length / 2 - 1] + liveRatios[liveRatios.length / 2]) / 2
  : NaN;
function liveRow(p) {
  const ratio = p.mcap_usd ? p.implied_value_usd / p.mcap_usd : NaN;
  const within = p.mcap_usd ? Math.abs(p.implied_value_usd - p.mcap_usd) / p.mcap_usd <= 0.4 : false;
  return `<div class="row"><button type="button" disabled style="cursor:default">
<span class="rk">●</span>
<span class="nm">${esc(p.name)}<br><span class="sub">${esc(p.category ?? "")} · ${esc((p.chains || []).join(", ")) || "n/a"}</span></span>
<span class="num tv">${usd(p.tvl_usd)}<br><span class="sub">TVL</span></span>
<span class="ev"><b>${usd(p.implied_value_usd)}</b><span class="sub">model implied · ${p.mcap_usd == null ? "n/a" : usd(p.mcap_usd)} actual mcap</span></span>
<span class="num sc" title="model-implied value / actual market cap">${Number.isFinite(ratio) ? ratio.toFixed(2) + "×" : "n/a"}<br><span class="sub">${within ? "within ±40%" : "outside ±40%"}</span></span></button></div>`;
}

// ---- Compare ---------------------------------------------------------------
// Options are built once; renderCompare only redraws the table.
const cmpOpts = rows.map(r => `<option value="${esc(r.slug)}">#${r.rank} ${esc(r.name)}</option>`).join("");
$("cmpA").innerHTML = cmpOpts;
$("cmpB").innerHTML = cmpOpts;
function renderCompare() {
  $("cmpA").value = state.cmpA;
  $("cmpB").value = state.cmpB;
  const a = rows.find(r => r.slug === state.cmpA) || rows[0];
  const b = rows.find(r => r.slug === state.cmpB) || rows[1];
  const factor = (label, fa, fb) => `<tr><th>${esc(label)}</th><td>${fa}</td><td>${fb}</td></tr>`;
  const f = r => ({
    rank: `#${r.rank}`, cat: esc(r.category ?? "—"), seg: r.segment,
    tvl: usd(r.tvl_usd),
    counted: usd(r.tvl_base_usd) + (r.tvl_base_usd < r.tvl_usd ? " (25% — pass-through)" : ""),
    mult: `${r.category_multiple}× (${r.multiple_source === "category" ? r.comparables_used + " comparables" : "global median"})`,
    mat: String(r.maturity_factor), mom: String(r.momentum_factor), div: String(r.diversification_factor),
    prob: `${Math.round(r.launch_probability * 100)}%`,
    imp: usd(r.implied_value_usd), exp: usd(r.expected_value_usd), sc: String(r.score),
    chains: esc(r.chains.join(", ") || "n/a"),
    age: r.age_days == null ? "n/a" : `${r.age_days} days`,
  });
  const fa = f(a), fb = f(b);
  $("cmp").innerHTML = `<table class="cmp"><thead><tr><th></th><th>${esc(a.name)}</th><th>${esc(b.name)}</th></tr></thead><tbody>` +
    factor("Rank", fa.rank, fb.rank) + factor("Category", fa.cat, fb.cat) + factor("Segment", fa.seg, fb.seg) +
    factor("TVL", fa.tvl, fb.tvl) + factor("TVL counted", fa.counted, fb.counted) +
    factor("Multiple", fa.mult, fb.mult) + factor("Maturity", fa.mat, fb.mat) +
    factor("Momentum", fa.mom, fb.mom) + factor("Diversification", fa.div, fb.div) +
    factor("Launch prob", fa.prob, fb.prob) + factor("Implied value", fa.imp, fb.imp) +
    factor("Expected value", fa.exp, fb.exp) + factor("Score (EV-based)", fa.sc, fb.sc) +
    factor("Chains", fa.chains, fb.chains) + factor("Age", fa.age, fb.age) +
    `</tbody></table>`;
}

// ---- Render -----------------------------------------------------------------
function render() {
  // Tabs
  document.querySelectorAll("#tabs button").forEach(b => b.setAttribute("aria-selected", String(b.dataset.tab === state.tab)));
  $("q").value = state.q; $("cat").value = state.cat; $("chain").value = state.chain;
  $("sort").value = state.sort; $("prob").value = String(state.prob);
  renderCompare();

  if (state.tab === "live") {
    const q = state.q.trim().toLowerCase();
    const list = live.filter(p => (!state.cat || p.category === state.cat) && (!state.chain || (p.chains || []).includes(state.chain)) &&
      (!q || (p.name + " " + p.slug + " " + (p.category ?? "")).toLowerCase().includes(q)));
    const key = state.sort === "expected_value_usd" || state.sort === "age_days" ? "mcap_usd" : state.sort;
    list.sort((a, b) => (b[key] ?? -1e18) - (a[key] ?? -1e18));
    const cal = RADAR.live_calibration || { total: live.length, within_40pct: 0 };
    $("count").textContent = `Model-implied value within ±40% of the actual market cap for ${cal.within_40pct} of ${cal.total} live tokens` +
      (Number.isFinite(liveMedianRatio) ? ` · median implied/mcap ${liveMedianRatio.toFixed(2)}× — the model values the TVL, not the token's float and speculation` : "") +
      ` · showing ${list.length} of ${live.length}`;
    $("list").innerHTML = list.length ? list.map(liveRow).join("") : '<div class="empty">No live token matches these filters.</div>';
    return;
  }

  const seg = state.tab === "watchlist" ? "watchlist" : state.tab === "early" ? "early" : "";
  const q = state.q.trim().toLowerCase(), key = state.sort;
  const list = rows.filter(r => (!seg || r.segment === seg) && (!state.cat || r.category === state.cat) && (!state.chain || r.chains.includes(state.chain)) &&
    (!state.prob || r.launch_probability * 100 >= state.prob) &&
    (!q || (r.name + " " + r.slug + " " + (r.category ?? "")).toLowerCase().includes(q)))
    .sort((a, b) => (b[key] ?? -1e18) - (a[key] ?? -1e18));
  const total = state.tab === "watchlist" ? wlCount : state.tab === "early" ? erCount : rows.length;
  $("count").textContent = `${list.length} of ${total} protocols`;
  $("list").innerHTML = list.length ? list.map(boardRow).join("") : '<div class="empty">No protocol matches these filters.</div>';
}

$("list").addEventListener("click", e => {
  const row = e.target.closest(".row");
  if (!row || e.target.closest(".det") || !row.dataset.slug) return;
  const s = row.dataset.slug;
  if (open.has(s)) { open.delete(s); state.open = ""; } else { open.add(s); state.open = s; }
  syncHash();
  render();
});
$("list").addEventListener("change", e => {
  const t = e.target;
  if (!t.dataset.slug) return;
  const k = "radar:" + t.dataset.slug, cur = new Set(store.get(k)), n = Number(t.dataset.step);
  t.checked ? cur.add(n) : cur.delete(n);
  store.set(k, [...cur]);
  t.nextElementSibling.classList.toggle("done", t.checked);
});
["q", "cat", "chain", "sort", "prob"].forEach(id => $(id).addEventListener("input", () => {
  state.q = $("q").value; state.cat = $("cat").value; state.chain = $("chain").value;
  state.sort = $("sort").value; state.prob = Number($("prob").value) || 0;
  syncHash();
  render();
}));
$("cmpA").addEventListener("change", () => { state.cmpA = $("cmpA").value; syncHash(); renderCompare(); });
$("cmpB").addEventListener("change", () => { state.cmpB = $("cmpB").value; syncHash(); renderCompare(); });

readHash();
if (state.open) open.add(state.open);
render();
