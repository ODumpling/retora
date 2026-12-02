/**
 * Values Retora makes up for each run, such as `{{random.email}}`, so a signup test doesn't clash with the account
 * its last replay made. Typed text and checks use them like suite variables: each is made once, as the run starts,
 * so a later check can refer to the value typed earlier. `{{random.email.buyer}}` and `{{random.email.seller}}`
 * are two different emails; `{{random.email}}` is the same one wherever the run uses it.
 */

/** What a generated value is: an email address, a number or the time. */
export type GeneratedKind = 'email' | 'number' | 'now'

/** The generated values, as written in a template, for hints and messages. */
export const GENERATED_NAMES = ['random.email', 'random.number', 'now'] as const

/** `random.` followed by a kind and, optionally, a label telling two values of that kind apart. */
const RANDOM = /^random\.(email|number)(?:\.[\w-]+)?$/

/** The kind of value `name` generates, or undefined if it isn't a generated value. */
export function generatedKind(name: string): GeneratedKind | undefined {
  if (name === 'now') return 'now'
  return RANDOM.exec(name)?.[1] as GeneratedKind | undefined
}

/** A name in the `random.` namespace that isn't a value Retora knows how to generate, such as `random.mail`. */
export const isUnknownRandom = (name: string): boolean => name.startsWith('random.') && !generatedKind(name)

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

/** `n` random integers below `below`, from the platform's secure random source. */
function randomBelow(below: number, n: number): number[] {
  const out: number[] = []
  // Rejection sampling, so every value is equally likely.
  const limit = Math.floor(0x1_0000_0000 / below) * below
  while (out.length < n) {
    for (const v of crypto.getRandomValues(new Uint32Array(n - out.length))) if (v < limit) out.push(v % below)
  }
  return out
}

/**
 * A new value of `kind`: an address like `retora-k3x9q2ab7m@example.com` (example.com takes no mail), a number of
 * 8 digits, or the time in UTC as ISO 8601 to the second, such as `2026-12-02T09:30:00Z`. Exported scripts make
 * them the same way.
 */
export function generateValue(kind: GeneratedKind, now: Date = new Date()): string {
  if (kind === 'now') return now.toISOString().replace(/\.\d+Z$/, 'Z')
  if (kind === 'number') {
    const [first, ...rest] = [...randomBelow(9, 1), ...randomBelow(10, 7)]
    return String(first + 1) + rest.join('')
  }
  return `retora-${randomBelow(ALPHABET.length, 10)
    .map((i) => ALPHABET[i])
    .join('')}@example.com`
}

/** A generated value used in a run, as reports and results list it. */
export interface GeneratedValue {
  name: string
  value: string
}

/**
 * The generated values a run's steps use, in the order they first appear, each made once. `used` lists, for each
 * step, the names it uses; `capturedAt` the name a step captures, if any; `defined` the suite's variables. A suite
 * variable or an earlier capture named `now` is that value, not the time, so it isn't generated.
 */
export function generateValues(
  used: string[][],
  capturedAt: (string | undefined)[],
  defined: Iterable<string>,
  now: Date = new Date()
): GeneratedValue[] {
  const taken = new Set(defined)
  const out: GeneratedValue[] = []
  used.forEach((names, i) => {
    for (const name of names) {
      const kind = generatedKind(name)
      if (kind && !taken.has(name)) {
        out.push({ name, value: generateValue(kind, now) })
        taken.add(name)
      }
    }
    const captured = capturedAt[i]
    if (captured) taken.add(captured)
  })
  return out
}

/** Generated values as a list for a line of text: `{{random.email}} = “retora-…@example.com”, {{now}} = “…”`. */
export const generatedSummary = (values: GeneratedValue[]): string => values.map((g) => `{{${g.name}}} = “${g.value}”`).join(', ')
