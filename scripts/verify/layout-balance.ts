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

/** The app's pages, as hash routes; analytics views take the probe's date range. */
export const LAYOUT_ROUTES = [
  'monitor', 'sessions', 'analytics', 'analytics?view=usage', 'analytics?view=skills',
  'analytics?view=git', 'analytics?view=quality', 'benchmarks',
] as const;
export const LAYOUT_WIDTHS = [1440, 1920] as const;
