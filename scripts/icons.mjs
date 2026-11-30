// Renders assets/icon.svg to the PNGs electron-builder turns into the Windows .ico and macOS .icns.
// Run with `npm run icons` after changing the SVG; needs Google Chrome installed.
import { mkdir, readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

const SIZE = 1024
const svg = await readFile(new URL('../assets/icon.svg', import.meta.url), 'utf8')
const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`

// Windows icons fill the canvas; macOS icons sit in an 824px square with room around it.
const icons = [
  { file: 'build/icon.png', inner: SIZE },
  { file: 'build/icon-mac.png', inner: 824 }
]

await mkdir('build', { recursive: true })
const browser = await chromium.launch({ channel: 'chrome', headless: true })
try {
  const page = await browser.newPage({ viewport: { width: SIZE, height: SIZE } })
  for (const { file, inner } of icons) {
    await page.setContent(
      `<body style="margin:0;display:grid;place-items:center;width:${SIZE}px;height:${SIZE}px;background:transparent">` +
        `<img src="${src}" width="${inner}" height="${inner}"></body>`
    )
    await page.locator('img').evaluate((img) => img.decode())
    await page.screenshot({ path: file, omitBackground: true })
    console.log(`wrote ${file}`)
  }
} finally {
  await browser.close()
}
