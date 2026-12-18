import type { AnalysisTriage, CurrentAnalysis } from './api-portal';

export type AiMetricKey = keyof CurrentAnalysis['metrics'];
export type MetricFilterValue = 'ALL' | 'NOT_ANALYZED' | AnalysisTriage;

const LEVEL_LABELS: Record<AnalysisTriage, string> = { HIGH: 'High', MEDIUM: 'Medium', LOW: 'Low' };
const METRIC_RUN_TYPES = new Set(['DETECTABILITY', 'INFRINGEMENT', 'VALIDITY', 'CLAIM_SCOPE']);

export function metricTileLabel(analysis: CurrentAnalysis | undefined, key: AiMetricKey, analyzing: boolean) {
  const metric = analysis?.metrics[key];
  if (metric) return LEVEL_LABELS[metric.level];
  return analyzing && analysis?.missing.includes(key) ? 'Analyzing…' : 'Not analyzed';
}

export function metricInitial(analysis: CurrentAnalysis | undefined, key: AiMetricKey) {
  const metric = analysis?.metrics[key];
  return metric ? LEVEL_LABELS[metric.level][0] : '—';
}

export function matchesMetricFilter(analysis: CurrentAnalysis | undefined, key: AiMetricKey, filter: MetricFilterValue) {
  return filter === 'ALL' || (analysis?.metrics[key]?.level ?? 'NOT_ANALYZED') === filter;
}

export function needsAnalysis(analysis: CurrentAnalysis | undefined) {
  return Boolean(analysis?.missing.length);
}

export function analysisRunIsMetric(run: { analysisType: string }) {
  return METRIC_RUN_TYPES.has(run.analysisType);
}

/** Runs are newest first; metric rows are shown on their own and are not the patent's summary. */
export function latestNarrativeRun<T extends { analysisType: string }>(runs: T[]): T | undefined {
  return runs.find((run) => !analysisRunIsMetric(run));
}

export function safeExternalUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}
