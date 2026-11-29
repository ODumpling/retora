export type BrowserKind = 'chrome' | 'msedge' | 'inapp'

export type Step =
  | { type: 'navigate'; url: string; at: number }
  | { type: 'click'; selector: string; text?: string; at: number }
  | { type: 'fill'; selector: string; value: string; secret?: boolean; at: number }
  | { type: 'select'; selector: string; value: string; at: number }
  | { type: 'press'; selector: string; key: 'Enter'; at: number }

export interface DbConfig {
  kind: 'postgres' | 'mysql'
  connectionString: string
  /** Read-only queries run when a report is generated. */
  queries: string[]
}

export interface CaptureOptions {
  network: boolean
  database: DbConfig | null
}

export interface TestCase {
  id: string
  name: string
  startUrl: string
  browser: BrowserKind
  steps: Step[]
  capture: CaptureOptions
  createdAt: number
}

export interface NetworkEntry {
  requestId: string
  method: string
  url: string
  resourceType: string
  requestHeaders: Record<string, string>
  postData?: string
  status?: number
  statusText?: string
  responseHeaders?: Record<string, string>
  mimeType?: string
  responseBody?: string
  startedAt: number
  durationMs?: number
  failed?: string
}

export interface DbSnapshot {
  query: string
  rows?: Record<string, unknown>[]
  error?: string
}

export interface Report {
  id: string
  testId?: string
  testName: string
  source: 'recording' | 'replay'
  browser: BrowserKind
  startUrl: string
  qaNote: string
  steps: Step[]
  failedStepIndex?: number
  error?: string
  screenshot?: string // base64 PNG
  network?: NetworkEntry[]
  database?: DbSnapshot[]
  createdAt: number
}

export interface ReportSummary {
  id: string
  testName: string
  source: Report['source']
  qaNote: string
  createdAt: number
}

export interface RecordStartRequest {
  name: string
  startUrl: string
  browser: BrowserKind
  capture: CaptureOptions
}

export interface RecordFinishRequest {
  verdict: 'pass' | 'fail'
  qaNote: string
}

export type RecordFinishResult = { kind: 'test'; test: TestCase } | { kind: 'report'; report: ReportSummary }

export interface ReplayResult {
  ok: boolean
  error?: string
  failedStepIndex?: number
  reportId?: string
}
