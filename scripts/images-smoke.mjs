// Real browser + HTTP + SQLite, with an isolated model transport and temporary accounts.
// Run after npm run build. An optional local screenshot argument exercises the import picker.
import { chromium } from 'playwright'
import { createRoamServer } from '../server.mjs'
import { createAgent } from '../agent.mjs'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const dataDir = await mkdtemp(join(tmpdir(), 'mantu-images-'))
const shots = process.env.TEST_SHOTS
const calls = []
const aiEnv = { AI_API_KEY: randomUUID(), AI_MODEL: 'vision-test', AI_BASE_URL: 'https://example.invalid/v1' }
const agent = createAgent({
  baseUrl: aiEnv.AI_BASE_URL,
  apiKey: aiEnv.AI_API_KEY,
  model: aiEnv.AI_MODEL,
  request: async (_, init) => {
    const [text, ...images] = JSON.parse(init.body).input[0].content
    calls.push({ context: JSON.parse(text.text), count: images.length })
    return Response.json({
      output_text: JSON.stringify({
        reply: '已按顺序整理出两个地点，请核对实际到访情况。',
        changes: [
          {
            op: 'add',
            day: 1,
            name: '汉拿山国立公园',
            lat: 33.36,
            lng: 126.53,
            address: '济州岛',
            note: '到访待确认',
          },
          { op: 'extend' },
          { op: 'add', day: 2, name: '挟才海水浴场', lat: 33.39, lng: 126.24, address: '济州岛', mode: 'car' },
        ],
      }),
    })
  },
})
const server = createRoamServer({
  dataDir,
  agent,
  aiEnv,
  mailWorker: false,
  secureCookie: false,
  trustProxy: false,
  inviteCode: '',
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + server.address().port + '/'
const errors = []
let browser
async function check(width) {
  const mobile = width < 600
  const page = await browser.newPage({
    viewport: { width, height: width === 320 ? 640 : mobile ? 844 : 900 },
    locale: 'zh-CN',
    isMobile: mobile,
    hasTouch: mobile,
  })
  page.setDefaultTimeout(10000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (r) => (r.request().url().startsWith(url) ? r.continue() : r.abort()))
  const account = await page.request.post(url + 'api/register', {
    data: { username: '示例用户' + width, password: randomUUID() },
  })
  assert.equal(account.status(), 200)
  const path = url + 'api/trips/island'
  const seed = await page.request.put(path, {
    data: {
      id: 'island',
      title: '济州岛旅行',
      days: [{ stops: [] }],
      cover: 'spring',
      destination: { name: '济州岛', address: '韩国', lat: 33.4, lng: 126.5 },
      checklist: [],
      start: '2024-05-01',
    },
  })
  assert.equal(seed.status(), 200)
  const trip = async () => (await (await page.request.get(path)).json()).trip
  const btn = (name) => page.getByRole('button', { name, exact: true })
  const save = async (name) => {
    const commit = page.waitForResponse((r) => r.url() === path && r.request().method() === 'PUT')
    await btn(name).click()
    assert.equal((await commit).status(), 200)
    await page.getByText('已同步', { exact: true }).waitFor({ state: 'attached' })
  }
  async function layout(name) {
    const dialog = page.locator('dialog[open]')
    await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
    const excess = await dialog.evaluate((d) =>
      [d, ...d.querySelectorAll('.dialog-body, .cover-picker, .chat-scroll, .chat-actions, .proposal')]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.className),
    )
    assert.deepEqual(excess, [])
    if (shots)
      await dialog.screenshot({ animations: 'disabled', path: join(shots, width + '-' + name + '.png') })
  }
  await page.goto(url)
  await btn('编辑旅行').click()
  await page.locator('.trip-editor input[type=file]').setInputFiles('public/photos/kyoto.jpg')
  await page.locator('img.cover-preview').waitFor()
  await layout('cover')
  await save('保存修改')
  const first = await trip()
  assert.ok(first.cover.startsWith('upload_'))
  const image = url + 'api/covers/' + first.cover
  const loaded = page.waitForResponse((r) => r.url() === image)
  await page.reload()
  assert.equal((await loaded).status(), 200)
  await btn('AI 旅行助手').click()
  await btn('模型与 API').getByText('vision-test').waitFor()
  const files = page.locator('.chat input[type=file]')
  await files.setInputFiles([process.argv[2] || 'public/photos/spring.jpg', 'public/photos/pagoda.jpg'])
  await page.locator('.chat-images img').nth(1).waitFor()
  assert.equal(await btn('补记旅行').getAttribute('aria-pressed'), 'true')
  await btn('规划行程').click()
  await btn('补记旅行').click()
  await btn('移除第 2 张图片').click()
  await layout('upload')
  const posted = page.waitForRequest(url + 'api/agent')
  await btn('发送').click()
  const request = (await posted).postDataJSON()
  assert.equal(request.images.length, 1)
  assert.ok(!JSON.stringify(request).includes(first.cover))
  await page.locator('.proposal').waitFor()
  assert.equal(calls.at(-1).count, 1)
  assert.equal(calls.at(-1).context.imageMode, 'memory')
  assert.equal(await page.locator('.chat-images img').count(), 0)
  assert.equal((await trip()).days[0].stops.length, 0)
  await page.getByLabel('保留挟才海水浴场').uncheck()
  await page.getByLabel('保留汉拿山国立公园').uncheck()
  assert.equal(await btn('应用到行程').isDisabled(), true)
  await page.getByLabel('保留汉拿山国立公园').check()
  await layout('preview')
  await save('应用到行程')
  const applied = await trip()
  assert.equal(applied.days.length, 1)
  assert.equal(applied.days[0].stops[0].name, '汉拿山国立公园')
  assert.equal(applied.cover, first.cover)
  await save('撤销本次调整')
  assert.equal((await trip()).days[0].stops.length, 0)
  await btn('关闭窗口').click()
  await btn('编辑旅行').click()
  await btn('恢复默认').click()
  await save('保存修改')
  assert.equal((await page.request.get(image)).status(), 404)
  assert.equal((await trip()).cover, 'spring')
  await page.context().close()
  console.log(
    width,
    'px passed: private cover, reload, photo preview, apply selected, undo, reset. Attachment bytes:',
    Buffer.byteLength(request.images[0]),
  )
}
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  for (const width of [1440, 390, 320]) await check(width)
  assert.deepEqual(errors, [])
} finally {
  await browser?.close()
  await new Promise((resolve) => server.close(resolve))
  await rm(dataDir, { recursive: true, force: true })
}
