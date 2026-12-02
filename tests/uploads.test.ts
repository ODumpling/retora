import { describe, expect, it } from 'vitest'
import { describeStep } from '../src/shared/steps'
import { formatBytes, safeFileName } from '../src/shared/uploads'
import { mimeType } from '../src/main/store'
import { validateEdit } from '../src/main/controller'

describe('uploaded file names', () => {
  it('keeps ordinary names', () => {
    expect(safeFileName('Invoice 42 (final).pdf')).toBe('Invoice 42 (final).pdf')
    expect(safeFileName('café.png')).toBe('café.png')
  })

  it('drops folders and characters Windows or macOS can’t store', () => {
    expect(safeFileName('../../etc/passwd')).toBe('passwd')
    expect(safeFileName('C:\\Users\\ada\\a.txt')).toBe('a.txt')
    expect(safeFileName('a:b*c?.txt')).toBe('a_b_c_.txt')
    expect(safeFileName('report.  ')).toBe('report')
    expect(safeFileName('..')).toBe('file')
    expect(safeFileName('')).toBe('file')
    expect(safeFileName('CON.txt')).toBe('_CON.txt')
  })
})

it('describes an upload step by its files', () => {
  const files = [
    { name: 'a.png', type: 'image/png', size: 1 },
    { name: 'b.pdf', type: 'application/pdf', size: 2 }
  ]
  expect(describeStep({ type: 'upload', selector: '#docs', files, at: 0 })).toBe('Upload “a.png”, “b.pdf” to #docs')
})

it('formats sizes and guesses MIME types', () => {
  expect(formatBytes(900)).toBe('900 B')
  expect(formatBytes(2048)).toBe('2 KB')
  expect(formatBytes(50 * 1024 * 1024)).toBe('50 MB')
  expect(mimeType('Photo.JPG')).toBe('image/jpeg')
  expect(mimeType('notes')).toBe('')
})

describe('editing an upload step', () => {
  const edit = (files: unknown) => ({
    name: 'Send',
    startUrl: 'https://example.com',
    browser: 'chrome' as const,
    steps: [{ type: 'navigate', url: 'https://example.com', at: 0 }, { type: 'upload', selector: '#docs', files, at: 1 }] as never
  })

  it('keeps only a file’s fields, with a safe name and a real hash', () => {
    const sha256 = 'a'.repeat(64)
    const { steps } = validateEdit(edit([{ name: '../x.txt', type: 'text/plain', size: 3, sha256, extra: 1 }, { name: 'y.txt', type: '', size: 1, sha256: '../../z' }]))
    expect(steps[1]).toEqual({
      type: 'upload',
      selector: '#docs',
      files: [
        { name: 'x.txt', type: 'text/plain', size: 3, sha256 },
        { name: 'y.txt', type: '', size: 1 }
      ],
      at: 1
    })
  })

  it('needs a file', () => {
    expect(() => validateEdit(edit([]))).toThrow('Step 2: choose a file to upload.')
  })
})
