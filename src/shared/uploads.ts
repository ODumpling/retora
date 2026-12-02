import type { UploadFile } from './types'

/** Files larger than this aren't kept with a test; choose them again in the test editor. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024

/** The file names, quoted, for a step's description: “a.png”, “b.pdf”. A file too large to keep says so. */
export const fileNames = (files: UploadFile[]): string =>
  files.map((f) => `“${f.name}”${f.size > MAX_UPLOAD_BYTES ? ` (over ${formatBytes(MAX_UPLOAD_BYTES)}, not kept)` : ''}`).join(', ')

/**
 * A file name that is safe to write on macOS and Windows: no folders, no reserved characters or names.
 * The page sees this name when the file is uploaded on replay.
 */
export function safeFileName(name: string): string {
  const base = String(name).toWellFormed().split(/[/\\]/).pop() ?? ''
  // Cut by characters, not UTF-16 units, so an emoji isn't split; then drop what Windows can't end a name with.
  const clean = Array.from(base.replace(/[\u0000-\u001f<>:"|?*]/g, '_'))
    .slice(0, 200)
    .join('')
    .replace(/[. ]+$/, '')
  if (!clean || /^\.+$/.test(clean)) return 'file'
  return /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(clean) ? `_${clean}` : clean
}

/** A size such as 12 KB or 3.4 MB. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`
}
