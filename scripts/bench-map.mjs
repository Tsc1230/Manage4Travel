// Build with npm run build, then run node scripts/bench-map.mjs [dist-directory].
// Uses an isolated guest profile. Public basemap requests are stubbed, but the
// browser still runs the production map renderer, marker positioning and search.
import { chromium } from 'playwright'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { gzipSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { createRoamServer } from '../server.mjs'

const distDir = resolve(process.argv[2] || 'dist')
const dataDir = await mkdtemp(join(tmpdir(), 'mantu-map-'))
const server = createRoamServer({ dataDir, distDir, mailWorker: false })
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const errors = []
let browser
const assets = new Set()
let searchRequests = 0
async function start(mobile) {
  const page = await browser.newPage({
    viewport: mobile ? { width: 375, height: 812 } : { width: 1440, height: 900 },
    isMobile: mobile,
    hasTouch: mobile,
    locale: 'zh-CN',
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(10000)
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('request', (req) => {
    const { pathname } = new URL(req.url())
    if (pathname.startsWith('/assets/') && /\.(?:js|css)$/.test(pathname)) assets.add(pathname)
    if (pathname === '/api/search') searchRequests++
  })
  await page.route('https://**', (route) => {
    const headers = { 'Access-Control-Allow-Origin': '*' }
    const { hostname, pathname } = new URL(route.request().url())
    if (hostname === 'tile.openstreetmap.org') {
      return route.fulfill({
        headers,
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"/>',
      })
    }
    if (pathname === '/planet') {
      return route.fulfill({
        headers,
        json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/test/{z}/{x}/{y}.pbf'], maxzoom: 14 },
      })
    }
    return route.fulfill({ headers, contentType: 'application/x-protobuf', body: Buffer.alloc(0) })
  })
  // Give a desktop renderer a reproducible opportunity to overlap with authentication.
  if (!mobile)
    await page.route(origin + '/api/session', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 120))
      await route.continue()
    })
  await page.goto(origin)
  await page.locator('.topbar').waitFor()
  return page
}
async function size() {
  let bytes = 0,
    gzipBytes = 0
  for (const asset of assets) {
    const buf = await readFile(join(distDir, asset))
    bytes += buf.length
    gzipBytes += gzipSync(buf).length
  }
  return { bytes, gzipBytes }
}

try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const mobile = await start(true)
  await mobile.waitForLoadState('networkidle')
  console.log('Mobile timeline JS + CSS', await size())
  await mobile.locator('.mobile-toggle').click()
  await mobile.locator('.pin .drop').first().waitFor()
  await mobile.locator('.mobile-toggle').click()
  await mobile.getByRole('button', { name: '第 2 天', exact: true }).click()
  await mobile.locator('.mobile-toggle').click()
  await mobile.locator('.pin[aria-label="查看岚山竹林"] .drop').waitFor()
  assert.equal(await mobile.locator('.pin').count(), 3)
  await mobile.getByRole('button', { name: '后一天' }).click()
  await mobile.locator('.pin[aria-label="查看京都塔"] .drop').waitFor()
  assert.equal(await mobile.getByRole('button', { name: '后一天' }).isDisabled(), true)
  await mobile.getByRole('button', { name: '前一天' }).click()
  await mobile.locator('.pin[aria-label="查看岚山竹林"] .drop').waitFor()
  await mobile.close()
  assets.clear()
  const page = await start(false)
  await page.locator('.pin .drop').first().waitFor()
  await page.waitForLoadState('networkidle')
  console.log('Desktop with map JS + CSS', await size())
  console.log(
    'Desktop fetch timing with 120 ms simulated session delay',
    await page.evaluate(() => {
      const resources = performance.getEntriesByType('resource')
      const renderer = resources.find((e) => e.name.includes('/maplibre-gl-') && e.name.endsWith('.js'))
      const session = resources.find((e) => e.name.endsWith('/api/session'))
      return { rendererStart: Math.round(renderer.startTime), sessionEnd: Math.round(session.responseEnd) }
    }),
  )
  const basemap = await page.locator('.basemap').boundingBox()
  assert.ok(basemap.width > 500 && basemap.height > 500)
  const input = page.locator('.map-tools input')
  const times = []
  await input.focus()
  for (const name of ['杭州', '西湖', '上海', '巴黎', '东京塔']) {
    await input.evaluate((el, expected) => {
      el.addEventListener(
        'input',
        () => {
          const start = performance.now()
          window.resultTime = new Promise((resolve) => {
            const observer = new MutationObserver(() => {
              const found = Array.from(document.querySelectorAll('.map-tools .result b')).some(
                (node) => node.textContent === expected,
              )
              if (!found) return
              observer.disconnect()
              resolve(Math.round((performance.now() - start) * 10) / 10)
            })
            observer.observe(el.closest('.search-box'), { childList: true, subtree: true, characterData: true })
          })
        },
        { once: true },
      )
    }, name)
    await input.fill(name)
    await page.locator('.map-tools .result b').getByText(name, { exact: true }).waitFor()
    times.push(await page.evaluate(() => window.resultTime))
  }
  console.log(
    'Five common place searches (ms from input to matching DOM result)',
    times,
    'search requests',
    searchRequests,
  )
  const count = searchRequests
  await page.route(
    origin + '/api/search?**',
    (route) =>
      route.fulfill({
        json: { results: [{ name: '测试咖啡店', address: '日本 · 京都', lat: 35, lng: 135.77 }] },
      }),
    { times: 1 },
  )
  await input.fill('测试咖啡')
  await page.locator('.map-tools .result b').getByText('测试咖啡店').waitFor()
  assert.equal(searchRequests, count + 1)
  await input.fill('西湖')
  await page.locator('.map-tools .result b').getByText('西湖').waitFor()
  assert.equal(await page.locator('.map-tools .result b').getByText('测试咖啡店').count(), 0)
  await input.press('Escape')
  await page.getByRole('button', { name: '地图图层' }).click()
  const toggle = page.getByRole('button', { name: '照片标记' })
  await toggle.click()
  assert.equal(await page.locator('.pin img').count(), 0)
  assert.equal(await page.locator('.drop strong').count(), 5)
  await toggle.click()
  assert.equal(await page.locator('.pin img').count(), 5)
  await page.getByRole('button', { name: '切换至标准地图' }).click()
  await page.locator('.leaflet-container').waitFor()
  await page.locator('.pin .drop').first().waitFor()
  for (const selector of ['.map-container', '.basemap']) {
    const { width, height } = await page.locator(selector).boundingBox()
    assert.ok(width > 500 && height > 500, 'Unexpected basemap size')
  }
  assert.deepEqual(errors, [])
} finally {
  await browser?.close()
  await new Promise((resolve) => server.close(resolve))
  await rm(dataDir, { recursive: true, force: true })
}
