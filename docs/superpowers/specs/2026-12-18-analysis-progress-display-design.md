# Design: show analysis progress in the patent table

## Context
When patents are analyzed (automatically on view, or with the batch button), users see no sign that anything is happening until the metrics appear:
- "Analyzing…" shows only inside an **expanded** row, and only for the one patent running at that moment.
- Collapsed rows show "—" for every metric.
- Queued patents show nothing.
- The "Analyzing 3 of 12" counter appears only for manual batch runs.

The metrics call takes 16–23 s per patent, so the wait looks like nothing is happening. Ethan wants a visible notice that metrics are being populated, so the wait feels shorter and clearly intentional.

**Dropped this round (Ethan's decision):** cost work on the Terra call, meaning our own search provider and the paid benchmark rounds. Ethan will raise the own-search idea with Britten (summary at the end).

## Goals / non-goals / anti-goals
- **Goals:** at any moment, a user can see which patents are analyzing, which are queued, and overall progress.
- **Non-goals:** any change to the AI calls, their cost or the server.
- **Anti-goals:**
  - status text that lingers after a run finishes or fails;
  - flicker or layout shift in the table;
  - claiming progress the queue doesn't have.

## Approaches
This is display-only, built on the existing per-page queue, and there's one sensible way to do it. A server-side job status was considered and rejected: the queue already lives in the page, and the plan says not to rely on background work on Replit Autoscale.

## Design (frontend only)
File: `artifacts/zilka-kotab/src/pages/portal/ProjectWorkspace.tsx`, plus a pure helper in `artifacts/zilka-kotab/src/lib/patent-metrics.ts`.

1. **One queue state for every run.**
   - Today the page has `analysisQueue`, `enqueueAnalysis`, `analyzingPatentId` and `overviewBatchProgress` (around lines 600–660).
   - Add `queuedPatentIds` (a set). A patent is added when it's enqueued and removed when its turn starts.
   - Make the done/total counter count every enqueued patent, automatic or manual. It resets when the queue drains.
   - The batch button keeps its "Analyzing X of Y" label from the same state.
2. **Status line above the table** while anything is active or queued: "Analyzing patents: 3 of 12 done. Results save as they finish." It uses `role="status"` and disappears when the queue is empty.
3. **Collapsed row:** the metric breakdown (around line 1138: `MetricBreakdownItem` with `metricInitial`) shows:
   - **active:** a small spinner and "Analyzing…" in place of the four metric letters. Forward citations stay as they are, since they're not AI;
   - **queued:** "Queued";
   - otherwise, the letters as today.
4. **Expanded tiles:** keep "Analyzing…" from `metricTileLabel`, and while active add one muted line: "Legal analysis usually takes about 20 seconds."
5. **Failure:** if a patent's request fails, it leaves the active and queued state as today. Its tiles read "Not analyzed", and the counter still advances, so the line never sticks.

New pure helper `rowAnalysisState(patentId, activeId, queued)` returns `"analyzing" | "queued" | "idle"`. Labels come from it.

## Left to the builder
Spinner styling (reuse the existing `Loader2` icon), exact spacing, and whether "Queued" is shown as text or as a subtle badge.

## Verification
- Unit tests in `src/lib/patent-metrics.test.ts` for `rowAnalysisState` and the row label (active, queued, idle).
- Typecheck, plus the existing frontend and API tests.
- Local check: add 3 or more patents (or clear their analyses on the dev DB copy) and watch:
  - the status line counts up;
  - collapsed rows show "Analyzing…" or "Queued";
  - tiles fill in;
  - the line disappears at the end.

## Note for Britten (own-search idea, not built)
Most of the metrics cost is Azure's web-search fee (about two-thirds of roughly $0.063 per patent, based on unconfirmed list prices). Running our own searches would allow four things: caching results across patents in a portfolio, running queries in parallel, trimming pages before they reach the model, and having the cheap model write the queries. That could cut cost and time noticeably at scale.

Trade-offs:
- a new search vendor;
- queries leave Microsoft's terms;
- a rule is needed on whether the client's (assignee's) name may appear in queries;
- the server would need a locked-down page fetcher;
- a quality benchmark is needed before switching.
