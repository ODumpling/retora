<img src="assets/icon.svg" width="64" height="64" alt="">

# Retora

Record, judge and replay browser tests. Electron app for macOS and Windows.

1. **Record** – pick Google Chrome, Microsoft Edge or the in-app browser, enter a start URL and use the site. Clicks, typing, selects and Enter presses are recorded as steps.
2. **Judge** – mark the run **passed** to save it as a replayable test, or **failed** to write a QA note and generate a report.
3. **Replay** – rerun, rename or delete saved tests from the Tests tab. A failed replay creates a report pointing at the failing step.

Reports are self-contained HTML files with the QA note and two views of the run:

- **Step-by-step guide** – each step with a picture of the page at that moment and the clicked or typed-in element outlined.
- **Video** – a playback of the screen with the current step captioned; jump to any step from the list below it. Idle stretches are shortened to 2 seconds.

They also include a screenshot at failure and, if enabled when recording:

- **Network requests** – grouped under the step that caused them, with method, status, headers and request/response bodies (auth and cookie headers are redacted). Requests that start while an action is under way (such as typing) or within 2 seconds of it, or within 1 second of one of its requests finishing, count as caused by it; the rest (polling, analytics) are left out.
- **Database snapshot** – results of your own queries against PostgreSQL or MySQL, run in a read-only transaction.

Password fields are masked in the step list and reports; the saved test keeps the value so it can replay the login.

Known limits: database connection strings are stored in plain text in the test file, so use a read-only database user. The in-app browser has no address bar; move between pages by using the site. Only the top frame of a page is recorded.

Chrome and Edge are the user's installed browsers, driven through the DevTools protocol (`playwright-core`). Data lives in the app's user-data folder (`data/tests`, `data/reports`).

## Develop

```sh
npm install
npm run dev        # run the app
npm test           # engine tests against headless Chrome
npm run e2e        # drives the built app (in-app browser)
npm run dist:mac   # or dist:win
```

Database tests run when `RETORA_PG_URL` / `RETORA_MYSQL_URL` are set; `npm run e2e` also checks the database snapshot when `RETORA_PG_URL` is set.
