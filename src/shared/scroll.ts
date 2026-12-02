/** How long a scroll waits for a container that can't reach the recorded position to grow, say while a list loads more. */
export const SCROLL_GROWTH_WAIT_MS = 2000

/**
 * Runs in the page: scrolls `el` to (x, y) at once. Says whether it got there, and its scroll size, which
 * changes when the content grows. Shared by replay and exported scripts.
 */
export const SCROLL_ONCE_SOURCE = `(el, x, y) => {
  el.scrollTo({ left: x, top: y, behavior: 'instant' });
  return {
    reached: Math.abs(el.scrollLeft - x) <= 1 && Math.abs(el.scrollTop - y) <= 1,
    size: el.scrollWidth + 'x' + el.scrollHeight
  };
}`

/**
 * Runs in the page (exported scripts): waits for the element, then scrolls it to (x, y). Setting the position again
 * until it sticks lets an infinite list load more on the way. If the element stops growing short of it, it stays
 * scrolled as far as it goes (the window may be a different size than when recorded). False if the element never appeared.
 */
export const SCROLL_TO_SOURCE = `async ([selector, x, y, timeoutMs, growthWaitMs]) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const scrollOnce = ${SCROLL_ONCE_SOURCE.split('\n').join('\n  ')};
  const deadline = Date.now() + timeoutMs;
  let size = '';
  let grewAt = Date.now();
  for (;;) {
    const el = document.querySelector(selector);
    if (el) {
      const now = scrollOnce(el, x, y);
      if (now.reached) return true;
      if (now.size !== size) (size = now.size), (grewAt = Date.now());
      else if (Date.now() - grewAt >= growthWaitMs) return true;
    }
    if (Date.now() >= deadline) return !!el;
    await sleep(100);
  }
}`
