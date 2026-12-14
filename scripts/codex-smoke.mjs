// Build in memory and exercise the actual UI without accounts, network requests or API charges.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { build } from 'vite'

const { output } = await build({ logLevel: 'error', build: { write: false, copyPublicDir: false } })
const files = new Map(output.map((f) => ['/' + f.fileName, f.type === 'chunk' ? f.code : f.source]))
const site = 'http://localhost:3200'
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const errors = []
const destination = { name: '济州岛', address: '韩国', lat: 33.4, lng: 126.5 }
const stop = (id, name) => ({ ...destination, id, name, mode: 'walk', start: '', end: '', note: '' })
const before = [
  { stops: [] },
  { stops: [] },
  { stops: [stop('old', '旧站'), stop('keep', '橘子咖啡店'), stop('meal', '午餐')] },
]
const add = { op: 'add', day: 3, name: '海边灯塔', address: '济州岛', lat: 33.47, lng: 126.31 }
const mixed = [
  { op: 'remove', id: 'old' },
  { op: 'move', id: 'meal', day: 3, position: 1 },
  { op: 'update', id: 'keep', note: '已核对' },
  { ...add, position: 2 },
]

async function check(width) {
  const page = await browser.newPage({
    viewport: { width, height: width === 320 ? 640 : width < 600 ? 844 : 900 },
    isMobile: width < 600,
    hasTouch: width < 600,
    locale: 'zh-CN',
  })
  page.setDefaultTimeout(7500)
  page.on('pageerror', (e) => errors.push(e.message))
  let trip = {
    id: 'demo',
    title: '韩国',
    start: '2024-05-01',
    cover: 'spring',
    destination,
    checklist: [],
    role: 'owner',
    updatedAt: Date.now(),
    days: before,
    version: 1,
  }
  const conversation = { id: 'thread', tripId: trip.id, title: '行程整理', updatedAt: Date.now(), version: 1 }
  const settings = { configured: true, model: 'demo', protocol: 'responses', effort: 'medium' }
  const messages = []
  let codex = true
  let changes = mixed
  let input
  let writes = 0
  await page.route('**/*', (route) => {
    const request = route.request()
    const { pathname, origin } = new URL(request.url())
    const json = (value) => route.fulfill({ json: value })
    if (origin !== site) return route.abort()
    if (pathname === '/api/session') return json({ user: { id: 1, username: '测试' } })
    if (pathname === '/api/sync') return json({ trips: [trip], invitations: [] })
    if (pathname === '/api/ai-settings')
      return json({ mode: 'site', codex, site: settings, personal: settings, revision: 0 })
    if (pathname === '/api/quota')
      return json({
        available: 10,
        limit: 10,
        remaining: 10,
        costs: { chat: 1, guide: 3 },
        resetAt: Date.now() + 120000,
      })
    if (pathname === '/api/conversations') return json({ conversations: [conversation] })
    if (pathname === '/api/conversations/thread') {
      if (request.method() === 'PATCH') {
        messages.at(-1).status = request.postDataJSON().status
        conversation.version++
      }
      return json({ conversation, messages })
    }
    if (pathname === '/api/trips/demo') {
      if (request.method() === 'PUT') {
        trip = { ...request.postDataJSON(), version: trip.version + 1, updatedAt: Date.now() }
        writes++
      }
      return json({ trip })
    }
    if (pathname === '/api/agent') {
      input = request.postDataJSON()
      if (!changes) return route.fulfill({ status: 422, json: { error: '请补充选中套餐的截图' } })
      const data = {
        engine: codex ? 'codex' : undefined,
        reply: '已核对第 3 天的安排，请确认改动。[1]',
        activity: ['核对行程'],
        sources: [{ title: '行程说明', url: 'https://example.org/itinerary' }],
        changes,
      }
      messages.push(
        { role: 'user', content: input.message },
        {
          role: 'assistant',
          ...data,
          content: data.reply,
          tripVersion: input.trip.version,
          imageMode: input.imageMode,
        },
      )
      conversation.version++
      const events = [
        { type: 'progress', message: '正在核对第 3 天的安排…' },
        { type: 'result', data: { ...data, conversation } },
      ]
      return route.fulfill({
        contentType: 'application/x-ndjson',
        body: events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      })
    }
    if (pathname === '/') return route.fulfill({ body: files.get('/index.html'), contentType: 'text/html' })
    if (files.has(pathname))
      return route.fulfill({
        body: files.get(pathname),
        contentType: pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
      })
    return route.abort()
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const preview = page.getByRole('region', { name: '行程改动预览' })
  const open = async () => {
    await button('AI 旅行助手').click()
    await page
      .locator('.chat-engine')
      .getByText(codex ? 'Codex' : '兼容模式', { exact: true })
      .waitFor()
  }
  const inspect = async (label) => {
    const dialog = page.locator('dialog[open]')
    await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
    const overflowing = await dialog.evaluate((d) =>
      [d, ...d.querySelectorAll('.chat, .chat-scroll, .chat-context, .proposal, .composer, .chat-actions')]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.className),
    )
    assert.deepEqual(overflowing, [], width + 'px ' + label)
    if (process.env.TEST_SHOTS)
      await dialog.screenshot({
        animations: 'disabled',
        path: join(process.env.TEST_SHOTS, width + '-' + label + '.png'),
      })
  }
  const sendImage = async (ops) => {
    changes = ops
    await page.locator('.chat-upload:enabled').waitFor()
    await page.locator('.chat input[type=file]').setInputFiles('public/photos/kyoto.jpg')
    await page.locator('.chat-images img').waitFor()
    await page.getByLabel('给旅行助手发消息').fill('只改第 3 天，按截图更新西南线 B')
    await button('发送').click()
    await preview.waitFor()
    assert.equal(input.images.length, 1)
    assert.equal(input.imageMode, 'memory')
  }
  const save = async (label) => {
    const ack = page.waitForResponse(
      (r) => r.url() === site + '/api/trips/demo' && r.request().method() === 'PUT',
    )
    await button(label).click()
    assert.equal((await ack).status(), 200)
    await page.getByText('已同步', { exact: true }).waitFor({ state: 'attached' })
  }
  const checkMixed = async () => {
    await preview.waitFor()
    assert.equal(await preview.getByRole('checkbox').count(), 0)
    assert.equal(await preview.locator('li').count(), 4)
    assert.match(await preview.innerText(), /移除 1 个地点/)
    assert.match(await preview.innerText(), /第 3 天第 2 站/)
    assert.match(await page.locator('.bubble.assistant .chat-activity').innerText(), /Codex/)
    await button('查看改动').click()
    assert.ok(await preview.evaluate((e) => e === document.activeElement))
    assert.equal(writes, 0)
  }
  await page.goto(site)
  await open()
  await inspect('intro')
  assert.ok(
    await page
      .locator('.chat-scroll')
      .evaluate(
        (el) =>
          el.scrollTop === 0 &&
          el.querySelector('.chat-intro').getBoundingClientRect().top >= el.getBoundingClientRect().top - 1,
      ),
  )
  await sendImage(mixed)
  await checkMixed()
  await inspect('preview')
  await button('关闭窗口').click()
  await open()
  await checkMixed()
  await save('应用到行程')
  assert.deepEqual(trip.days.slice(0, 2), before.slice(0, 2))
  assert.deepEqual(
    trip.days[2].stops.map((s) => s.name),
    ['午餐', '海边灯塔', '橘子咖啡店'],
  )
  assert.equal(trip.days[2].stops[2].note, '已核对')
  await inspect('undo')
  await save('撤销本次调整')
  assert.deepEqual(trip.days, before)
  if (width === 1440) {
    for (const ops of [[{ ...add, position: 1 }], [add, { op: 'extend' }], [mixed[0], { ...add, lat: 999 }]]) {
      await sendImage(ops)
      assert.equal(await preview.getByRole('checkbox').count(), 0)
      assert.equal(await button('应用到行程').isDisabled(), ops[0].op === 'remove')
      await button('放弃').click()
    }
    await sendImage([add])
    await page.getByLabel('保留海边灯塔').uncheck()
    assert.equal(await button('应用到行程').isDisabled(), true)
    await button('放弃').click()
    assert.equal(writes, 2)
  }
  await page.locator('.chat-upload:enabled').waitFor()
  await button('关闭窗口').click()
  // A collaborator's newer version invalidates a previously saved proposal.
  Object.assign(messages.at(-1), { status: undefined, tripVersion: trip.version - 1 })
  await open()
  await page.getByText('行程版本已更新，请重新生成建议。').waitFor()
  assert.equal(await preview.count(), 0)
  await button('关闭窗口').click()
  messages.length = 0
  codex = false
  changes = null
  await open()
  await page.getByLabel('给旅行助手发消息').fill('请更新行程')
  await button('发送').click()
  await page.locator('.chat-error').getByText('请补充选中套餐的截图').waitFor()
  assert.equal(await page.locator('.chat-intro').count(), 0)
  assert.equal(await page.getByLabel('给旅行助手发消息').inputValue(), '请更新行程')
  await inspect('error')
  await page.context().close()
  console.log(width, 'px passed: mode, image suggestions, conversation, confirmation, undo, errors')
}
try {
  for (const width of [1440, 390, 320]) await check(width)
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
