/** The page's analysis queue: one patent runs at a time, the rest wait. */
export interface AnalysisProgress {
  active: string | null;
  queued: string[];
  completed: number;
  total: number;
}

export const IDLE_PROGRESS: AnalysisProgress = Object.freeze({ active: null, queued: [], completed: 0, total: 0 }) as AnalysisProgress;

export function isPending(progress: AnalysisProgress, patentId: string): boolean {
  return progress.active === patentId || progress.queued.includes(patentId);
}

/**
 * A patent already waiting is not counted twice. A patent that is running can be queued once
 * more (e.g., its claims changed mid-run), so the new request is not lost.
 */
export function progressEnqueued(progress: AnalysisProgress, patentId: string): AnalysisProgress {
  if (progress.queued.includes(patentId)) return progress;
  return { ...progress, queued: [...progress.queued, patentId], total: progress.total + 1 };
}

export function progressStarted(progress: AnalysisProgress, patentId: string): AnalysisProgress {
  return { ...progress, active: patentId, queued: progress.queued.filter((id) => id !== patentId) };
}

/** Counts every finished patent, whether or not it produced results; resets once the queue is empty. */
export function progressFinished(progress: AnalysisProgress, patentId: string): AnalysisProgress {
  const active = progress.active === patentId ? null : progress.active;
  if (active === null && progress.queued.length === 0) return IDLE_PROGRESS;
  return { ...progress, active, completed: progress.completed + 1 };
}

export function rowAnalysisState(progress: AnalysisProgress, patentId: string): "analyzing" | "queued" | "idle" {
  if (progress.active === patentId) return "analyzing";
  return progress.queued.includes(patentId) ? "queued" : "idle";
}

export function progressStatusLabel(progress: AnalysisProgress): string | null {
  if (progress.total === 0) return null;
  return `Analyzing patents: ${progress.completed} of ${progress.total} done. Results save as they finish.`;
}
