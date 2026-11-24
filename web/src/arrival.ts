/**
 * The hand-off from the landing page's dive to whichever page it lands on. The landing marks the
 * arrival just before it navigates; the app takes the mark once and plays the flash fading out, so
 * the two pages feel like one movement.
 */
let pending = false;

export function markArrival(): void {
  pending = true;
}

export function takeArrival(): boolean {
  const was = pending;
  pending = false;
  return was;
}
