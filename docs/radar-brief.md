# Token Launch Radar — brief for review

## Competition
- make.fun bounty "Build the best token launch radar", slug `token-radar-01`, **$1,325** in prizes (1st $1,000, 2nd–5th $50 each, 6th–10th $25 each).
- Deadline **2026-12-14 18:00 CST**. Quota 5 submissions/day, max 10 total, last before deadline is final.
- **Ranking: an AI judge compares dashboards two at a time — rank is by how often the judge picks an entry (pairwise win rate).** There is no numeric Elo-style score. Dashboard quality, clarity and credibility matter as much as the numbers.

## The entry (as built, verified 2026-12-03)
- Repo: `hong1231239/makefun-token-radar` (public, created 2026-12-03). Entry tree: 14 files, 517,269 bytes. No size cap.
- Program: `main.ts` (Node 22, no dependencies, fully offline and deterministic). Reads the **official sealed snapshot** via `--input` (default `/input/snapshot.json`), so the grader's re-run reproduces the same board.
- Output: `board.json` + `data.js` + `dashboard/` (index.html, app.css, app.js, no network) + `screenshots/` (3: board, detail, filtered) + `dossier.json` (built with the kit's official `vendor/makefun-board.ts`, schema `makefun/dossier/v1`).

## The official sealed snapshot (the only input that counts)
- `kit/input/snapshot.json`: as_of **2026-11-14**, DefiLlama fetched 2026-11-14T01:18:33Z, floor_usd **$50,000,000**, **758 protocols**, **40-protocol watchlist**.
- The floor is "a floor, never a ceiling": protocols below the floor are still valid subjects (our 160 early rows come from below the floor).

## The official gate (kit `lib/model.ts`, `boardIssue`) — hard rules
- Board must cover **every slug in the 40-protocol watchlist**.
- Ranks sequential 1..N; sorted by **implied_value_usd DESCENDING** (not expected value).
- Not all rows sharing the same implied value; every `implied_value_usd` a safe positive integer.
- Every row: **3–12 farm steps**, each **20–600 characters**, as a `farm_steps` array of strings.
- The starter model is `radar-1`: 40 watchlist + 160 early = 200 rows. **Our board must stay distinct from the starter** — the submission check refuses an unchanged starter (`duplicate_snapshot`).
- Grader re-runs our program against the sealed snapshot, so the program must read the snapshot, not baked-in data.

## Our scoring model (kept distinct from the starter)
- **Implied value** = TVL × category median mcap/TVL (clamped 0.05–0.60; fewer than 5 comparables → global median 0.204 on the sealed snapshot) × maturity (0.70–1.00 by age) × momentum (1 + 7-day TVL change, clamped 0.80–1.25) × diversification (1.00–1.05 by chain count).
- **Expected value** = implied value × category launch-probability prior (Lending 0.80, DEX 0.85, Derivatives 0.75, Yield 0.70, Yield Aggregator 0.65, Prediction Market 0.60, Risk Curators 0.45, Onchain Capital Allocator 0.45, …).
- Board sorted by **implied_value_usd desc** (per gate); expected value is kept as a computed/displayed field.
- Display score = 100 × sqrt(EV / maxEV), rounded to 0.1.
- Each row has 8 farm steps (strings, 107–320 chars), reusing step content: how to farm the protocol, cost, time, difficulty, risks.

## Current board (rebuilt 2026-12-03, verified)
- 200 rows: 40 watchlist + 160 early. Gate confirmed: 40/40 coverage, ranks 1–200 sequential, sorted by implied desc, all implied values safe positive integers, 8 farm steps/row.
- Top 10 (implied / expected USD): 1. Steakhouse Financial $490.3M/$220.6M, 2. Gauntlet $303.4M/$136.5M, 3. Veda $268.5M/$120.8M, 4. USDD $184.5M/$92.3M, 5. Upshift $103.7M/$46.7M, 6. Bittensor dTAO $86.5M/$73.5M, 7. OnRe $71.2M/$35.6M, 8. Nonce Capital $68.1M/$30.7M, 9. OpenTrade $59.2M/$29.6M, 10. Plume Vaults $52.3M/$26.1M. Row 200: Valdora Finance $220,005 implied.
- **Sentora Curator (old #1) is NOT on the board, and neither is RocketSwap Anubis V2 (old #4).** This is the official shape, not a bug: Sentora is above the $50M floor but not on the sealed watchlist (DefiLlama records a parent protocol for it), so it is neither a watchlist row nor an early row; RocketSwap Anubis V2's name ends in "V2" (versioned pool), excluded by the house watchlist rule, and it is also above the floor. Arcus Perps / Polymarket International are absent from the sealed snapshot entirely.
- Local validation (`scripts/validate.mjs`): ALL CHECKS PASSED; deterministic (board.json, data.js, dossier.json byte-identical across two runs). Official kit check: 4 passed (competition_open, snapshot, license_osi, entrypoint), 1 failed (`transcripts_present` — fixed later by bundling transcripts), 15 skipped, 5 deferred to submission.

## What to review — please give concrete, checkable ideas
1. **The scoring model.** Are the category mcap/TVL multiples, the launch-probability priors, and the maturity/momentum/diversification factors reasonable? Any category that is clearly mis-priced? Any factor that should be added or removed? (Keep it deterministic and explainable — the judge reads the method.)
2. **The ranking.** Does the top 10 look defensible to someone who knows DeFi? Any row that looks obviously too high or too low, and why?
3. **The farm steps.** Are the 8 steps per row realistic, specific and actionable (not generic filler)? Any step that is wrong, impossible, or misleading for that protocol?
4. **The dashboard (this decides the prize).** The judge compares dashboards pairwise. What would make ours more likely to be picked: layout, the story the numbers tell, the detail view, the filtered view, missing information, anything confusing or unconvincing?
5. **Anything that could fail the gate or the grader's re-run.** (Do not suggest copying the starter's model — it must stay distinct.)

## Constraints (do not violate)
- Deterministic only (no clock-based behaviour, no unseeded randomness), no network at runtime, no model calls in the program.
- Keep the gate's shape: 40/40 watchlist, sort by implied_value_usd desc, farm_steps 3–12 strings of 20–600 chars.
- Do not propose replacing the whole program with the starter's code; the model must stay ours and distinct.
- **Process note:** you are advising only. The entry's author (Muse) applies any adopted change in its own sessions, because the submission requires a transcript bundle proving the code was authored there. Do not write a replacement main.ts — give the idea, the reasoning, and the expected effect.
