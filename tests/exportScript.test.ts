import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { exportScript, scriptFileName, type ExportContext, type ScriptLanguage } from '../src/main/exportScript'
import { DEVICES } from '../src/shared/screens'
import type { RunnableTest as TestCase, Step } from '../src/shared/types'
import { startFixture } from './fixture'

const LANGS: ScriptLanguage[] = ['node', 'python', 'dotnet']

const lit = (s: string): string => JSON.stringify(s)

type Unstamped<S = Step> = S extends unknown ? Omit<S, 'at'> : never

const testCase = (steps: Unstamped[], over: Partial<TestCase> = {}): TestCase => ({
  id: 't1',
  name: 'Buy mug',
  startUrl: steps[0].type === 'navigate' ? steps[0].url : '',
  browser: 'chrome',
  steps: steps.map((s) => ({ ...s }) as Step),
  capture: { network: false, database: null },
  createdAt: 0,
  ...over
})

describe('script file names', () => {
  it('names the file after the test', () => {
    expect(scriptFileName('Place order!', 'node')).toBe('place-order.mjs')
    expect(scriptFileName('Crème brûlée', 'python')).toBe('creme-brulee.py')
    expect(scriptFileName('***', 'node')).toBe('retora-test.mjs')
  })

  it('keeps a C# file name from starting with a digit', () => {
    expect(scriptFileName('2 eggs', 'dotnet')).toBe('test-2-eggs.cs')
  })
})

