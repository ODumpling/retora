/** How long a scroll waits for a container that can't reach the recorded position to grow, say while a list loads more. */
export const SCROLL_GROWTH_WAIT_MS = 2000

/** The furthest a scroll step goes either way, in px: within a 32-bit int, as exported C# takes it. */
export const MAX_SCROLL_PX = 1_000_000_000

/**
 * A scroll offset in whole pixels, or null if it isn't a number in range. It can be negative: a right-to-left
 * element scrolls left from 0, and a reversed one (say, a chat with `column-reverse`) up from 0.
 */
export function scrollOffset(v: unknown): number | null {
  const px = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(px) || Math.abs(px) > MAX_SCROLL_PX) return null
  return Math.round(px) || 0 // not -0
}

/**
 * Runs in the page: scrolls `el` to (x, y) at once. Says whether it got there; whether it can: it's shown (laid out)
 * and lets itself scroll the way it has to go (`overflow: visible` or `clip` doesn't); and its scroll size, which
 * changes when the content grows. Shared by replay and exported scripts.
 */
export const SCROLL_ONCE_SOURCE = `(el, x, y) => {
  el.scrollTo({ left: x, top: y, behavior: 'instant' });
  const shown = el.getClientRects().length > 0;
  const style = getComputedStyle(el);
  const fixed = (overflow, from, to) => Math.abs(from - to) > 1 && (overflow === 'visible' || overflow === 'clip');
  return {
    // A hidden element is at 0, 0 without having scrolled anywhere.
    reached: shown && Math.abs(el.scrollLeft - x) <= 1 && Math.abs(el.scrollTop - y) <= 1,
    shown,
    scrolls: !fixed(style.overflowX, el.scrollLeft, x) && !fixed(style.overflowY, el.scrollTop, y),
    size: el.scrollWidth + 'x' + el.scrollHeight
  };
}`

/**
 * Runs in the page (exported scripts): waits for the element to be shown, then scrolls it to (x, y). Setting the
 * position again until it sticks lets an infinite list load more on the way. If the element stops growing short of
 * it, it stays scrolled as far as it goes (the window may be a different size than when recorded). The element found
 * is kept while it's in the page, as scrolling may change what finds it.
 * Resolves 'ok', 'missing' (never found), 'hidden' (never shown) or 'fixed' (never let itself scroll there).
 */
export const SCROLL_TO_SOURCE = `async ([selector, x, y, timeoutMs, growthWaitMs]) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const scrollOnce = ${SCROLL_ONCE_SOURCE.split('\n').join('\n  ')};
  const deadline = Date.now() + timeoutMs;
  let el = null;
  let size = '';
  let grewAt = Date.now();
  for (;;) {
    if (!el || !el.isConnected) el = document.querySelector(selector);
    const now = el && scrollOnce(el, x, y);
    if (now) {
      if (now.reached) return 'ok';
      if (!now.shown || !now.scrolls) (size = ''), (grewAt = Date.now());
      else if (now.size !== size) (size = now.size), (grewAt = Date.now());
      else if (Date.now() - grewAt >= growthWaitMs) return 'ok';
    }
    if (Date.now() >= deadline) return !now ? 'missing' : !now.shown ? 'hidden' : now.scrolls ? 'ok' : 'fixed';
    await sleep(100);
  }
}`
