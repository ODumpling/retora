import type { BrowserStateData, SavedState, StateCookie } from '../shared/types'
import { evaluate, type CdpSession } from './cdp'

/** Path of the blank page opened on a site to put its saved storage back. It never reaches the site. */
export const STATE_SEED_PATH = '/__retora_state__'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** How long saving waits for a tab to give its storage. */
const READ_TIMEOUT_MS = 5_000

/** Reads a page's site and its local storage; null for a page on no site, such as about:blank. */
const READ_STORAGE = `(() => {
  if (!/^https?:$/.test(location.protocol)) return null;
  try {
    return [location.origin, Object.entries(localStorage)];
  } catch {
    return null; // storage the page may not use, such as a sandboxed page's
  }
})()`

/**
 * The browser's cookies, and the local storage of each site its open tabs are on: a site's storage can only be read
 * from one of its pages. So a sign-in that ends on another site than the test starts on (a redirect to www., or a
 * popup) is kept whole. `sessions`: the browser's open tabs, the first one first; one must be on a site.
 * A tab that can't give its storage in time (it's loading, or showing a dialog) fails the save, rather than
 * leaving out a token it holds.
 */
export async function captureState(sessions: CdpSession[], origin: string, timeoutMs = READ_TIMEOUT_MS): Promise<BrowserStateData> {
  const unread = new Error('A tab didn’t give its storage: let its page finish loading and answer any dialog in it, then save again.')
  const read = await Promise.all(
    sessions.map((s) =>
      Promise.race([
        evaluate<[string, [string, string][]] | null>(s, READ_STORAGE),
        sleep(timeoutMs).then(() => Promise.reject(unread))
      ]).catch(() => Promise.reject(unread))
    )
  )
  const storage = new Map<string, [string, string][]>()
  for (const r of read) if (r && !storage.has(r[0])) storage.set(r[0], r[1])
  if (!storage.size) throw new Error(`Go to a page of ${origin} to save its state; its storage is read from the page in view.`)
  const { cookies } = await sessions[0].send<{ cookies: (StateCookie & { session?: boolean; partitionKeyOpaque?: boolean })[] }>('Network.getAllCookies')
  return {
    // A cookie partitioned under a site that can't be named can't be put back as it was.
    cookies: cookies.filter((c) => !c.partitionKeyOpaque).map(
      ({ name, value, domain, path, expires, httpOnly, secure, sameSite, partitionKey, session }): StateCookie => ({
        name,
        value,
        domain,
        path,
        // A session cookie has no expiry; it lasts as long as the browser that loads it.
        ...(session || !expires || expires <= 0 ? {} : { expires }),
        httpOnly,
        secure,
        ...(sameSite ? { sameSite } : {}),
        ...(partitionKey ? { partitionKey } : {})
      })
    ),
    origins: [...storage].filter(([, entries]) => entries.length).map(([o, entries]) => ({ origin: o, localStorage: entries.map(([name, value]) => ({ name, value })) }))
  }
}

/** Site data a state replaces, besides cookies. Browsers start empty; this keeps a state exact if one didn't. */
const SITE_DATA = 'local_storage,indexeddb,websql,cache_storage,service_workers'

/**
 * Puts a saved state into the browser: its cookies replace any it has, and the data of its site (and any
 * site it has storage for) is cleared, then each site's local storage is written on a blank page of that
 * site, so nothing the site runs sees it before the test starts.
 */
export async function loadState(s: CdpSession, state: Pick<SavedState, 'name' | 'origin'> & BrowserStateData, timeoutMs = 10_000): Promise<void> {
  for (const origin of new Set([state.origin, ...state.origins.map((o) => o.origin)])) {
    await s.send('Storage.clearDataForOrigin', { origin, storageTypes: SITE_DATA })
  }
  await s.send('Network.clearBrowserCookies')
  if (state.cookies.length) {
    await s.send('Network.setCookies', { cookies: state.cookies }).catch((err: Error) => {
      throw new Error(`Could not load the saved state “${state.name}”: the browser refused its cookies (${err.message}).`)
    })
  }
  const origins = state.origins.filter((o) => o.localStorage.length)
  if (!origins.length) return
  let seeding = true
  // Stays registered (CdpSession has no off); once seeding is over it does nothing.
  s.on('Fetch.requestPaused', (p) => {
    // Once seeding is over, requests are someone else's to answer (a later load's, say).
    if (!seeding) return
    // Only the blank page is answered; anything else (say, once Fetch is used for more) goes on to the site.
    const blank = URL.parse(p.request.url)?.pathname === STATE_SEED_PATH
    void s
      .send(
        blank ? 'Fetch.fulfillRequest' : 'Fetch.continueRequest',
        blank
          ? {
              requestId: p.requestId,
              responseCode: 200,
              responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
              body: Buffer.from('<!doctype html><title>Retora</title><link rel="icon" href="data:,">').toString('base64')
            }
          : { requestId: p.requestId }
      )
      .catch(() => undefined)
  })
  await s.send('Fetch.enable', { patterns: origins.map((o) => ({ urlPattern: `${o.origin}${STATE_SEED_PATH}`, requestStage: 'Request' })) })
  try {
    for (const { origin, localStorage } of origins) {
      const seedUrl = `${origin}${STATE_SEED_PATH}`
      const deadline = Date.now() + timeoutMs
      const res = await Promise.race([s.send('Page.navigate', { url: seedUrl }), sleep(timeoutMs).then(() => ({ errorText: 'its page didn’t open' }))])
      if (res.errorText) throw new Error(`Could not load the saved state for ${origin}: ${res.errorText}`)
      // False until the blank page is open; the error's text if the storage can't be written.
      const write = `location.href === ${JSON.stringify(seedUrl)} && (() => {
        try {
          localStorage.clear();
          for (const [k, v] of ${JSON.stringify(localStorage.map((e) => [e.name, e.value]))}) localStorage.setItem(k, v);
          return true;
        } catch (e) {
          return String(e);
        }
      })()`
      for (;;) {
        const done = await evaluate<boolean | string>(s, write).catch(() => false) // the blank page may not have replaced the last one yet
        if (typeof done === 'string') throw new Error(`Could not load the saved state for ${origin}: ${done}`)
        if (done) break
        if (Date.now() >= deadline) throw new Error(`Could not load the saved state for ${origin}: its page didn’t open.`)
        await sleep(50)
      }
    }
  } finally {
    // A blank page first, so a seed request still paused (its page timed out) is dropped rather than let through to
    // the site; and Back from the test's first page goes to a blank page, as in a new browser.
    const navigated = await s.send('Page.navigate', { url: 'about:blank' }).then(
      () => true,
      () => false // the browser closed, say
    )
    // Opened before the test's first page is, or that page's load would be cut short by it.
    for (const until = Date.now() + 2_000; navigated && Date.now() < until; await sleep(20)) {
      if ((await evaluate<string>(s, 'location.href').catch(() => '')) === 'about:blank') break
    }
    await s.send('Page.resetNavigationHistory').catch(() => undefined)
    seeding = false
    await s.send('Fetch.disable').catch(() => undefined)
  }
}