describe('exported scripts', () => {
  const login = testCase([
    { type: 'navigate', url: 'https://shop.example/login' },
    { type: 'fill', selector: 'input[name=email]', value: 'ada@example.com' },
    { type: 'fill', selector: 'input[name=password]', value: 'hunter2', secret: true },
    { type: 'fill', selector: '#confirm', value: 'hunter2', secret: true },
    { type: 'click', selector: 'button[type=submit]', text: 'Sign in' },
    { type: 'navigate', url: 'https://pay.example/card?x=1' },
    { type: 'navigate', url: 'https://shop.example/account#top' },
    { type: 'capture', selector: '#price', name: 'price', value: '£1' },
    { type: 'check', selector: '#total', expected: 'Total: {{price}} "now"', match: 'contains' }
  ])

  it.each(LANGS)('checks a URL on the recorded site through --base-url in the %s script', (lang) => {
    const test = testCase([
      { type: 'navigate', url: 'https://shop.example/login' },
      { type: 'check', selector: '@url', expected: 'https://shop.example/orders/{{id}}', match: 'equals' },
      { type: 'check', selector: '@url', expected: 'https://pay.example/card', match: 'contains' }
    ])
    const script = exportScript(test, lang)
    expect(script).toContain(`${lang === 'dotnet' ? 'Site' : 'site'}("") + "/orders/" + `)
    expect(script).toContain('"https://pay.example/card"')
    expect(script).toContain('Expected the URL')
  })

  it.each(LANGS)('keeps typed passwords out of the %s script', (lang) => {
    const script = exportScript(login, lang)
    expect(script).not.toContain('hunter2')
    expect(script).toContain('RETORA_PASSWORD')
    // Typed twice, set once.
    expect(script).not.toContain('RETORA_CONFIRM')
    expect(script).toContain('ada@example.com')
  })

  it.each(LANGS)('opens pages of the recorded site through --base-url in the %s script', (lang) => {
    const script = exportScript(login, lang)
    expect(script).toMatch(/[sS]ite\("\/login"\)/)
    expect(script).toMatch(/[sS]ite\("\/account#top"\)/)
    expect(script).toContain('"https://pay.example/card?x=1"')
    expect(script).toContain('"https://shop.example"')
  })

  it.each(LANGS)('checks requests in the %s script, moving addresses on the recorded site with --base-url', (lang) => {
    const script = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        { type: 'request', method: 'POST', url: 'https://shop.example/api/*', status: 201 },
        { type: 'request', method: 'GET', url: '/api/cart', status: 200 }
      ]),
      lang
    )
    expect(script).toMatch(/[cC]heck_?[rR]equest\("POST", [sS]ite\("\/api\/\*"\), 201\)/)
    expect(script).toMatch(/[cC]heck_?[rR]equest\("GET", "\/api\/cart", 200\)/)
    expect(script).toContain('2 checks.')
    // methods compare without case, as a page may send a custom method such as purge in lowercase
    expect(script).toMatch(/toUpperCase\(\) === method|\.method\.upper\(\) == method|OrdinalIgnoreCase/)
    // a network check waits as long as its step says, like other checks
    expect(script).not.toMatch(/\+ CHECK_TIMEOUT|>= CheckTimeout\)/)
    // the .NET script declares the type its request log uses
    if (lang === 'dotnet') expect(script).toContain('sealed class SeenRequest(IRequest request, long at)')
  })

  it.each(LANGS)('fills captured values into checks in the %s script', (lang) => {
    expect(exportScript(login, lang)).toMatch(/"Total: " \+ [vV]alue\("price"\) \+ " \\"now\\""/)
  })

  it('gives a step its own wait time in each script', () => {
    const slow = testCase([
      { type: 'navigate', url: 'https://shop.example/' },
      { type: 'click', selector: '#go', waitMs: 30_000 },
      { type: 'check', selector: '#total', expected: 'Total', match: 'contains', waitMs: 2_500 },
      { type: 'click', selector: '#next' }
    ])
    const node = exportScript(slow, 'node')
    expect(node).toContain('step(2, "Click (#go)", 30000)')
    expect(node).toContain('step(3, "Check #total shows “Total”", 2500)')
    expect(node).toContain('step(4, "Click (#next)")\n')
    expect(node).toContain('const ACTION_TIMEOUT = 10_000')
    const python = exportScript(slow, 'python')
    expect(python).toContain('step(2, "Click (#go)", 30)')
    expect(python).toContain('step(3, "Check #total shows “Total”", 2.5)')
    expect(python).toContain('ACTION_TIMEOUT = 10.0')
    const dotnet = exportScript(slow, 'dotnet')
    expect(dotnet).toContain('Step(2, "Click (#go)", 30000);')
    expect(dotnet).toContain('Step(4, "Click (#next)");')
  })

  it.each(LANGS)('checks an element’s state in the %s script', (lang) => {
    const script = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        { type: 'capture', selector: '#id', name: 'id', value: '7' },
        { type: 'check', selector: '#next', match: 'attribute', attribute: 'href', expected: '/item/{{id}}' }
      ]),
      lang
    )
    expect(script).toMatch(/[cC]heck_?[sS]tate\("#next", "attribute", "href", "\/item\/" \+ [vV]alue\("id"\)\)/)
    expect(script).toContain('document.querySelectorAll(selector)')
    // the page code keeps its regex escapes, as the script's string literal holds them as written
    expect(script).toContain(String.raw`const norm = (v) => v.replace(/\s+/g, ' ').trim();`)
  })

  it.each(LANGS)('leaves database checks out of the %s script and says so', (lang) => {
    const script = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        { type: 'capture', selector: '#order', name: 'orderId', value: '7' },
        { type: 'query', query: 'select status from orders\nwhere id = {{orderId}}', expected: 'paid', match: 'equals' },
        { type: 'check', selector: '#total', expected: '£1', match: 'contains' },
        { type: 'query', query: 'select 1', expected: '1', match: 'equals' }
      ]),
      lang
    )
    const c = lang === 'python' ? '#' : '//'
    expect(script).toContain(`${c} Database checks aren’t exported: the script doesn’t connect to the database, so it skips steps 3 and 5.`)
    expect(script).toContain('5 steps, 1 check.')
    expect(script).toContain(`${c} Step 3 is a database check, which isn’t exported: Check the query “select status from orders where id = {{orderId}}” returns “paid”`)
    expect(script).not.toMatch(/step\(3,/i)
    expect(script).toMatch(lang === 'python' ? /^CHECKS = 1$/m : lang === 'node' ? /of 1 checks met/ : /const int Checks = 1;/)
  })

  it.each(LANGS)('answers dialogs as recorded in the %s script', (lang) => {
    const script = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        { type: 'click', selector: '#rename' },
        { type: 'dialog', dialog: 'prompt', message: 'New\nname?', accept: true, text: 'Cup "2"' },
        { type: 'dialog', dialog: 'confirm', message: 'Sure?', accept: false }
      ]),
      lang
    )
    // The handler knows each answer before the step that opens the dialog runs.
    expect(script).toContain('"New name?"')
    expect(script).toContain('"Cup \\"2\\""')
    expect(script).toMatch(/[dD]ialog\(3\)/)
    expect(script).toMatch(/[dD]ialog\(4\)/)
    // A dialog step may come after checks and captures, which a dialog can't belong to.
    const late = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        { type: 'click', selector: '#save' },
        { type: 'capture', selector: '#id', name: 'id', value: '7' },
        { type: 'check', selector: '#msg', expected: 'Saved', match: 'contains' },
        { type: 'dialog', dialog: 'alert', message: 'Saved!', accept: true }
      ]),
      lang
    )
    expect(late).toMatch(lang === 'python' ? /^READS_ONLY = set\(\[3, 4\]\)/m : lang === 'node' ? /^const READS_ONLY = new Set\(\[3, 4\]\)$/m : /new HashSet<int> \{ 3, 4 \};/)
    expect(script).toMatch(lang === 'python' ? /^READS_ONLY = set\(\[\]\)/m : lang === 'node' ? /^const READS_ONLY = new Set\(\[\]\)$/m : /new HashSet<int> \{\};/)
    expect(script).toMatch(lang === 'python' ? /4: \{"kind": "confirm", "message": "Sure\?", "accept": False, "text": None\}/ : /4\]? ?[:=] .*"confirm", .*"Sure\?", .*false, .*null/)
  })

  it.each(LANGS)('drags one element onto another in the %s script', (lang) => {
    const script = exportScript(testCase([{ type: 'navigate', url: 'https://farm.example/' }, { type: 'drag', selector: '#egg', target: '#basket' }]), lang)
    expect(script).toMatch(/[dD]rag\("#egg", "#basket"\)/)
  })

  it('drags from and to where the recording did, in each script', () => {
    const steps = (sourceAt?: { x: number; y: number }) =>
      testCase([
        { type: 'navigate', url: 'https://farm.example/' },
        { type: 'drag', selector: '#card', target: '#board', ...(sourceAt ? { sourceAt } : {}), targetAt: { x: 0.8, y: 0.5 } }
      ])
    expect(exportScript(steps({ x: 0.08, y: 0.133 }), 'node')).toContain('await drag("#card", "#board", [0.08, 0.133], [0.8, 0.5])')
    expect(exportScript(steps(), 'node')).toContain('await drag("#card", "#board", undefined, [0.8, 0.5])')
    expect(exportScript(steps({ x: 0.08, y: 0.133 }), 'python')).toContain('drag("#card", "#board", (0.08, 0.133), (0.8, 0.5))')
    expect(exportScript(steps(), 'python')).toContain('drag("#card", "#board", None, (0.8, 0.5))')
    // the far edge is outside the element, so a point stops short of it
    expect(exportScript(steps({ x: 0, y: 1 }), 'dotnet')).toContain('await Drag("#card", "#board", new[] { 0f, 0.999f }, new[] { 0.8f, 0.5f });')
    expect(exportScript(steps(), 'dotnet')).toContain('await Drag("#card", "#board", null, new[] { 0.8f, 0.5f });')
  })

  it('lists the suite’s environments in the header', () => {
    const script = exportScript(login, 'python', {
      suite: { name: 'Farm House', environments: [{ id: 'e1', name: 'Staging', baseUrl: 'https://staging.farm.example' }] }
    })
    expect(script).toContain('# Environments of the Farm House suite:\n#   Staging  --base-url https://staging.farm.example')
  })

  const signUp = testCase([
    { type: 'navigate', url: 'https://shop.example/signup' },
    { type: 'fill', selector: '#email', value: 'Mail: {{email}}' },
    { type: 'fill', selector: '#pw', value: '{{not-filled}}', secret: true },
    { type: 'check', selector: '#who', expected: '{{email}} {{ghost}}', match: 'contains' }
  ])
  const farm: ExportContext['suite'] = {
    name: 'Farm House',
    environments: [
      { id: 'e1', name: 'Staging', baseUrl: 'https://staging.farm.example' },
      { id: 'e2', name: 'Local', baseUrl: 'http://localhost:3000' }
    ],
    variables: [
      { id: 'v1', name: 'email', value: 'qa@farm.example', byEnv: { e1: "o'neil @staging" } },
      { id: 'v2', name: 'unused', value: 'x', byEnv: {} }
    ]
  }

  it.each(LANGS)('fills variables into typed text in the %s script, with their values on the recorded site', (lang) => {
    const script = exportScript(signUp, lang, { suite: farm })
    expect(script).toMatch(/[fF]ill\("#email", "Mail: " \+ [vV]alue\("email"\)\)/)
    expect(script).toMatch(/"RETORA_VAR_EMAIL",? (value: )?"qa@farm.example"/)
    expect(script).toContain('--var NAME=VALUE')
    // only variables the steps use; a password is typed as it is
    expect(script).not.toContain('RETORA_VAR_UNUSED')
    expect(script).not.toContain('RETORA_VAR_NOT_FILLED')
  })

  it.each(LANGS)('reads variables from --var, then the environment, in the %s script', (lang) => {
    const script = exportScript(signUp, lang, { suite: farm })
    if (lang === 'python') {
      expect(script).toContain('parser.add_argument("--var", action="append"')
      expect(script).toContain('val = os.environ.get(env, default)')
      expect(script).toContain('values.update(read_variables())')
    } else if (lang === 'dotnet') {
      expect(script).toContain('case "--var" when i + 1 < args.Length:')
      expect(script).toContain('var set = Environment.GetEnvironmentVariable(envName) ?? recorded;')
      expect(script).toContain('    values[varName] = flagValue;')
      expect(script).toContain('if (!variables.ContainsKey(varName)) Console.Error.WriteLine(')
    } else {
      expect(script).toContain("else if (a === '--var' && i + 1 < argv.length) {")
      expect(script).toContain('const set = process.env[env] ?? value')
    }
  })

  it('lists the variables and each environment’s values in the header', () => {
    const script = exportScript(signUp, 'node', { suite: farm })
    expect(script).toContain("//   Staging  --base-url https://staging.farm.example --var 'email=o'\\''neil @staging'\n//   Local    --base-url http://localhost:3000\n")
    expect(script).toContain('//   RETORA_VAR_EMAIL  {{email}}, “qa@farm.example” on the recorded site')
    expect(script).toContain('//   RETORA_VAR_GHOST  {{ghost}}, not a suite variable: no value')
  })

  it('says the environments’ --var values are quoted for a POSIX shell', () => {
    expect(exportScript(signUp, 'python', { suite: farm })).toContain('# Values are quoted for a POSIX shell. In PowerShell or cmd, set the RETORA_VAR_ environment variable instead.')
    const plain = { ...farm, variables: [{ ...farm.variables![0], byEnv: { e1: 'qa@staging' } }] }
    expect(exportScript(signUp, 'python', { suite: plain })).not.toContain('quoted for a POSIX shell')
  })

  it.each(LANGS)('types an escaped \\{{name}} as it is in the %s script', (lang) => {
    const script = exportScript(testCase([{ type: 'navigate', url: 'https://shop.example/' }, { type: 'fill', selector: '#tpl', value: 'Hi \\{{name}}!' }]), lang)
    expect(script).toMatch(/[fF]ill\("#tpl", "Hi \{\{name\}\}!"\)/)
    expect(script).not.toContain('RETORA_VAR_NAME')
  })

  it('lists a name used before the capture that later gives it a value', () => {
    const script = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        { type: 'fill', selector: '#q', value: '{{order}}' },
        { type: 'capture', selector: '#order', name: 'order', value: '7' },
        { type: 'check', selector: '#done', expected: '{{order}} {{total}}', match: 'contains' },
        { type: 'capture', selector: '#total', name: 'total', value: '£1' }
      ]),
      'node'
    )
    expect(script).toContain('//   RETORA_VAR_ORDER  {{order}}, not a suite variable: no value')
    expect(script).toContain('//   RETORA_VAR_TOTAL  {{total}}, not a suite variable: no value')
  })

  it.each(LANGS)('makes up generated values as the %s script starts, and lists them in the header', (lang) => {
    const script = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        { type: 'fill', selector: '#email', value: '{{random.email}} {{random.number.b}}' },
        { type: 'check', selector: '#who', expected: '{{random.email}} at {{now}}', match: 'contains' }
      ]),
      lang
    )
    const c = lang === 'python' ? '#' : '//'
    expect(script).toContain(`${c} Values made up for each run, as Retora makes them; the script prints them as it starts:`)
    expect(script).toContain(`${c}   {{random.email}}     a new email address at example.com`)
    expect(script).toContain(`${c}   {{random.number.b}}  a new number of 8 digits`)
    expect(script).toContain(`${c}   {{now}}              the time the run starts, in UTC (ISO 8601)`)
    const table = {
      node: ["'random.email': 'email'", "'random.number.b': 'number'", "'now': 'now'"].map((s) => s.replace(/'/g, '"')),
      python: ['"random.email": "email",', '"random.number.b": "number",', '"now": "now",'],
      dotnet: ['["random.email"] = "email",', '["random.number.b"] = "number",', '["now"] = "now",']
    }[lang]
    for (const row of table) expect(script).toContain(row)
    // generated, not read from RETORA_VAR_*
    expect(script).not.toContain('RETORA_VAR_RANDOM')
    expect(script).not.toContain('RETORA_VAR_NOW')
    expect(script).toMatch(/[vV]alue\("random\.email"\)/)
  })

  it('reads {{now}} from a suite variable of that name instead of making it up', () => {
    const script = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        { type: 'fill', selector: '#when', value: '{{now}}' }
      ]),
      'node',
      { suite: { name: 'Shop', environments: [], variables: [{ id: 'v', name: 'now', value: 'yesterday', byEnv: {} }] } }
    )
    expect(script).toContain('//   RETORA_VAR_NOW  {{now}}, “yesterday” on the recorded site')
    expect(script).not.toContain('Values made up for each run')
  })

  it('keeps a password’s environment variable apart from the suite variables’', () => {
    const script = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        { type: 'fill', selector: '#var-email', value: 'hunter2', secret: true },
        { type: 'fill', selector: '#email', value: '{{email}}' }
      ]),
      'node',
      { suite: farm }
    )
    expect(script).toContain('"RETORA_SECRET_VAR_EMAIL": "typed into #var-email at step 2"')
    expect(script).toContain('"email": { env: "RETORA_VAR_EMAIL", value: "qa@farm.example" }')
  })

  it('names the environment variable for a value with a line break, which a header line can’t show', () => {
    const suite = { ...farm, variables: [{ ...farm.variables![0], byEnv: { e1: 'a\u0085b' } }] }
    expect(exportScript(signUp, 'node', { suite })).toContain('//   Staging  --base-url https://staging.farm.example (and set RETORA_VAR_EMAIL)\n')
  })

  it.each(LANGS)('types a backslash and a value as Retora does in the %s script', (lang) => {
    const script = exportScript(testCase([{ type: 'navigate', url: 'https://shop.example/' }, { type: 'fill', selector: '#path', value: 'C:\\\\{{user}}' }]), lang)
    expect(script).toMatch(/[fF]ill\("#path", "C:\\\\" \+ [vV]alue\("user"\)\)/)
  })

  it.each(LANGS)('escapes U+0085, which ends a line in C#, in the %s script', (lang) => {
    const suite = { ...farm, variables: [{ ...farm.variables![0], value: 'a\u0085b' }] }
    const script = exportScript(signUp, lang, { suite })
    expect(script).toContain('"a\\u0085b"')
    expect(script.split('\n').some((l) => l.includes('RETORA_VAR_EMAIL') && l.includes('\u0085'))).toBe(false)
  })

  it.each(LANGS)('leaves out --var in the %s script when no step uses a variable', (lang) => {
    expect(exportScript(login, lang, { suite: farm })).not.toContain('--var NAME=VALUE')
  })

  it.each(LANGS)('says the %s script starts signed out when the test starts from a saved state', (lang) => {
    const script = exportScript({ ...testCase([{ type: 'navigate', url: 'https://shop.example/' }]), startState: 'Signed in as admin' }, lang)
    const c = lang === 'python' ? '#' : '//'
    expect(script).toContain(`${c} In Retora the test starts from the saved state “Signed in as admin”. Saved states hold sign-in cookies,`)
    expect(script).toContain(`${c} so they aren’t exported: the script starts in an empty browser, signed out.`)
    expect(exportScript(testCase([{ type: 'navigate', url: 'https://shop.example/' }]), lang)).not.toContain('saved state')
  })

  it.each(LANGS)('says the %s script gets the site’s own responses when the test mocks some', (lang) => {
    const mock = { method: 'GET', url: 'https://shop.example/api/stock', status: 503, headers: [], body: '' }
    const c = lang === 'python' ? '#' : '//'
    const one = exportScript({ ...testCase([{ type: 'navigate', url: 'https://shop.example/' }]), mocks: [mock] }, lang)
    expect(one).toContain(`${c} In Retora the test replays with mocked responses; its mocked response isn’t exported: the script gets the site’s own.`)
    const two = exportScript({ ...testCase([{ type: 'navigate', url: 'https://shop.example/' }]), mocks: [mock, { ...mock, method: 'POST' }] }, lang)
    expect(two).toContain('its 2 mocked responses aren’t exported')
    expect(two).not.toContain('503')
    expect(exportScript(testCase([{ type: 'navigate', url: 'https://shop.example/' }]), lang)).not.toContain('mocked')
  })

  it('refuses a test that uses more than one tab', () => {
    const popup = { ...login, steps: [...login.steps, { type: 'click' as const, selector: '#done', at: 0, tab: 1 }] }
    expect(() => exportScript(popup, 'node')).toThrow('more than one tab')
  })

  it('keeps user text from ending a comment', () => {
    const script = exportScript({ ...login, name: 'Line one\nprocess.exit(3)' }, 'node')
    expect(script).toContain('// Line one process.exit(3)')
    // C# ends a // comment at U+0085 too, say in a skipped database check's query
    const dotnet = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        { type: 'query', query: 'select 1\u0085Environment.Exit(3);', expected: '1', match: 'equals' }
      ]),
      'dotnet'
    )
    expect(dotnet).not.toContain('\u0085')
    expect(dotnet).toContain('// Step 2 is a database check, which isn’t exported: Check the query “select 1 Environment.Exit(3);”')
  })

  const sha = (c: string): string => createHash('sha256').update(c).digest('hex')
  const sendDocs = testCase([
    { type: 'navigate', url: 'https://shop.example/upload' },
    {
      type: 'upload',
      selector: '#docs',
      files: [
        { name: 'invoice.txt', type: 'text/plain', size: 10, sha256: sha('Invoice 42') },
        { name: 'photo "1".png', type: 'image/png', size: 4, sha256: sha('\x89PNG') }
      ]
    }
  ])
  const files = new Map([
    [sha('Invoice 42'), Buffer.from('Invoice 42')],
    [sha('\x89PNG'), Buffer.from('\x89PNG', 'latin1')]
  ])

  it.each(LANGS)('carries uploaded files in the %s script', (lang) => {
    const script = exportScript(sendDocs, lang, { files })
    expect(script).toContain(lit(Buffer.from('Invoice 42').toString('base64')))
    expect(script).toContain('"photo \\"1\\".png"')
    expect(script).toMatch(/[uU]pload\("#docs", \[0, 1\]\)/)
    expect(script).toContain('2 files it uploads are kept at the end of this script')
    expect(script).toMatch(/filechooser|FileChooser/)
  })

  it('leaves upload helpers out of scripts that upload nothing', () => {
    for (const lang of LANGS) expect(exportScript(login, lang)).not.toMatch(/upload|filechooser|FileChooser/i)
  })

  it('refuses to export a step uploading more than Playwright takes at once', () => {
    const big = Buffer.alloc(30 * 1024 * 1024)
    const files = [
      { name: 'a.bin', type: '', size: big.length, sha256: 'a'.repeat(64) },
      { name: 'b.bin', type: '', size: big.length, sha256: 'b'.repeat(64) }
    ]
    const test = testCase([{ type: 'navigate', url: 'https://shop.example/upload' }, { type: 'upload', selector: '#docs', files }])
    const contents = new Map([
      ['a'.repeat(64), big],
      ['b'.repeat(64), big]
    ])
    expect(() => exportScript(test, 'node', { files: contents })).toThrow('Step 2 uploads 60 MB in all, more than the 50 MB an exported script can upload in one step.')
  })

  it('refuses to export a file the test keeps no copy of', () => {
    expect(() => exportScript(sendDocs, 'node', { files: new Map() })).toThrow('Step 2: no copy of “invoice.txt” is kept with the test.')
  })

  it.each(LANGS)('scrolls a panel in the %s script', (lang) => {
    const script = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        { type: 'scroll', selector: '#feed', x: 0, y: 1200 }
      ]),
      lang
    )
    expect(script).toMatch(/[sS]croll\("#feed", 0, 1200\)/)
    expect(script).toContain("el.scrollTo({ left: x, top: y, behavior: 'instant' });")
  })

  it.each(LANGS)('runs the %s script at the test’s device', (lang) => {
    const script = exportScript({ ...login, screen: DEVICES.find((d) => d.device === 'Pixel 7') }, lang)
    expect(script).toContain('Runs as Pixel 7: 412 × 839, scale 2.625, touch, its user agent.')
    expect(script).toMatch(/412.*839/)
    expect(script).toContain('Android 14; Pixel 7')
    expect(script).toMatch(lang === 'python' ? /is_mobile=True, has_touch=True/ : lang === 'node' ? /isMobile: true, hasTouch: true/ : /IsMobile = true, HasTouch = true/)
    expect(script).not.toMatch(/no_viewport|NoViewport|options\.headed \? null/)
    // popups, and popups they open, open full screen, as in Retora
    expect(script).toMatch(lang === 'python' ? /page\.context\.add_init_script\(script="/ : lang === 'node' ? /await page\.context\(\)\.addInitScript\("/ : /await page\.Context\.AddInitScriptAsync\("/)
  })

  it.each(LANGS)('leaves the %s script’s popups their own size at a desktop screen', (lang) => {
    expect(exportScript({ ...login, screen: { width: 1440, height: 900 } }, lang)).not.toMatch(/add_?[iI]nit_?[sS]cript/)
  })

  it.each(LANGS)('skips screenshot checks in the %s script', (lang) => {
    const script = exportScript(
      testCase([
        { type: 'navigate', url: 'https://shop.example/' },
        // in an iframe too, which other steps can't be exported in
        { type: 'screenshot', selector: '#logo', frame: ['#brand'], baseline: 'b1', viewport: { width: 1280, height: 800, scale: 1 }, threshold: 0.01 }
      ]),
      lang
    )
    expect(script).toContain('Screenshot checks aren’t exported: their baseline pictures are kept in Retora, so the script skips step 2.')
    expect(script).toContain('Step 2 is a screenshot check, which isn’t exported: Check #logo looks like its baseline screenshot (up to 1% different) in iframe #brand')
    expect(script).not.toContain('Database checks aren’t exported')
  })

  it('declares Playwright for uv and dotnet run', () => {
    expect(exportScript(login, 'python')).toMatch(/^#!.*\n# \/\/\/ script\n# requires-python = ">=3.9"\n# dependencies = \["playwright>=/)
    expect(exportScript(login, 'dotnet')).toMatch(/^#:package Microsoft\.Playwright@\d/)
  })
})

/** Runs without blocking, so the fixture site in this process can answer the script. */
function run(file: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [file, ...args], { cwd: join(file, '..'), env: { ...process.env, ...env }, timeout: 60_000 }, (error, out, err) =>
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, out, err })
    )
  })
}

