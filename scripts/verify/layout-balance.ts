/** The shorter of a layout's side-by-side columns must be at least this share of the taller. */
export const EVEN_COLUMNS_MIN_RATIO = 0.8;

export interface ColumnBalance {
  /** The shortest column's height over the tallest's; null when the columns are not side by side or hold nothing. */
  ratio: number | null;
  even: boolean;
}

export function columnBalance(heights: number[], sideBySide: boolean): ColumnBalance {
  const tallest = Math.max(0, ...heights);
  if (!sideBySide || heights.length < 2 || tallest === 0) return { ratio: null, even: true };
  const ratio = Math.min(...heights) / tallest;
  return { ratio: Math.round(ratio * 100) / 100, even: ratio >= EVEN_COLUMNS_MIN_RATIO };
}

/** Why a layout run does not pass; empty when every page was measured and every judged layout is even. */
export function layoutProblems(measurements: Record<string, unknown>): string[] {
  const uneven = (Array.isArray(measurements.uneven) ? measurements.uneven : []) as Array<{ route: string; width: number; name: string; ratio: number }>;
  const unmeasured = (Array.isArray(measurements.unmeasured_pages) ? measurements.unmeasured_pages : []) as string[];
  return [
    ...uneven.map(layout => `${layout.name} is uneven at ${layout.width} px on ${layout.route}: ${layout.ratio}`),
    ...unmeasured.map(page => `${page} could not be measured`),
    ...(Number(measurements.layouts_judged) > 0 ? [] : ['no side-by-side layout was measured']),
  ];
}

/** The app's pages, as hash routes; analytics views take the probe's date range. */
export const LAYOUT_ROUTES = [
  'monitor', 'sessions', 'analytics', 'analytics?view=usage', 'analytics?view=skills',
  'analytics?view=git', 'analytics?view=quality', 'benchmarks',
] as const;
export const LAYOUT_WIDTHS = [1440, 1920] as const;
