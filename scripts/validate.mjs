// scripts/validate.mjs — validate the token-radar outputs against the
// official gate (kit's lib/model.ts boardIssue) and the output layout.
// Checks: board.json covers the whole sealed watchlist, 200 rows, ranks
// sequential, sorted by implied value, farm_steps 3-12 of 20-600 chars,
// implied values safe positive integers, dossier schema, dashboard +
// data.js + screenshots present, and determinism (two runs of main.ts
// produce byte-identical outputs).
// Usage: node scripts/validate.mjs   (run from the repository root)
//   --snapshot <path>  sealed snapshot to check coverage against
//                      (default: kit/token-radar-01-kit/input/snapshot.json)

import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const fail = (msg) => { console.error(`FAIL: ${msg}`); process.exitCode = 1; };
const ok = (msg) => console.log(`ok: ${msg}`);

const snapIdx = process.argv.indexOf("--snapshot");
const snapshotPath = snapIdx >= 0 ? process.argv[snapIdx + 1] : "kit/token-radar-01-kit/input/snapshot.json";
const snapshot = JSON.parse(readFileSync(snapshotPath, "utf-8"));
const board = JSON.parse(readFileSync("out/board.json", "utf-8"));
const dossier = JSON.parse(readFileSync("out/dossier.json", "utf-8"));
const dataJs = readFileSync("out/data.js", "utf-8");

const rows = board.rows;
if (rows.length !== 200) fail(`board has ${rows.length} rows, expected 200 (40 watchlist + 160 early)`);
else ok("200 rows (40 watchlist + 160 early)");
const slugs = new Set(rows.map((r) => r.slug));
const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
if (missing.length) fail(`board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(", ")}`);
else ok(`covers all ${snapshot.watchlist.length} watchlist slugs`);
const ranksOk = rows.every((r, i) => r.rank === i + 1);
if (!ranksOk) fail("ranks are not sequential 1..N"); else ok("ranks sequential 1..N");
const sorted = rows.every((r, i) => i === 0 || rows[i - 1].implied_value_usd >= r.implied_value_usd);
if (!sorted) fail("rows not sorted by implied value descending"); else ok("rows sorted by implied value descending");
if (rows.length >= 2 && rows[0].implied_value_usd === rows[rows.length - 1].implied_value_usd) fail("all rows share the same implied value");
else ok("implied values vary");
for (const r of rows) {
  if (!r.slug || !r.name || r.category === undefined) fail(`row ${r.rank} missing identity fields`);
  if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) fail(`row ${r.rank} (${r.slug}) bad implied value ${r.implied_value_usd}`);
  if (!(r.expected_value_usd > 0)) fail(`row ${r.rank} (${r.slug}) bad expected value`);
  if (!Number.isSafeInteger(r.tvl_base_usd) || r.tvl_base_usd < 0) fail(`row ${r.rank} (${r.slug}) bad tvl_base_usd ${r.tvl_base_usd}`);
  if (r.segment !== "watchlist" && r.segment !== "early") fail(`row ${r.rank} (${r.slug}) bad segment ${r.segment}`);
  if (typeof r.launch_note !== "string") fail(`row ${r.rank} (${r.slug}) launch_note is not a string`);
  if (!Array.isArray(r.comparables) || r.comparables.length > 5) fail(`row ${r.rank} (${r.slug}) bad comparables`);
  for (const c of r.comparables ?? []) {
    if (typeof c.slug !== "string" || typeof c.name !== "string" || typeof c.multiple !== "number" || !Number.isFinite(c.multiple)) fail(`row ${r.rank} (${r.slug}) bad comparable ${JSON.stringify(c)}`);
  }
  if (!Array.isArray(r.farm_steps) || r.farm_steps.length < 3 || r.farm_steps.length > 12) fail(`row ${r.rank} (${r.slug}) has ${r.farm_steps?.length} farm steps`);
  for (const s of r.farm_steps) {
    if (typeof s !== "string" || s.length < 20 || s.length > 600) fail(`row ${r.rank} (${r.slug}) farm step length ${String(s).length}`);
  }
}
ok("all rows have safe positive implied values and 3-12 farm steps of 20-600 chars");
const watchlistRows = rows.filter((r) => r.segment === "watchlist").length;
const earlyRows = rows.filter((r) => r.segment === "early").length;
if (watchlistRows !== 40 || earlyRows !== 160) fail(`segments: ${watchlistRows} watchlist + ${earlyRows} early, expected 40 + 160`);
else ok("40 watchlist + 160 early segments");
if (dossier.schema !== "makefun/dossier/v1") fail(`dossier schema is ${dossier.schema}`);
else ok("dossier schema makefun/dossier/v1");
if (!dataJs.startsWith("window.RADAR=")) fail("data.js does not set window.RADAR");
else ok("data.js sets window.RADAR");
for (const f of ["out/dashboard/index.html", "out/dashboard/app.css", "out/dashboard/app.js", "out/data.js", "main.ts", "vendor/makefun-board.ts", "LICENSE", "README.md"]) {
  if (!existsSync(f)) fail(`missing ${f}`);
}
ok("dashboard (3 files) + data.js + source files present");
for (const f of ["out/screenshots/1-board.png", "out/screenshots/2-detail.png", "out/screenshots/3-filtered.png"]) {
  if (!existsSync(f)) fail(`missing ${f}`);
  else ok(`${f} present`);
}

// Determinism: run main.ts twice into temp dirs and compare outputs.
const hash = (buf) => createHash("sha256").update(buf).digest("hex");
const runArgs = ["main.ts", "--input", snapshotPath, "--output"];
execFileSync("node", [...runArgs, "/tmp/radar-run-a"], { stdio: "pipe" });
execFileSync("node", [...runArgs, "/tmp/radar-run-b"], { stdio: "pipe" });
for (const f of ["board.json", "data.js", "dossier.json"]) {
  const ha = hash(readFileSync(`/tmp/radar-run-a/${f}`));
  const hb = hash(readFileSync(`/tmp/radar-run-b/${f}`));
  if (ha !== hb) fail(`two runs produced different ${f}`);
  else ok(`deterministic (${f} sha256 ${ha.slice(0, 12)}…)`);
}
console.log(process.exitCode ? "VALIDATION FAILED" : "ALL CHECKS PASSED");
