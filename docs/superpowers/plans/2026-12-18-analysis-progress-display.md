# Analysis Progress Display Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show which patents are analyzing or queued, and the overall progress, in the patent table for every analysis run, automatic or manual.

**Architecture:** Queue progress moves into one state object. A small pure module defines the progress transitions and row labels, and is unit-tested. `ProjectWorkspace.tsx` replaces `analyzingPatentId` and `overviewBatchProgress` with it and renders:
- a status line above the table;
- row-level "Analyzing…" or "Queued" text;
- a timing hint in the expanded tiles.

No server changes.

**Tech Stack:** React + TypeScript (Vite), Tailwind, `lucide-react` (`Loader2`), and `node:test` via `tsx --test`.

**Spec:** `docs/superpowers/specs/2026-12-18-analysis-progress-display-design.md`

## Global Constraints
- Frontend only. No change to AI calls, cost or the server.
- Exact copy:
  - status line: `Analyzing patents: {completed} of {total} done. Results save as they finish.`
  - row: `Analyzing…` / `Queued`
  - tile hint: `Legal analysis usually takes about 20 seconds.`
  - batch button: `Analyzing {completed} of {total}` / `Analyze unanalyzed`
- Status text uses `role="status"`. The status line disappears when the queue is empty.
- Forward citations stay visible in the row while a patent analyzes (they aren't AI).
- No new dependencies. Reuse `Loader2`, already imported in `ProjectWorkspace.tsx`.
- Project rules: no push or merge; work on `Production`; one commit per task.

## Review Focus
1. **The same patent enqueued twice** (the automatic effect plus a batch click, or two effect runs): it should be counted and shown once. Test: `enqueue of a patent already pending is ignored` (Task 1).
2. **A request that fails or throws:** the counter still advances and the patent leaves "Analyzing…". Test: `finished advances even without results and clears active` (Task 1), plus `finished` called in a `finally` in Task 2.
3. **The queue drains, then a later run starts:** the line disappears, and the next run counts from 0, not from the old total. Test: `draining resets to idle` (Task 1).
4. **Patents added mid-run** (an import while the queue runs): the total grows and the completed count is kept. Test: `enqueue during a run grows total and keeps completed` (Task 1).
5. **A row hidden by search or filters:** it still counts in the status line, because the line counts the queue, not the visible rows. Covered by design: the line reads queue state only (Task 2, step 3).

---

### Task 1: Pure progress module

**Files:**
- Create: `artifacts/zilka-kotab/src/lib/analysis-progress.ts`
- Test: `artifacts/zilka-kotab/src/lib/analysis-progress.test.ts`

**Interfaces:**
- Produces:
  - `interface AnalysisProgress { active: string | null; queued: string[]; completed: number; total: number }`
  - `const IDLE_PROGRESS: AnalysisProgress` (`{ active: null, queued: [], completed: 0, total: 0 }`)
  - `isPending(progress: AnalysisProgress, patentId: string): boolean`: true if active or queued
  - `progressEnqueued(progress: AnalysisProgress, patentId: string): AnalysisProgress`: appends to `queued` and does `total + 1`; returns `progress` unchanged if already pending
  - `progressStarted(progress: AnalysisProgress, patentId: string): AnalysisProgress`: sets `active`, removes it from `queued`
  - `progressFinished(progress: AnalysisProgress, patentId: string): AnalysisProgress`: clears `active` if it equals the id, does `completed + 1`; returns `IDLE_PROGRESS` when nothing is active or queued afterwards
  - `rowAnalysisState(progress: AnalysisProgress, patentId: string): 'analyzing' | 'queued' | 'idle'`
  - `progressStatusLabel(progress: AnalysisProgress): string | null`: null when `total === 0`

- [ ] **Step 1: Write the failing tests** in `analysis-progress.test.ts` (`node:test` + `node:assert/strict`, the same style as `patent-metrics.test.ts`):
  - `enqueue adds to the queue and total`: from `IDLE_PROGRESS`, enqueue `a` then `b`, giving `queued` `['a','b']` and `total` 2.
  - `enqueue of a patent already pending is ignored`: enqueue `a`, start `a`, enqueue `a` again; `total` stays 1 and `queued` is `[]`. Enqueue `b` twice gives `queued` `['b']` and `total` 2.
  - `started moves a patent from queued to active`: `rowAnalysisState(p,'a') === 'analyzing'` and `rowAnalysisState(p,'b') === 'queued'`; an unknown id is `'idle'`.
  - `finished advances even without results and clears active`: enqueue a and b, start a, finish a, giving `active` null, `completed` 1, `total` 2 and `rowAnalysisState(p,'a') === 'idle'`.
  - `enqueue during a run grows total and keeps completed`: after finishing a with b still queued, enqueue c, giving `completed` 1 and `total` 3.
  - `draining resets to idle`: finishing the last pending patent returns a value `deepEqual` to `IDLE_PROGRESS`, and `progressStatusLabel` of it is `null`.
  - `status label copy`: `{active:'b', queued:['c'], completed:3, total:12}` gives `'Analyzing patents: 3 of 12 done. Results save as they finish.'`

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd scripts && pnpm exec tsx --test ../artifacts/zilka-kotab/src/lib/analysis-progress.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `analysis-progress.ts`** with the Interfaces above. Every transition returns a new object; none mutates its input.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd scripts && pnpm exec tsx --test ../artifacts/zilka-kotab/src/lib/*.test.ts`
Expected: all pass (the existing 16 plus the 7 new ones; 1 skipped as before).

- [ ] **Step 5: Commit**

```bash
git add -- artifacts/zilka-kotab/src/lib/analysis-progress.ts artifacts/zilka-kotab/src/lib/analysis-progress.test.ts
git commit -m "Add analysis progress state and labels" -- artifacts/zilka-kotab/src/lib/analysis-progress.ts artifacts/zilka-kotab/src/lib/analysis-progress.test.ts
```

---

### Task 2: Wire progress into the patent table

**Files:**
- Modify: `artifacts/zilka-kotab/src/pages/portal/ProjectWorkspace.tsx`

**Interfaces:**
- Consumes everything Task 1 produces.

- [ ] **Step 1: Replace the queue state** (around lines 600–665):
  - Remove `analyzingPatentId` and `overviewBatchProgress`.
  - Add `const [progress, setProgress] = useState<AnalysisProgress>(IDLE_PROGRESS)`, plus a `pendingIds = useRef(new Set<string>())` mirror, because the enqueue dedupe must be synchronous: the effect can run twice before a re-render.
  - `enqueueAnalysis(patentId)`:
    - if `pendingIds.current.has(patentId)`, return `analysisQueue.current`;
    - otherwise add it to `pendingIds`, call `setProgress(p => progressEnqueued(p, patentId))`, then chain `analyzePatent(patentId)`.
  - `analyzePatent`: calls `setProgress(p => progressStarted(p, id))` at the start. In a `finally`, it removes the id from `pendingIds` and calls `setProgress(p => progressFinished(p, id))`. The existing overview-then-metrics loop and its per-part `try/catch` stay as they are.
  - `analyzePatentsSequentially(ids)` becomes `await Promise.all(ids.map(enqueueAnalysis))`. Counting now lives in `progress`.

- [ ] **Step 2: Batch button** (around line 1040):
  - `disabled={progress.total > 0 || requestAnalysis.isPending}`;
  - label `progress.total > 0 ? \`Analyzing ${progress.completed} of ${progress.total}\` : 'Analyze unanalyzed'`.

- [ ] **Step 3: Status line:** directly after the toolbar block (the `div` ending after the batch button, around line 1056), render the line when `progressStatusLabel(progress)` isn't null:
  - `<p role="status">` with a `Loader2` (`h-3.5 w-3.5 animate-spin`) and the label;
  - styling `mt-3 flex items-center gap-2 text-xs text-muted-foreground`.

- [ ] **Step 4: Collapsed row:**
  - In the patent row (around line 1117), set `const rowState = rowAnalysisState(progress, patent.publicId)` and `const analyzing = rowState === 'analyzing'` (this keeps the existing `analyzing` uses in the expanded view).
  - In the metric breakdown, when `rowState !== 'idle'`, replace the four `MetricBreakdownItem`s and their `/` separators with one `<span role="status" className="inline-flex items-center gap-1 whitespace-nowrap text-[10px] font-semibold text-primary">`:
    - `analyzing`: `Loader2` (`h-3 w-3 animate-spin`) and `Analyzing…`;
    - `queued`: `Queued` in `text-muted-foreground`.
  - Then a `/` separator and the unchanged `Fwd cites` item.
  - Keep the same row height so the table doesn't shift.

- [ ] **Step 5: Expanded tiles:** below the metric tile grid (the tiles built from `metricTileLabel`, around line 1174), when `analyzing && patent.analysis?.missing.some((key) => key !== 'overview')`, render `<p className="mt-1.5 text-[10px] text-muted-foreground">Legal analysis usually takes about 20 seconds.</p>`.

- [ ] **Step 6: Typecheck and tests**

Run: `pnpm run typecheck` from the repo root. Then run `cd scripts && pnpm exec tsx --test ../artifacts/zilka-kotab/src/lib/*.test.ts`.
Expected: typecheck `Done` for all packages; all frontend tests pass.

- [ ] **Step 7: Local check** (the frontend dev server hot-reloads):
  1. On the dev DB (`zilka_prod_copy`), make 3 patents need analysis by adding new patents, or by removing their Firm AI rows only if Ethan agrees.
  2. Open the project and confirm:
     - the status line counts `0 of 3` → `3 of 3`, then disappears;
     - one row shows `Analyzing…` and the others `Queued`;
     - `Fwd cites` stays visible;
     - an expanded analyzing row shows the 20-second hint;
     - clicking "Analyze unanalyzed" during the automatic run doesn't double-count.

- [ ] **Step 8: Commit**

```bash
git commit -m "Show analysis progress in the patent table" -- artifacts/zilka-kotab/src/pages/portal/ProjectWorkspace.tsx
```
