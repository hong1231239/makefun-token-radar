// scripts/screenshot.mjs — take the three required screenshots of the
// dashboard with headless Chromium (Playwright, chromium-headless-shell).
// The dashboard reads ../data.js, so screenshots are taken from the built
// output (out/dashboard/index.html), after `node main.ts` has run.
// State lives in location.hash, so each shot is a reproducible URL:
//   board    — the default view (all 200 rows)
//   detail   — #open=<slug>: one row's detail, expanded on load
//   filtered — #tab=early&prob=70: early rows with launch prob >= 70%
// The board and filtered shots fit the viewport height to a row boundary,
// so the bottom card is never cut in half.
// Usage: node scripts/screenshot.mjs   (run from the repository root)
import { chromium } from "playwright";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url)) + "/..";
const base = pathToFileURL(join(ROOT, "out/dashboard/index.html")).href;

const browser = await chromium.launch();

// Resize the viewport so its bottom edge sits just below a complete row
// (plus a little padding), never mid-card.
async function fitViewportToRow(page, targetH) {
  const h = await page.evaluate((targetH) => {
    const rows = [...document.querySelectorAll("#list .row")];
    let best = 0;
    for (const r of rows) {
      const b = r.getBoundingClientRect().bottom;
      if (b <= targetH && b > best) best = b;
    }
    return Math.ceil(best) + 16;
  }, targetH);
  await page.setViewportSize({ width: 1280, height: h });
  await page.waitForTimeout(200);
  return h;
}

// 1. The board (default view, all 200 rows).
{
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(base, { waitUntil: "load" });
  await page.waitForTimeout(500);
  const h = await fitViewportToRow(page, 900);
  await page.screenshot({ path: join(ROOT, "screenshots/1-board.png") });
  console.log(`board: viewport height ${h}`);
  await page.close();
}

// 2. A protocol's detail view: Curvance (Lending, rank 22, 80% launch
// prob, 15 category comparables) — not Steakhouse, a Risk Curator with
// 1 comparable and a 45% launch prob. The waterfall and the concrete
// farm steps are what this shot is for.
{
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(base + "#open=curvance", { waitUntil: "load" });
  await page.waitForTimeout(500);
  const row = page.locator('.row[data-slug="curvance"]');
  await row.waitFor({ state: "visible" });
  await row.screenshot({ path: join(ROOT, "screenshots/2-detail.png") });
  console.log("detail: curvance");
  await page.close();
}

// 3. A filtered view: early rows (<$50M) with launch prob >= 70% — a
// genuinely useful filter state, not a static category pick.
{
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(base + "#tab=early&prob=70", { waitUntil: "load" });
  await page.waitForTimeout(500);
  const h = await fitViewportToRow(page, 900);
  await page.screenshot({ path: join(ROOT, "screenshots/3-filtered.png") });
  console.log(`filtered: viewport height ${h}`);
  await page.close();
}

await browser.close();
console.log("screenshots written to screenshots/");
