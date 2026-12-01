<img src="assets/icon.svg" width="64" height="64" alt="">

# Retora

Record, judge and replay browser tests. Electron app for macOS and Windows.

1. **Record** – click **New recording**, pick Google Chrome, Microsoft Edge or the in-app browser, enter a start URL and use the site. Clicks, typing, selects and Enter presses are recorded as steps.
   **Pause recording** stops recording your actions, say to set something up the test shouldn't repeat; **Resume recording** picks up again. If you moved to another page while paused, the test goes straight there on replay.
2. **Judge** – click **Finish and judge** to see each check's expected and observed text, then mark the run **passed** to save it as a replayable test, or **failed** to write a QA note and generate a report. Recording pauses while you judge, so looking around the page doesn't add steps; **Back to recording** resumes it, unless you had paused it yourself.
   While recording, **Capture a value** and **Add a check** let you click an element in the page. A capture remembers what it shows as `{{name}}` (say `{{price}}` on a product page); a check says what an element must show (say `Total: {{price}}` at checkout). Checks are the test's acceptance criteria. When a check's text contains a captured value it is linked automatically, and on replay the value is read again, so the test follows the data instead of a fixed £100. **Check the whole page** checks all of the page's text without picking an element. A check can also say text must *not* appear: for example, after logging in, the page doesn't show "Wrong email or password". On replay, that text must stay off the page for 1.5 seconds, so an error that arrives a moment late still fails the check. A run with an unmet check can't be marked passed. Mark it failed for a report, or **Create report and save test** to also keep it as a test that fails on replay until the page meets its checks.
3. **Replay** – rerun saved tests from the Tests tab, or rename, move or delete them from a test's ⋯ menu. Replays run headless, with no browser window; **Watch** shows the browser so you can see what happens. A failed replay creates a report pointing at the failing step.
4. **Edit** – change a saved test's name, start URL and browser, and edit, reorder or remove its steps (selectors, typed text, captured names, checks). A check must come after the captures it uses.
5. **Export** – **Export as script** in a test's ⋯ menu saves it as a single Node.js, Python or .NET (C#) file that a developer can run from the command line, with no Retora needed. It uses Playwright and replays the test as Retora does: it waits for each element, reads captured values again and checks the acceptance criteria, then exits 0 if they pass or 1 at the first failing step, with a screenshot.
   - Node.js 18+: `node buy-mug.mjs` (installs `playwright-core` into `~/.cache/retora` on first run, unless it's already installed next to the script)
   - Python 3.9+: `uv run buy-mug.py`, or `pip install playwright` then `python buy-mug.py`
   - .NET 10 SDK: `dotnet run buy-mug.cs` (options go after `--`)

   Scripts run headless in Chrome (or Edge, for tests recorded in Edge); `--headed` shows the browser and `--browser chrome|msedge|chromium` picks another (Chromium is downloaded on first use). `--base-url https://staging.farm.example` runs against another copy of the site, like an environment; the script's header lists the suite's environments. Passwords typed in the test aren't written to the file: the script reads them from environment variables such as `RETORA_PASSWORD`, named in its header.

Tests are organised into **suites** and **groups**: a suite such as *Farm House* holds tests such as *Add an egg to the basket*, either directly or in groups such as *Eggs*. Create suites in the sidebar and groups on a suite's page, pick a suite (or a group in it) when you start a recording, and move a test between suites and groups from its ⋯ menu. The sidebar lists suites and groups; pick one to see only its tests. A suite or group that still holds tests can't be deleted. Tests in no suite are listed under *No suite*.

A suite can have **environments**, copies of the site to run its tests against, such as *Staging* at `https://staging.farm.example` or *Local* at `http://localhost:3000`. Pick one under **Run against** and replay a test, or **Run suite** to replay every test in the suite one after another. Pages of the site a test was recorded on open at the environment's address instead, keeping their path; other sites (a payment page, say) stay as recorded. The saved test doesn't change. Reports from a replay name the environment it ran against.

Reports are self-contained HTML files with the QA note and two views of the run:

- **Step-by-step guide** – each step with a picture of the page at that moment and the clicked or typed-in element outlined.
- **Video** – a playback of the screen with the current step captioned; jump to any step from the list below it. Idle stretches are shortened to 2 seconds.

Reports list the acceptance criteria as met, not met or not checked, with what each check expected, what the page showed and which captured values it used.

They also include a screenshot at failure and, if enabled when recording:

- **Network requests** – grouped under the step that caused them, with method, status, headers and request/response bodies (auth and cookie headers are redacted). Requests that start while an action is under way (such as typing) or within 2 seconds of it, or within 1 second of one of its requests finishing, count as caused by it; the rest (polling, analytics) are left out.
- **Database snapshot** – results of your own queries against PostgreSQL or MySQL, run in a read-only transaction.

Password fields are masked in the step list and reports; the saved test keeps the value so it can replay the login.

**File issue** on a report opens a new GitHub issue in your browser, in a repository such as `acme/shop`, with the QA note, the failing step and where the test ran filled in. Retora doesn't sign in to GitHub; you file the issue as yourself. GitHub doesn't take HTML attachments, so Retora zips the report and shows the zip for you to drag into the issue. The repository is remembered for the test's suite.

The in-app browser has **Back**, **Forward**, **Reload** and an address bar, with the usual shortcuts (⌘[ / ⌘] or Alt+←/→, ⌘R, ⌘L to type an address; Ctrl on Windows). While recording, the page each of them lands on becomes a *Go to* step, so a replay goes there too; reloading the page a step just went to adds nothing.

Known limits: database connection strings are stored in plain text in the test file, so use a read-only database user. Only the top frame of a page is recorded.

Chrome and Edge are the user's installed browsers, driven through the DevTools protocol (`playwright-core`). Data lives in the app's user-data folder (`data/tests`, `data/reports`, `data/suites.json`, which also holds environments).

## Develop

```sh
npm install
npm run dev        # run the app
npm test           # engine tests against headless Chrome
npm run e2e        # drives the built app (in-app browser)
npm run dist:mac   # or dist:win
npm run icons      # after changing assets/icon.svg: redraws the app icons in build/
```

Database tests run when `RETORA_PG_URL` / `RETORA_MYSQL_URL` are set; `npm run e2e` also checks the database snapshot when `RETORA_PG_URL` is set.
