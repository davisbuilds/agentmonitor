/** The scroll behavior for a programmatic jump: instant when the reader asked for reduced motion. */
export function jumpScrollBehavior(): ScrollBehavior {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}
