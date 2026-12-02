import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchExternal, type BrowserHandle } from '../src/main/browsers'
import { Controller, validateEdit } from '../src/main/controller'
import type { CdpSession } from '../src/main/cdp'
import { answerDialogs, replay } from '../src/main/replayer'
import { describeStep, nextDialogStep } from '../src/shared/steps'
import type { RunnableTest, Step, TestCase } from '../src/shared/types'
import { MemoryVault } from '../src/main/secrets'
import { Store } from '../src/main/store'
import { startFixture } from './fixture'

// Backup locators aren't what these tests are about.
const unstamp = ({ at: _at, fallbacks: _fallbacks, ...s }: Step) => s

describe('dialog steps', () => {
  const dialog = (accept: boolean): Step => ({ type: 'dialog', dialog: 'confirm', message: 'Sure?', accept, at: 0 })
  const click: Step = { type: 'click', selector: '#a', at: 0 }

  it('answers a dialog with the next unanswered dialog step after the running step', () => {
    const steps = [click, dialog(true), dialog(false), click]
    expect(nextDialogStep(steps, 0, new Set())).toBe(1)
    expect(nextDialogStep(steps, 0, new Set([1]))).toBe(2)
    expect(nextDialogStep(steps, 0, new Set([1, 2]))).toBeUndefined()
    // The replay may already wait at the dialog step when the dialog opens.
    expect(nextDialogStep(steps, 1, new Set())).toBe(1)
    expect(nextDialogStep(steps, 3, new Set([1, 2]))).toBeUndefined()
    expect(nextDialogStep([click, click, dialog(true)], 0, new Set())).toBeUndefined()
  })

  it('answers a dialog only with a dialog step of its tab', () => {
    const popupDialog: Step = { ...dialog(true), tab: 1 }
    const steps = [click, popupDialog, dialog(false)]
    expect(nextDialogStep(steps, 0, new Set(), 1)).toBe(1)
    expect(nextDialogStep(steps, 0, new Set(), 0)).toBe(2)
    expect(nextDialogStep([click, popupDialog], 0, new Set(), 0)).toBeUndefined()
    // An action in another tab, between two answers in the popup, doesn't end the popup's run of dialogs.
    expect(nextDialogStep([{ ...click, tab: 1 }, popupDialog, click, popupDialog], 0, new Set([1]), 1)).toBe(3)
    expect(nextDialogStep([{ ...click, tab: 1 }, popupDialog, { ...click, tab: 1 }, popupDialog], 0, new Set([1]), 1)).toBeUndefined()
  })

  it('lets a retried action open its dialogs again, past checks, without a retried check losing them', async () => {
    const listeners: Record<string, (p: unknown) => void> = {}
    const session: CdpSession = { on: (event, listener) => void (listeners[event] = listener), send: async <T>() => ({}) as T }
    const check: Step = { type: 'check', selector: '#log', expected: 'x', match: 'contains', at: 0 }
    const dialogs = answerDialogs([click, check, dialog(true)])
    dialogs.add(session, 0)
    const open = (): void => listeners['Page.javascriptDialogOpening']({ type: 'confirm', message: 'Sure?' })
    open() // while the click runs
    await dialogs.waitFor(2, 100)
    dialogs.forget(0) // the click is tried again
    await expect(dialogs.waitFor(2, 100)).rejects.toThrow('Expected the page to show the confirm “Sure?”, but it showed no dialog.')
    open()
    await dialogs.waitFor(2, 100)
  })

  it('describes how the dialog was answered', () => {
    const base = { type: 'dialog', message: 'Delete\nthe mug?', at: 0 } as const
    expect(describeStep({ ...base, dialog: 'alert', accept: true })).toBe('Close the alert “Delete the mug?”')
    expect(describeStep({ ...base, dialog: 'confirm', accept: true })).toBe('Click OK on the confirm “Delete the mug?”')
    expect(describeStep({ ...base, dialog: 'confirm', accept: false })).toBe('Click Cancel on the confirm “Delete the mug?”')
    expect(describeStep({ ...base, dialog: 'prompt', accept: true, text: 'Cup' })).toBe('Type “Cup” into the prompt “Delete the mug?” and click OK')
    expect(describeStep({ ...base, dialog: 'prompt', accept: false })).toBe('Click Cancel on the prompt “Delete the mug?”')
    expect(describeStep({ ...base, dialog: 'alert', accept: true, message: 'x'.repeat(100) })).toMatch(/^Close the alert “x{79}…”$/)
  })

  it('keeps only what a dialog step has when edited', () => {
    const edit = (step: Record<string, unknown>) =>
      validateEdit({ name: 'T', startUrl: 'https://shop.example/', browser: 'chrome', steps: [{ type: 'navigate', url: '', at: 0 }, step as unknown as Step] }).steps[1]
    expect(edit({ type: 'dialog', dialog: 'prompt', message: 'Name?', accept: true, text: 'Cup', at: 0, extra: 1 })).toEqual({
      type: 'dialog',
      dialog: 'prompt',
      message: 'Name?',
      accept: true,
      text: 'Cup',
      at: 0
    })
    expect(edit({ type: 'dialog', dialog: 'prompt', message: 'Name?', accept: false, text: 'Cup', at: 0 })).not.toHaveProperty('text')
    expect(edit({ type: 'dialog', dialog: 'alert', message: 'Hi', accept: false, at: 0 })).toMatchObject({ accept: true })
    expect(() => edit({ type: 'dialog', dialog: 'beforeunload', message: '', accept: true, at: 0 })).toThrow('Step 2 has an unknown kind of dialog.')
  })

  it('answers a dialog with a step after checks and captures, which only read the page, but not after another action', () => {
    const check: Step = { type: 'check', selector: '#log', expected: 'x', match: 'contains', at: 0 }
    const capture: Step = { type: 'capture', selector: '#n', name: 'n', value: '1', at: 0 }
    expect(nextDialogStep([click, check, capture, dialog(true)], 0, new Set())).toBe(3)
    expect(nextDialogStep([click, check, dialog(true)], 1, new Set())).toBe(2)
    expect(nextDialogStep([click, check, click, dialog(true)], 0, new Set())).toBeUndefined()
  })
})