// Runs the exported Node.js script in headless Chrome, the way a developer would.
describe('exported Node.js script', () => {
  let site: Awaited<ReturnType<typeof startFixture>>
  let dir: string

  beforeAll(async () => {
    site = await startFixture()
    // Inside node_modules, so the script finds the project's playwright-core instead of installing one.
    await mkdir(join('node_modules', '.cache'), { recursive: true })
    dir = await mkdtemp(join(process.cwd(), 'node_modules', '.cache', 'retora-export-'))
  })
  afterAll(async () => {
    await site.close()
    await rm(dir, { recursive: true, force: true })
  })

  const buyMug = (): TestCase =>
    testCase([
      { type: 'navigate', url: site.url + 'shop' },
      { type: 'capture', selector: '#price', name: 'price', value: '£100.00' },
      { type: 'click', selector: '#buy', text: 'Buy now' },
      { type: 'check', selector: '#total', expected: 'Total: {{price}}', match: 'contains' },
      { type: 'check', selector: 'body', expected: 'Sold out', match: 'excludes' }
    ])

  async function save(test: TestCase, ctx: ExportContext = {}): Promise<string> {
    const file = join(dir, scriptFileName(test.name, 'node'))
    await writeFile(file, exportScript(test, 'node', ctx))
    return file
  }

  it('types variables from --var, the environment or the recorded site, and fails on one without a value', async () => {
    const file = await save(
      testCase(
        [
          { type: 'navigate', url: site.url },
          { type: 'fill', selector: 'input[name=customer]', value: 'Customer {{customer}}' },
          { type: 'check', selector: 'input[name=customer]', expected: '{{customer}}', match: 'contains' },
          { type: 'click', selector: 'button[type=submit]', text: 'Place order' }
        ],
        { name: 'Order as' }
      ),
      { suite: { name: 'Shop', environments: [], variables: [{ id: 'v', name: 'customer', value: 'Ada', byEnv: {} }] } }
    )
    expect(await run(file, [])).toMatchObject({ code: 0, err: '' })
    expect(site.orders.at(-1)).toContain('customer=Customer+Ada')
    expect(await run(file, [], { RETORA_VAR_CUSTOMER: 'Bea' })).toMatchObject({ code: 0, err: '' })
    expect(site.orders.at(-1)).toContain('customer=Customer+Bea')
    expect(await run(file, ['--var', 'customer=Cy=1'], { RETORA_VAR_CUSTOMER: 'Bea' })).toMatchObject({ code: 0, err: '' })
    expect(site.orders.at(-1)).toContain('customer=Customer+Cy%3D1')
    expect(await run(file, ['--var', 'customer'])).toMatchObject({ code: 2, err: expect.stringContaining('--var takes NAME=VALUE') })
    expect(await run(file, ['--var', ''])).toMatchObject({ code: 2, err: expect.stringContaining('--var takes NAME=VALUE') })
    // a mistyped name says so, and the run goes on
    expect(await run(file, ['--var', 'custmer=Di'])).toMatchObject({
      code: 0,
      err: '--var custmer has no effect: no step uses {{custmer}} before a capture gives it a value.\n'
    })

    const unknown = await save(testCase([{ type: 'navigate', url: site.url }, { type: 'fill', selector: 'input[name=customer]', value: '{{who}}' }], { name: 'Unknown' }))
    const r = await run(unknown, [])
    expect(r.code).toBe(1)
    expect(r.err).toContain('Failed at step 2: {{who}} has no value: it isn’t a suite variable or captured before this step. Set it with --var who=…')
    expect(await run(unknown, ['--var', 'who=Di'])).toMatchObject({ code: 0, err: '' })
  })

  it('types values it makes up for each run, which a later check uses, and prints them', async () => {
    const typed = 'Ada {{random.email}} #{{random.number}} at {{now}}'
    const file = await save(
      testCase(
        [
          { type: 'navigate', url: site.url },
          { type: 'fill', selector: 'input[name=customer]', value: typed },
          { type: 'check', selector: 'input[name=customer]', expected: typed, match: 'equals' },
          { type: 'click', selector: 'button[type=submit]', text: 'Place order' }
        ],
        { name: 'Sign up' }
      )
    )
    const made = async (): Promise<Record<string, string>> => {
      const r = await run(file, [])
      expect(r).toMatchObject({ code: 0, err: '' })
      const values = Object.fromEntries([...r.out.matchAll(/^Generated \{\{(\S+)\}\} = (.*)$/gm)].map((m) => [m[1], m[2]]))
      expect(Object.keys(values)).toEqual(['random.email', 'random.number', 'now'])
      expect(values['random.email']).toMatch(/^retora-[a-z0-9]{10}@example\.com$/)
      expect(values['random.number']).toMatch(/^[1-9]\d{7}$/)
      expect(values.now).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
      // printed before the steps, so a failing run's values show too
      expect(r.out.indexOf('Generated {{now}}')).toBeLessThan(r.out.indexOf('  1. '))
      expect(new URLSearchParams(site.orders.at(-1)).get('customer')).toBe(`Ada ${values['random.email']} #${values['random.number']} at ${values.now}`)
      return values
    }
    const first = await made()
    const second = await made()
    expect(second['random.email']).not.toBe(first['random.email'])
    // --var can't set one
    expect(await run(file, ['--var', 'random.email=a@b'])).toMatchObject({ code: 0, err: '--var random.email has no effect: {{random.email}} is made up for each run.\n' })
    expect(site.orders.at(-1)).not.toContain('a%40b')
  })

  it('passes when the page meets its checks, following the captured value', async () => {
    site.price = '£42.50'
    const file = await save(buyMug())
    const r = await run(file, [])
    site.price = '£100.00'
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('  2. Remember “£100.00” from #price as {{price}}')
    expect(r.out).toContain('Passed: Buy mug (2 of 2 checks met)')
  })

  it('fails at the unmet check with a screenshot', async () => {
    site.checkoutTotal = '£1.00'
    const file = await save(buyMug())
    const r = await run(file, [])
    site.checkoutTotal = undefined
    expect(r.code).toBe(1)
    expect(r.err).toContain('Failed at step 4: Expected #total to show “Total: £100.00”, but it showed “Total: £1.00”.')
    expect(existsSync(join(dir, 'buy-mug-failure.png'))).toBe(true)
  })

  it('reads passwords from the environment and runs against --base-url', async () => {
    const recorded = 'http://localhost:9/' // nothing there: only --base-url reaches the site
    const file = await save(
      testCase(
        [
          { type: 'navigate', url: recorded + 'login' },
          { type: 'fill', selector: 'input[name=email]', value: 'ada@example.com' },
          { type: 'fill', selector: 'input[name=password]', value: 'hunter2', secret: true },
          { type: 'click', selector: 'button[type=submit]', text: 'Sign in' },
          { type: 'check', selector: '#welcome', expected: 'Welcome back', match: 'equals' },
          { type: 'check', selector: '@url', expected: recorded + 'account', match: 'equals' },
          { type: 'check', selector: '@url', expected: '/account', match: 'equals' }
        ],
        { name: 'Log in' }
      )
    )
    const missing = await run(file, [])
    expect(missing.code).toBe(2)
    expect(missing.err).toContain('RETORA_PASSWORD  typed into input[name=password] at step 3')

    const r = await run(file, ['--base-url', site.url], { RETORA_PASSWORD: 'hunter2' })
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('Passed: Log in (3 of 3 checks met)')
  })

  it('runs a test with a database check, skipping only that step', async () => {
    const test = buyMug()
    test.steps.splice(4, 0, { type: 'query', query: 'select status from orders where price = {{price}}', expected: 'paid', match: 'equals', at: 0 })
    const r = await run(await save(test), [])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('Passed: Buy mug (2 of 2 checks met)')
  })

  it('fails a URL check with where the page was', async () => {
    const file = await save(testCase([{ type: 'navigate', url: site.url + 'shop' }, { type: 'check', selector: '@url', expected: '/checkout', match: 'contains' }]))
    const r = await run(file, [])
    expect(r.code).toBe(1)
    expect(r.err).toContain(`Failed at step 2: Expected the URL to contain “/checkout”, but it was “/shop”.`)
  })

  it('waits only as long as a step says', async () => {
    // The button turns clickable 800 ms after the page loads.
    const slow = (waitMs?: number): TestCase =>
      testCase([{ type: 'navigate', url: site.url + 'slow' }, { type: 'click', selector: '#go', ...(waitMs ? { waitMs } : {}) }], { name: 'Slow' })
    const short = await run(await save(slow(100)), [])
    expect(short.code).toBe(1)
    expect(short.err).toContain('Failed at step 2: Element not found or not clickable: #go')
    const r = await run(await save(slow()), [])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
  })

  it('checks that a request returned its status, on the site given by --base-url', async () => {
    const logIn = (status: number): TestCase =>
      testCase(
        [
          { type: 'navigate', url: 'http://localhost:9/login' },
          { type: 'fill', selector: 'input[name=email]', value: 'ada@example.com' },
          { type: 'click', selector: 'button[type=submit]', text: 'Sign in' },
          { type: 'request', method: 'POST', url: 'http://localhost:9/api/*', status },
          { type: 'request', method: 'GET', url: '/account', status: 200 }
        ],
        { name: 'Log in by API' }
      )
    const pass = await run(await save(logIn(200)), ['--base-url', site.url])
    expect(pass.err).toBe('')
    expect(pass.out).toContain('  4. Check POST http://localhost:9/api/* returned 200')
    expect(pass.out).toContain('Passed: Log in by API (2 of 2 checks met)')

    const fail = await run(await save(logIn(201)), ['--base-url', site.url])
    expect(fail.code).toBe(1)
    expect(fail.err).toContain(`Failed at step 4: Expected 201, but POST ${site.url}api/login returned 200.`)
  })

  it('checks an element’s state, waiting for the page', async () => {
    const basket = (steps: Unstamped[]): TestCase => testCase([{ type: 'navigate', url: site.url + 'state' }, ...steps], { name: 'Basket' })
    const file = await save(
      basket([
        { type: 'check', selector: '#toast', match: 'visible', expected: '' },
        { type: 'check', selector: '#spinner', match: 'hidden', expected: '' },
        { type: 'check', selector: '#save', match: 'enabled', expected: '' },
        { type: 'check', selector: '#next', match: 'attribute', attribute: 'href', expected: '/page/2' },
        { type: 'check', selector: '.item', match: 'count', expected: '3' }
      ])
    )
    const r = await run(file, [])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('  5. Check #next has href “/page/2”')
    expect(r.out).toContain('Passed: Basket (5 of 5 checks met)')

    const failing = await save(basket([{ type: 'check', selector: '.item', match: 'count', expected: '4' }]))
    const f = await run(failing, [])
    expect(f.code).toBe(1)
    expect(f.err).toContain('Failed at step 2: Expected .item to match 4 elements, but it matched 3.')
  })

  it('uploads the files it carries', async () => {
    const content = 'Invoice 42 \u00ff'
    const test = testCase(
      [
        { type: 'navigate', url: site.url + 'upload' },
        { type: 'upload', selector: '#docs', files: [{ name: 'invoice.txt', type: 'text/plain', size: 12, sha256: 'a'.repeat(64) }] },
        { type: 'click', selector: 'button[type=submit]', text: 'Send' },
        { type: 'check', selector: '#sent', expected: 'Sent', match: 'equals' }
      ],
      { name: 'Send documents' }
    )
    const file = join(dir, scriptFileName(test.name, 'node'))
    await writeFile(file, exportScript(test, 'node', { files: new Map([['a'.repeat(64), Buffer.from(content)]]) }))
    const before = site.uploads.length
    const r = await run(file, [])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('  2. Upload “invoice.txt” to #docs')
    expect(site.uploads).toHaveLength(before + 1)
    expect(Buffer.from(site.uploads.at(-1)!, 'latin1').toString('utf8')).toContain(`filename="invoice.txt"\r\nContent-Type: text/plain\r\n\r\n${content}`)
  })

  const renameMug = (): TestCase =>
    testCase(
      [
        { type: 'navigate', url: site.url + 'dialogs' },
        { type: 'click', selector: '#del', text: 'Delete' },
        { type: 'dialog', dialog: 'confirm', message: 'Delete the mug?', accept: false },
        { type: 'click', selector: '#rename', text: 'Rename' },
        { type: 'dialog', dialog: 'prompt', message: 'New name?', accept: true, text: 'Cup' },
        { type: 'click', selector: '#greet', text: 'Greet' },
        { type: 'dialog', dialog: 'alert', message: 'Hello!', accept: true },
        { type: 'check', selector: '#log', expected: 'kept;named Cup;greeted;', match: 'equals' }
      ],
      { name: 'Rename mug' }
    )

  it('answers dialogs as recorded, and fails at a dialog the page doesn’t show', async () => {
    const file = await save(renameMug())
    const r = await run(file, [])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('  5. Type “Cup” into the prompt “New name?” and click OK')
    expect(r.out).toContain('Passed: Rename mug (1 of 1 checks met)')

    site.dialogsOff = true
    const off = await run(file, [])
    site.dialogsOff = false
    expect(off.code).toBe(1)
    expect(off.err).toContain('Failed at step 3: Expected the page to show the confirm “Delete the mug?”, but it showed no dialog.')

    const wrongKind = renameMug()
    wrongKind.steps[6] = { ...wrongKind.steps[6], dialog: 'confirm' } as Step
    const wrong = await run(await save(wrongKind), [])
    expect(wrong.code).toBe(1)
    expect(wrong.err).toContain('Failed at step 7: Expected the page to show the confirm “Hello!”, but it showed the alert “Hello!”.')

    // Recorded after a check: the alert came late, but it's the click's.
    const late = await run(
      await save(
        testCase(
          [
            { type: 'navigate', url: site.url + 'dialogs' },
            { type: 'click', selector: '#greet', text: 'Greet' },
            { type: 'check', selector: '#log', expected: 'greeted;', match: 'equals' },
            { type: 'dialog', dialog: 'alert', message: 'Hello!', accept: true }
          ],
          { name: 'Greet late' }
        )
      ),
      []
    )
    expect(late.err).toBe('')
    expect(late.code).toBe(0)
  })

  it('replays HTML5 and pointer-event drags', async () => {
    site.drops.length = 0
    const file = await save(
      testCase(
        [
          { type: 'navigate', url: site.url + 'drag' },
          { type: 'drag', selector: '#egg', target: '#basket', text: 'Egg', targetText: 'Basket' },
          { type: 'drag', selector: '#hen', target: '#coop', text: 'Hen', targetText: 'Coop' },
          { type: 'check', selector: '#coop', expected: 'Coop: hen', match: 'equals' },
          // a list that reorders mid-drag, and a card that drags only by its grip and lands where it's let go
          { type: 'drag', selector: '#list > li:nth-of-type(1)', target: '#list > li:nth-of-type(3)' },
          // (the grip is inside the card's thick border, so a point measured from outside it misses)
          { type: 'drag', selector: '#card', target: '#board', sourceAt: { x: 0.18, y: 0.3 }, targetAt: { x: 0.8, y: 0.5 } },
          { type: 'drag', selector: '#tile', target: '#tray' },
          { type: 'drag', selector: '#peg', target: '#hole' },
          { type: 'drag', selector: '#stack > li:nth-of-type(1)', target: '#stack > li:nth-of-type(3)' }
        ],
        { name: 'Drag' }
      )
    )
    const r = await run(file, [])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('  2. Drag “Egg” (#egg) onto “Basket” (#basket)')
    expect(site.drops).toEqual(['egg=basket', 'hen=coop', 'order=Two,Three,One', 'card=8', 'tile=tray', 'peg=hole', 'stack=A-C'])
  }, 120_000)

  it('scrolls a panel so its list loads the item the next step clicks', async () => {
    const before = site.clicks
    const file = await save(
      testCase(
        [
          { type: 'navigate', url: site.url + 'feed' },
          { type: 'scroll', selector: '#feed', x: 0, y: 1000 },
          { type: 'click', selector: '#feed > button:nth-of-type(30)', text: 'Item 30' }
        ],
        { name: 'Feed' }
      )
    )
    const r = await run(file, [])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('  2. Scroll #feed to 1000px down')
    await new Promise((res) => setTimeout(res, 200))
    expect(site.clicks - before).toBe(1)
  })

  it('scrolls a panel on the page a redirect moves on to mid-scroll', async () => {
    const before = site.clicks
    const file = await save(
      testCase(
        [
          { type: 'navigate', url: site.url + 'feed-later' },
          { type: 'scroll', selector: '#feed', x: 0, y: 1000 },
          { type: 'click', selector: '#feed > button:nth-of-type(30)', text: 'Item 30' }
        ],
        { name: 'Feed later' }
      )
    )
    const r = await run(file, [])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    await new Promise((res) => setTimeout(res, 200))
    expect(site.clicks - before).toBe(1)
  })

  it('keeps scrolling a panel that stops matching its selector, and fails on one that never shows', async () => {
    const ok = await run(
      await save(testCase([{ type: 'navigate', url: site.url + 'feed' }, { type: 'scroll', selector: '#renaming', x: 0, y: 500 }], { name: 'Renaming' })),
      []
    )
    expect(ok.err).toBe('')
    expect(ok.code).toBe(0)
    const hidden = await run(
      await save(testCase([{ type: 'navigate', url: site.url + 'feed' }, { type: 'scroll', selector: '#closed', x: 0, y: 0, waitMs: 500 }], { name: 'Closed' })),
      []
    )
    expect(hidden.code).toBe(1)
    expect(hidden.err).toContain('Element not shown, so it can’t scroll: #closed')
  })

  it('runs at the test’s screen size', async () => {
    const file = await save(
      testCase([
        { type: 'navigate', url: site.url + 'screen' },
        { type: 'check', selector: '#size', expected: '393x659 touch:true ua:iPhone', match: 'equals' }
      ], { name: 'On a phone', screen: DEVICES.find((d) => d.device === 'iPhone 15') })
    )
    const r = await run(file, [])
    expect(r.err).toBe('')
    expect(r.out).toContain('Passed: On a phone (1 of 1 checks met)')

    // a popup it opens runs full screen from its first script, not at the 500 × 400 it asks for
    const popup = await save(
      testCase([
        { type: 'navigate', url: site.url + 'screen-popup' },
        { type: 'click', selector: '#open' },
        { type: 'check', selector: '#popup', expected: '393x659', match: 'equals' }
      ], { name: 'Phone popup', screen: DEVICES.find((d) => d.device === 'iPhone 15') })
    )
    const p = await run(popup, [])
    expect(p.err).toBe('')
    expect(p.out).toContain('Passed: Phone popup (1 of 1 checks met)')
  })

  it('hovers to open a menu before clicking in it', async () => {
    site.picks.length = 0
    const file = await save(
      testCase(
        [
          { type: 'navigate', url: site.url + 'menu' },
          { type: 'hover', selector: '#products', text: 'Products' },
          { type: 'hover', selector: '#mugs', text: 'Mugs' },
          { type: 'click', selector: '[data-pick="Blue mug"]', text: 'Blue mug' },
          { type: 'hover', selector: '#account', text: 'Account', point: { x: 0.2, y: 0.5 } },
          { type: 'click', selector: '[data-pick="Sign out"]', text: 'Sign out' }
        ],
        { name: 'Menu' }
      )
    )
    const r = await run(file, [])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain('  2. Hover over “Products” (#products)')
    expect(site.picks).toEqual(['Blue mug', 'Sign out'])
  })

  it('hovers where the pointer was, inside a bordered element', async () => {
    site.picks.length = 0
    const file = await save(
      testCase(
        [
          { type: 'navigate', url: site.url + 'menus' },
          { type: 'hover', selector: '#caretbtn', text: 'Options', point: { x: 0.933, y: 0.5 } }, // near the caret's left edge: past it, unless the border is allowed for
          { type: 'click', selector: '[data-pick="Caret item"]', text: 'Caret item' }
        ],
        { name: 'Caret' }
      )
    )
    const r = await run(file, [])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(site.picks).toEqual(['Caret item'])
  })

  it.each(LANGS)('hovers before clicking in the %s script', (lang) => {
    const script = exportScript(testCase([{ type: 'navigate', url: 'https://shop.example/' }, { type: 'hover', selector: '#products' }]), lang)
    expect(script).toMatch(/[hH]over\("#products"\)/)
    // Where in it the pointer was, when recorded.
    const at = exportScript(testCase([{ type: 'navigate', url: 'https://shop.example/' }, { type: 'hover', selector: '#products', point: { x: 0.9, y: 0.5 } }]), lang)
    expect(at).toMatch(/[hH]over\("#products", (\[0\.9, 0\.5\]|\(0\.9, 0\.5\)|new\[\] \{ 0\.9f, 0\.5f \})\)/)
  })

  it('rejects unknown options', async () => {
    const r = await run(await save(buyMug()), ['--nope'])
    expect(r.code).toBe(2)
    expect(r.err).toContain('Unknown option: --nope')
  })
})
