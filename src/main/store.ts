import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Report, ReportSummary, TestCase } from '../shared/types'
import { renderReportHtml } from './report'

/** JSON-on-disk storage for tests and failure reports. */
export class Store {
  constructor(private root: string) {}

  private get testsDir(): string {
    return join(this.root, 'tests')
  }
  private get reportsDir(): string {
    return join(this.root, 'reports')
  }

  static newId(): string {
    return randomUUID()
  }

  async saveTest(test: TestCase): Promise<void> {
    await mkdir(this.testsDir, { recursive: true })
    await writeFile(join(this.testsDir, `${safeId(test.id)}.json`), JSON.stringify(test, null, 2))
  }

  async getTest(id: string): Promise<TestCase> {
    return JSON.parse(await readFile(join(this.testsDir, `${safeId(id)}.json`), 'utf8'))
  }

  async listTests(): Promise<TestCase[]> {
    const files = await readdir(this.testsDir).catch(() => [] as string[])
    const tests = await Promise.all(
      files.filter((f) => f.endsWith('.json')).map(async (f) => JSON.parse(await readFile(join(this.testsDir, f), 'utf8')))
    )
    return (tests as TestCase[]).sort((a, b) => b.createdAt - a.createdAt)
  }

  async renameTest(id: string, name: string): Promise<TestCase> {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('Give the test a name.')
    const test = { ...(await this.getTest(id)), name: trimmed }
    await this.saveTest(test)
    return test
  }

  async deleteTest(id: string): Promise<void> {
    await rm(join(this.testsDir, `${safeId(id)}.json`), { force: true })
  }

  /** Writes report.json and a self-contained report.html. Returns the HTML path. */
  async saveReport(report: Report): Promise<string> {
    const dir = join(this.reportsDir, safeId(report.id))
    await mkdir(dir, { recursive: true })
    // Frames live only in the HTML; listing reports parses every report.json.
    const { frames: _frames, ...meta } = report
    await writeFile(join(dir, 'report.json'), JSON.stringify(meta, null, 2))
    const html = join(dir, 'report.html')
    await writeFile(html, renderReportHtml(report))
    return html
  }

  reportHtmlPath(id: string): string {
    return join(this.reportsDir, safeId(id), 'report.html')
  }

  async listReports(): Promise<ReportSummary[]> {
    const dirs = await readdir(this.reportsDir).catch(() => [] as string[])
    const out: ReportSummary[] = []
    for (const d of dirs) {
      try {
        const r: Report = JSON.parse(await readFile(join(this.reportsDir, d, 'report.json'), 'utf8'))
        out.push({ id: r.id, testName: r.testName, source: r.source, qaNote: r.qaNote, createdAt: r.createdAt })
      } catch {
        // skip incomplete report folders
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  async deleteReport(id: string): Promise<void> {
    await rm(join(this.reportsDir, safeId(id)), { recursive: true, force: true })
  }
}

/** Ids come from the renderer; keep them from escaping the data folder. */
function safeId(id: string): string {
  if (!/^[\w-]+$/.test(id)) throw new Error(`Invalid id: ${id}`)
  return id
}