// Drives a real Chrome (headless). The test answers each dialog as the user would.
describe('record and replay dialogs in Chrome', () => {
  let site: Awaited<ReturnType<typeof startFixture>>
  let dir: string
  let store: Store
  let lastHandle: BrowserHandle | undefined
  const controller = (): Controller =>
    new Controller(
      store,
      async (_kind, opts) => (lastHandle = await launchExternal('chrome', { ...opts, headless: true })),
      () => undefined
    )

  beforeAll(async () => {
    site = await startFixture()
    dir = await mkdtemp(join(tmpdir(), 'retora-'))
    store = new Store(dir, new MemoryVault())
  })
  afterAll(async () => {
    await site.close()
    await rm(dir, { recursive: true, force: true })
  })

  async function record(): Promise<RunnableTest> {
    const c = controller()
    await c.startRecording({ name: 'Rename the mug', startUrl: site.url + 'dialogs', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#del')
    page.once('dialog', (d) => void d.dismiss())
    await page.click('#del')
    page.once('dialog', (d) => void d.accept('Cup'))
    await page.click('#rename')
    page.once('dialog', (d) => void d.accept())
    await page.click('#greet')
    await page.waitForSelector('#log:has-text("greeted")')
    const picked = { selector: '#log', text: await page.textContent('#log') }
    c.addStep({ type: 'check', selector: picked.selector, expected: 'kept;named Cup;greeted;', match: 'equals', actual: picked.text ?? '' })
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    return result.test
  }

  it('records each answered dialog as a step after the action that opened it, and replays the answers', async () => {
    const test = await record()
    expect(test.steps.map(unstamp)).toEqual([
      { type: 'navigate', url: site.url + 'dialogs' },
      { type: 'click', selector: '#del', text: 'Delete' },
      { type: 'dialog', dialog: 'confirm', message: 'Delete the mug?', accept: false },
      { type: 'click', selector: '#rename', text: 'Rename' },
      { type: 'dialog', dialog: 'prompt', message: 'New name?', accept: true, text: 'Cup' },
      { type: 'click', selector: '#greet', text: 'Greet' },
      { type: 'dialog', dialog: 'alert', message: 'Hello!', accept: true },
      { type: 'check', selector: '#log', expected: 'kept;named Cup;greeted;', match: 'equals' }
    ])

    expect(await controller().replayTest(test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })

    // Answered the other way, the page does the other thing.
    const steps = test.steps.map((s, i) =>
      i === 2 ? { ...s, accept: true } : i === 7 ? { ...s, expected: 'deleted;named Cup;greeted;' } : s
    )
    await store.editTest(test.id, validateEdit({ ...test, steps }))
    expect(await controller().replayTest(test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
  }, 180_000)

  it('fails at a dialog step when the page shows no dialog', async () => {
    const test = await record()
    site.dialogsOff = true
    try {
      const r = await controller().replayTest(test.id)
      expect(r).toMatchObject({
        ok: false,
        failedStepIndex: 2,
        error: 'Expected the page to show the confirm “Delete the mug?”, but it showed no dialog.'
      })
    } finally {
      site.dialogsOff = false
    }
  })

  it('records the action, and typing, that opened a dialog before the dialog', async () => {
    const c = controller()
    await c.startRecording({ name: 'Wipe the mug', startUrl: site.url + 'dialogs', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#wipe')
    page.once('dialog', (d) => void d.accept())
    await page.click('#wipe') // the page asks from a window listener, before the click reaches the document
    await page.waitForSelector('#log:has-text("wiped")')
    page.once('dialog', (d) => void d.accept())
    await page.click('#code')
    await page.keyboard.type('abc') // the third letter opens an alert
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map(unstamp)).toEqual([
      { type: 'navigate', url: site.url + 'dialogs' },
      { type: 'click', selector: '#wipe', text: 'Wipe' },
      { type: 'dialog', dialog: 'confirm', message: 'Wipe the mug?', accept: true },
      { type: 'click', selector: '#code' },
      { type: 'fill', selector: '#code', value: 'abc' },
      { type: 'dialog', dialog: 'alert', message: 'Two letters only', accept: true }
    ])
    expect(await controller().replayTest(result.test.id)).toEqual({ ok: true })
  }, 180_000)

  it('fails at a dialog step when the page shows another kind of dialog', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const steps: Step[] = [
        { type: 'navigate', url: site.url + 'dialogs', at: 0 },
        { type: 'click', selector: '#greet', at: 0 },
        { type: 'dialog', dialog: 'confirm', message: 'Hello!', accept: true, at: 0 }
      ]
      // The alert has gone, so trying the step again can't help.
      const retries: number[] = []
      await expect(replay(handle.session, steps, { retryFailedSteps: true, onRetry: (i) => retries.push(i) })).rejects.toMatchObject({
        stepIndex: 2,
        message: 'Expected the page to show the confirm “Hello!”, but it showed the alert “Hello!”.'
      })
      expect(retries).toEqual([])
    } finally {
      await handle.close()
    }
  })

  it('accepts a beforeunload prompt without taking the answer meant for the next page’s dialog', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    const kinds: string[] = []
    handle.session.on('Page.javascriptDialogOpening', (p) => kinds.push(p.type))
    try {
      const steps: Step[] = [
        { type: 'navigate', url: site.url + 'leave', at: 0 },
        { type: 'click', selector: '#go', at: 0 },
        { type: 'dialog', dialog: 'confirm', message: 'Stay signed in?', accept: false, at: 0 },
        { type: 'check', selector: '#answer', expected: 'leaves', match: 'equals', at: 0 }
      ]
      await replay(handle.session, steps)
      expect(kinds).toEqual(['beforeunload', 'confirm'])
    } finally {
      await handle.close()
    }
  })

  it('checks a request the page makes once a dialog is answered, as part of the action that opened it', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const steps: Step[] = [
        { type: 'navigate', url: site.url + 'dialogs', at: 0 },
        { type: 'click', selector: '#del', at: 0 },
        { type: 'dialog', dialog: 'confirm', message: 'Delete the mug?', accept: true, at: 0 },
        { type: 'request', method: 'GET', url: '/api/clicked', status: 200, at: 0 }
      ]
      await replay(handle.session, steps)
    } finally {
      await handle.close()
    }
  })

  it('names a dialog it dismissed as unexpected when an expected one doesn’t show', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const steps: Step[] = [
        { type: 'navigate', url: site.url + 'dialogs', at: 0 },
        { type: 'click', selector: '#del', at: 0 },
        { type: 'click', selector: '#log', at: 0 },
        { type: 'dialog', dialog: 'confirm', message: 'Delete the mug?', accept: true, at: 0, waitMs: 1000 }
      ]
      await expect(replay(handle.session, steps)).rejects.toMatchObject({
        stepIndex: 3,
        message:
          'Expected the page to show the confirm “Delete the mug?”, but it showed no dialog. It dismissed the confirm “Delete the mug?” at step 2, where the test expected no dialog.'
      })
    } finally {
      await handle.close()
    }
  })

  it('records a dialog answered after pausing, as the action before the pause opened it', async () => {
    const c = controller()
    await c.startRecording({ name: 'Delete then judge', startUrl: site.url + 'dialogs', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#del')
    const shown = new Promise<{ accept(): Promise<void> }>((r) => page.once('dialog', r))
    const clicking = page.click('#del') // doesn't finish until the dialog is answered
    const dialog = await shown
    await expect.poll(() => (c as unknown as { active: { recorder: { dialogOpen: boolean } } }).active.recorder.dialogOpen, { timeout: 5000 }).toBe(true)
    await c.pauseRecording() // say, Finish and judge
    await dialog.accept()
    await clicking
    await page.waitForSelector('#log:has-text("deleted")')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map(unstamp)).toEqual([
      { type: 'navigate', url: site.url + 'dialogs' },
      { type: 'click', selector: '#del', text: 'Delete' },
      { type: 'dialog', dialog: 'confirm', message: 'Delete the mug?', accept: true }
    ])
  }, 60_000)

  it('records typing that opened a dialog the user answered after pausing', async () => {
    const c = controller()
    await c.startRecording({ name: 'Code too long', startUrl: site.url + 'dialogs', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#code')
    await page.click('#code')
    const shown = new Promise<{ accept(): Promise<void> }>((r) => page.once('dialog', r))
    const typing = page.keyboard.type('abc') // the third letter opens an alert; the page still holds the typing
    const dialog = await shown
    await expect.poll(() => (c as unknown as { active: { recorder: { dialogOpen: boolean } } }).active.recorder.dialogOpen, { timeout: 5000 }).toBe(true)
    await c.pauseRecording()
    await dialog.accept()
    await typing
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map(unstamp)).toEqual([
      { type: 'navigate', url: site.url + 'dialogs' },
      { type: 'click', selector: '#code' },
      { type: 'fill', selector: '#code', value: 'abc' },
      { type: 'dialog', dialog: 'alert', message: 'Two letters only', accept: true }
    ])
  }, 60_000)

  it('keeps a dialog answered before finishing while the next one it led to is open', async () => {
    const c = controller()
    await c.startRecording({ name: 'Sell the mug', startUrl: site.url + 'dialogs', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#sell')
    const recorder = (): { dialogOpen: boolean } => (c as unknown as { active: { recorder: { dialogOpen: boolean } } }).active.recorder
    const alerted = new Promise<{ dismiss(): Promise<void> }>((r) =>
      page.once('dialog', (confirm) => {
        page.once('dialog', r)
        void confirm.accept()
      })
    )
    void page.click('#sell').catch(() => undefined) // finishes once the alert is answered, after the browser closes
    const alert = await alerted
    await expect.poll(() => recorder().dialogOpen, { timeout: 5000 }).toBe(true)
    try {
      await c.pauseRecording()
      const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
      if (result.kind !== 'test') throw new Error('expected a test')
      expect(result.test.steps.map(unstamp)).toEqual([
        { type: 'navigate', url: site.url + 'dialogs' },
        { type: 'click', selector: '#sell', text: 'Sell' },
        { type: 'dialog', dialog: 'confirm', message: 'Sell the mug?', accept: true }
      ])
    } finally {
      await alert.dismiss().catch(() => undefined)
    }
  }, 60_000)

  it('records and replays dialogs in a popup, including one whose answer closes it', async () => {
    const c = controller()
    await c.startRecording({ name: 'Popup asks', startUrl: site.url + 'asker', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#open')
    const opening = page.context().waitForEvent('page')
    await page.click('#open')
    const popup = await opening
    await popup.waitForSelector('#close')
    popup.once('dialog', (d) => void d.dismiss())
    await popup.click('#close')
    await page.waitForSelector('#got:has-text("kept;")')
    popup.once('dialog', (d) => void d.accept())
    await popup.click('#close').catch(() => undefined) // the popup closes
    await page.waitForSelector('#got:has-text("kept;closed;")')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    expect(result.test.steps.map(unstamp)).toEqual([
      { type: 'navigate', url: site.url + 'asker' },
      { type: 'click', selector: '#open', text: 'Open' },
      { type: 'click', selector: '#close', text: 'Close', tab: 1 },
      { type: 'dialog', dialog: 'confirm', message: 'Close the popup?', accept: false, tab: 1 },
      { type: 'click', selector: '#close', text: 'Close', tab: 1 },
      { type: 'dialog', dialog: 'confirm', message: 'Close the popup?', accept: true, tab: 1 }
    ])
    const steps = [...result.test.steps, { type: 'check', selector: '#got', expected: 'kept;closed;', match: 'equals', at: 0 } as Step]
    await store.editTest(result.test.id, validateEdit({ ...result.test, steps }))
    expect(await controller().replayTest(result.test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
  }, 120_000)

  it('dismisses a dialog a popup shows as it opens on replay, which Retora can’t see, instead of stalling', async () => {
    const c = controller()
    await c.startRecording({ name: 'Popup asks now', startUrl: site.url + 'asker', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#open-now')
    // The user answers a moment after the popup asks; Retora hasn't heard of it, so it isn't a step.
    page.context().on('page', (p) => p.once('dialog', (d) => void setTimeout(() => void d.dismiss().catch(() => undefined), 500)))
    await page.click('#open-now') // finishes once the dialog is answered: the popup shares the page's thread
    await page.waitForSelector('#got:has-text("left;")')
    const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
    if (result.kind !== 'test') throw new Error('expected a test')
    const steps = [...result.test.steps, { type: 'check', selector: '#got', expected: 'left;', match: 'equals', at: 0 } as Step]
    expect(result.test.steps.map(unstamp)).toEqual([
      { type: 'navigate', url: site.url + 'asker' },
      { type: 'click', selector: '#open-now', text: 'Open now' }
    ])
    await store.editTest(result.test.id, validateEdit({ ...result.test, steps }))
    expect(await controller().replayTest(result.test.id)).toEqual({ ok: true, checks: { passed: 1, total: 1 } })
  }, 120_000)

  it('pauses and finishes a recording while a dialog the user hasn’t answered is open', async () => {
    const c = controller()
    await c.startRecording({ name: 'Session alert', startUrl: site.url + 'dialogs', browser: 'chrome', capture: { network: false, database: null } })
    const page = lastHandle!.page!
    await page.waitForSelector('#del')
    const shown = new Promise<{ dismiss(): Promise<void> }>((r) => page.once('dialog', r))
    await page.evaluate(() => void setTimeout(() => alert('Your session expires soon'), 0))
    const dialog = await shown
    try {
      // Reading the page would wait for the answer, so these say so instead.
      // Retora hears of the dialog on its own connection to the browser, a moment after the test does.
      await expect.poll(() => (c as unknown as { active: { recorder: { dialogOpen: boolean } } }).active.recorder.dialogOpen, { timeout: 5000 }).toBe(true)
      await expect(c.pageText()).rejects.toThrow('Answer the dialog in the browser first.')
      await c.pauseRecording() // Finish and judge pauses first
      await expect(c.resumeRecording()).rejects.toThrow('Answer the dialog in the browser first.')
      const result = await c.finishRecording({ verdict: 'pass', qaNote: '' })
      expect(result.kind).toBe('test')
    } finally {
      await dialog.dismiss().catch(() => undefined) // the browser may have closed
    }
  }, 60_000)

  it('answers a dialog recorded after a check, as the check only read the page', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const steps: Step[] = [
        { type: 'navigate', url: site.url + 'dialogs', at: 0 },
        { type: 'click', selector: '#greet', at: 0 },
        { type: 'check', selector: '#log', expected: 'greeted;', match: 'equals', at: 0 },
        { type: 'dialog', dialog: 'alert', message: 'Hello!', accept: true, at: 0 }
      ]
      await replay(handle.session, steps)
    } finally {
      await handle.close()
    }
  })

  it('dismisses a dialog the test doesn’t expect instead of hanging', async () => {
    const handle = await launchExternal('chrome', { headless: true })
    try {
      const steps: Step[] = [
        { type: 'navigate', url: site.url + 'dialogs', at: 0 },
        { type: 'click', selector: '#del', at: 0 },
        { type: 'check', selector: '#log', expected: 'kept;', match: 'equals', at: 0 }
      ]
      await replay(handle.session, steps)
    } finally {
      await handle.close()
    }
  })
})
