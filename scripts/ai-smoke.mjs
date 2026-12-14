// Run after npm run build. The browser, server, credentials and AI are all isolated.
// Pass --screenshots for optional desktop/mobile snapshots in a temporary folder.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createRoamServer } from '../server.mjs'

const dataDir = await mkdtemp(join(tmpdir(), 'mantu-ai-check-'))
const shots = process.argv.includes('--screenshots') && (await mkdtemp(join(tmpdir(), 'mantu-ai-shots-')))
if (shots) console.log('Screenshots:', shots)
const siteKey = randomUUID()
const personalKey = randomUUID()
const provider = 'https://example.org/v1'
const site = { model: 'demo-planner', effort: 'high', protocol: 'responses', personal: false }
const personal = { model: 'example/personal-model', effort: 'low', protocol: 'chat', personal: true }
const calls = []
const server = createRoamServer({
  dataDir,
  distDir: process.env.DIST_DIR,
  mailWorker: false,
  inviteCode: '',
  secureCookie: false,
  trustProxy: false,
  aiEnv: {
    AI_MODEL: 'demo-default',
    AI_MODELS: 'demo-default,' + site.model,
    AI_API_KEY: siteKey,
    AI_BASE_URL: 'https://example.invalid/v1',
    AI_PROVIDER_URLS: provider,
  },
  agent: async (id, body, signal, choice) => {
    const { model, effort, protocol } = choice
    if (choice.personal) {
      assert.equal(choice.baseUrl, provider)
      assert.ok(choice.apiKey === personalKey)
    }
    calls.push({ model, effort, protocol, personal: !!choice.personal })
    return { reply: '本地模拟回复 ' + calls.length, changes: [] }
  },
})

const button = (root, name) => root.getByRole('button', { name, exact: true })
const errors = []
let browser
async function check(width) {
  const mobile = width < 500
  const page = await browser.newPage({
    viewport: { width, height: mobile ? 740 : 900 },
    locale: 'zh-CN',
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(10000)
  const url = 'http://127.0.0.1:' + server.address().port + '/'
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (r) => (r.request().url().startsWith(url) ? r.continue() : r.abort()))
  const account = await page.request.post(url + 'api/register', {
    data: { username: '示例用户' + width, password: randomUUID() },
  })
  assert.equal(account.status(), 200)
  const options = page.locator('dialog.ai-options')
  const control = button(page, '模型与 API')
  const get = async (endpoint) => {
    const response = await page.request.get(url + 'api/' + endpoint)
    assert.equal(response.status(), 200)
    const text = await response.text()
    assert.ok(!text.includes(personalKey) && !text.includes(siteKey))
    return JSON.parse(text)
  }
  async function layout(stage) {
    const modal = page.locator('dialog[open]').last()
    await modal.waitFor({ state: 'visible' })
    await modal.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)))
    if (shots)
      await page.screenshot({ animations: 'disabled', path: join(shots, width + '-' + stage + '.png') })
    const overflow = await page.evaluate(() => {
      const elements = document.querySelectorAll(
        'html, body, dialog[open], .dialog-body, .ai-control, .ai-fields, .switch, .effort, .form-actions',
      )
      return Array.from(elements)
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => [el.className || el.tagName, el.clientWidth, el.scrollWidth])
    })
    assert.deepEqual(overflow, [], width + 'px ' + stage + ' overflow: ' + JSON.stringify(overflow))
  }
  async function startChat(model) {
    await page.goto(url)
    await button(page, 'AI 旅行助手').click()
    await control.getByText(model, { exact: false }).waitFor()
  }
  async function save(label = '保存设置') {
    const response = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().includes('/api/ai-settings'),
    )
    await button(options, label).click()
    const result = await response
    const text = await result.text()
    assert.ok(!text.includes(personalKey) && !text.includes(siteKey))
    assert.equal(result.status(), 200)
    await options.waitFor({ state: 'detached' })
    assert.ok(!(await page.content()).includes(personalKey))
    assert.ok(
      !(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).includes(personalKey),
    )
  }
  async function chat(choice, used) {
    const n = calls.length + 1
    await page.getByLabel('给旅行助手发消息').fill('帮我规划周末旅行')
    await button(page, '发送').click()
    await page.getByText('本地模拟回复 ' + n, { exact: true }).waitFor()
    assert.deepEqual(calls.at(-1), choice)
    assert.equal((await get('quota')).used, used)
  }
  await startChat('demo-default')
  await control.click()
  await options.getByRole('combobox').selectOption(site.model)
  await button(options, '高').click()
  await layout('site')
  await save()
  await control.getByText(site.model + ' · 高').waitFor()
  await chat(site, 1)
  await control.click()
  await button(options, '个人 API').click()
  await options.getByLabel('服务商').selectOption(provider)
  await options.getByRole('combobox', { name: /接口/ }).selectOption('chat')
  const key = options.locator('input[type=password]')
  await key.fill(personalKey)
  await options.getByPlaceholder('填写服务商提供的模型 ID').fill(personal.model)
  await button(options, '低').click()
  await save()
  await startChat(personal.model)
  await page
    .locator('.quota-status')
    .filter({ hasText: /个人 API/ })
    .waitFor()
  await layout('personal-chat')
  await chat(personal, 1)
  await control.click()
  assert.equal(await key.inputValue(), '')
  assert.ok((await get('ai-settings')).personal.configured)
  await layout('personal-settings')
  await button(options, '中').click()
  await save()
  await chat({ ...personal, effort: 'medium' }, 1)
  await control.click()
  await button(options, '站点额度').click()
  assert.equal(await options.getByRole('combobox').inputValue(), site.model)
  assert.equal(await button(options, '高').getAttribute('aria-pressed'), 'true')
  await layout('switch-back')
  await save()
  await chat(site, 2)
  await control.click()
  await button(options, '删除密钥').click()
  await layout('delete')
  await save('确认删除')
  const stored = await get('ai-settings')
  assert.equal(stored.mode, 'site')
  assert.equal(stored.personal.configured, false)
  await control.click()
  assert.equal(await button(options, '删除密钥').count(), 0)
  await page.context().close()
  console.log('PASS ' + width + 'px: site selection, personal key, billing, reload, switch back, remove')
}

try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  browser = await chromium.launch({ headless: true, channel: 'chrome' })
  await check(1440)
  await check(320)
  assert.deepEqual(errors, [])
} finally {
  await browser?.close()
  await new Promise((resolve) => server.close(resolve))
  await rm(dataDir, { recursive: true, force: true })
}
