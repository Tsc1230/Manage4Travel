// In-memory production build. Every request, including OAuth, stays in Playwright.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { build } from 'vite'
import { chromium } from 'playwright'
import { join } from 'node:path'
const { output } = await build({ logLevel: 'error', build: { write: false, copyPublicDir: false } })
const files = new Map(output.map((f) => ['/' + f.fileName, f.type === 'chunk' ? f.code : f.source]))
const site = 'http://localhost:3200'
const redirectUrl = 'https://travel.example.org/api/drive/callback'
const folderUrl = 'https://drive.google.com/drive/folders/mock-only'
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const errors = []
async function check(width, admin) {
  const page = await browser.newPage({
    viewport: { width, height: width === 320 ? 640 : 840 },
    isMobile: width < 600,
    locale: 'zh-CN',
  })
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(7000)
  const status = {
    connected: false,
    configured: false,
    managedByEnv: false,
    redirectUrl,
    error: '',
    pending: false,
    lastSuccess: null,
  }
  const calls = []
  let oauth = 'https://accounts.google.com.example.org/test'
  const settings = { configured: true, model: 'demo', protocol: 'responses', effort: 'auto' }
  const mocks = {
    '/api/session': { user: { id: 1, username: '测试', admin } },
    '/api/sync': { trips: [], invitations: [] },
    '/api/ai-settings': { mode: 'site', site: settings, personal: settings, revision: 0 },
    '/api/quota': {
      available: 10,
      limit: 10,
      remaining: 10,
      costs: { chat: 1, guide: 3 },
      resetAt: Date.now() + 120000,
    },
  }
  await page.route('**/*', (route) => {
    const req = route.request(),
      u = new URL(req.url()),
      p = u.pathname
    if (req.url() === oauth && u.origin === 'https://accounts.google.com')
      return route.fulfill({ body: 'Mock Google page' })
    if (u.origin !== site) return route.abort()
    if (p.startsWith('/api/drive')) {
      calls.push({ path: p, owner: req.headers()['x-roam-user'], data: req.postDataJSON() })
      if (p.endsWith('/config')) status.configured = true
      if (p.endsWith('/backup')) status.pending = true
      if (p.endsWith('/disconnect')) status.connected = false
      return route.fulfill({ json: p.endsWith('/connect') ? { url: oauth } : status })
    }
    if (mocks[p]) return route.fulfill({ json: mocks[p] })
    if (p === '/') return route.fulfill({ body: files.get('/index.html'), contentType: 'text/html' })
    if (files.has(p))
      return route.fulfill({
        body: files.get(p),
        contentType: p.endsWith('.css') ? 'text/css' : 'text/javascript',
      })
    return route.abort()
  })
  const btn = (name) => page.getByRole('button', { name, exact: true })
  const card = page.locator('.drive-card')
  async function inspect(label) {
    const overflowing = await card.evaluate((c) =>
      [
        c,
        ...c.querySelectorAll('.drive-head,.drive-body,.drive-actions,.drive-setup,.field,.drive-redirect'),
        c.closest('.dialog-body'),
      ]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.className),
    )
    assert.deepEqual(overflowing, [])
    if (process.env.TEST_SHOTS)
      await card.screenshot({
        path: join(process.env.TEST_SHOTS, width + '-' + label + '.png'),
        animations: 'disabled',
      })
  }
  await page.goto(width === 1440 ? site + '/#drive=setup' : site)
  if (width !== 1440) {
    await btn('账号设置').click()
    await btn('Google Drive 自动备份').click()
  }
  if (admin) {
    await page.getByLabel('回调地址', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('回调地址', { exact: true }).inputValue(), redirectUrl)
    assert.equal(await page.locator('form form').count(), 0)
    await inspect('config')
    const clientId = 'demo.apps.googleusercontent.com',
      clientSecret = randomUUID()
    const file = page.getByLabel('选择 OAuth 客户端 JSON')
    const load = (body) =>
      file.setInputFiles({
        name: 'config.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(body)),
      })
    await load({ installed: { client_id: clientId } })
    await card.getByText(/请使用 Google Cloud 下载/).waitFor()
    await load({ web: { client_id: clientId, client_secret: clientSecret, redirect_uris: [redirectUrl] } })
    await card.getByText(/已读取/).waitFor()
    await btn('保存配置').click()
    await btn('连接 Google Drive').waitFor()
    assert.deepEqual(calls.find((c) => c.path.endsWith('/config')).data, { clientId, clientSecret })
    assert.ok(
      !(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).includes(clientSecret),
    )
    assert.ok(!(await page.content()).includes(clientSecret))
  } else {
    await card.getByText(/联系管理员/).waitFor()
    assert.equal(await card.locator('.drive-setup').count(), 0)
    status.configured = true
    await btn('刷新备份状态').click()
  }
  await btn('连接 Google Drive').click()
  await card.getByText(/授权地址无效/).waitFor()
  assert.equal(page.url(), site + '/')
  Object.assign(status, { connected: true, lastSuccess: Date.now(), folderUrl })
  await btn('刷新备份状态').click()
  await btn('立即备份').waitFor()
  assert.equal(await card.getByRole('link').getAttribute('href'), folderUrl)
  await inspect('connected')
  await btn('立即备份').click()
  await card.getByText(/正在等待备份完成/).waitFor()
  assert.ok(await btn('立即备份').isDisabled())
  status.pending = false
  await btn('刷新备份状态').click()
  await btn('断开连接').click()
  await btn('确认断开').click()
  await card.getByText(/已停止备份/).waitFor()
  assert.ok(calls.every((c) => c.owner === '1'))
  oauth = 'https://accounts.google.com/o/oauth2/v2/auth?mock=true'
  await btn('连接 Google Drive').click()
  await page.waitForURL(oauth)
  await page.close()
  console.log('PASS Drive', width, admin ? 'admin' : 'member')
}
try {
  await check(320, true)
  await check(390, false)
  await check(1440, true)
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
