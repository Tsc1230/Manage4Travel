// npm run build && node scripts/conversations-smoke.mjs
// Temporary local server and accounts. Never send the test links to a real provider.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createAgent } from '../agent.mjs'
import { createRoamServer } from '../server.mjs'

const dataDir = await mkdtemp(join(tmpdir(), 'mantu-conversations-'))
const aiEnv = { AI_MODEL: 'planner-test', AI_API_KEY: randomUUID(), AI_BASE_URL: 'https://example.invalid/v1' }
const source = {
  title: '京都参观指南',
  url: 'https://h5.m.fliggy.hk/app/trip/rx-travel-detail/pages/index?id=9999999999999',
}
const instruction = '第3天按京都东山套餐安排，保留其他天。'
const shareCode = randomUUID()
const shareTail = '&shareId=mock&__password=' + shareCode + '&_projVer=2.0.35'
const shareFields = new RegExp('shareId|__password|_projVer|' + shareCode)
const fact = '清水寺可参观音羽瀑布。'
const title = '京都东山行程'
const second = '添加京都塔'
const other = '添加京都站'
const calls = []
const message = (text, annotations = []) => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text, annotations }],
})
const agent = createAgent({
  baseUrl: aiEnv.AI_BASE_URL,
  apiKey: aiEnv.AI_API_KEY,
  model: aiEnv.AI_MODEL,
  executeTool: async () => assert.fail('No external calls in this test'),
  request: async (_, init) => {
    const payload = JSON.parse(init.body)
    const context = JSON.parse(payload.input[0].content)
    const research = payload.tool_choice === 'required'
    calls.push({ context, research, tools: payload.tools?.map((t) => t.type) })
    if (research)
      return Response.json({
        status: 'completed',
        output: [
          { type: 'web_search_call', status: 'completed', action: { type: 'open_page', url: source.url } },
          message(fact, [
            { type: 'url_citation', ...source, start_index: fact.length, end_index: fact.length },
          ]),
        ],
      })
    const reply = context.research
      ? { reply: fact + '[1]', changes: [] }
      : {
          reply: '建议' + context.message + '。',
          changes: [
            {
              op: 'add',
              day: 1,
              name: context.message === second ? '京都塔' : '京都站',
              lat: 34.986,
              lng: 135.759,
              address: '京都市',
            },
          ],
        }
    return Response.json({ status: 'completed', output: [message(JSON.stringify(reply))] })
  },
})
const server = createRoamServer({
  dataDir,
  aiEnv,
  agent,
  inviteCode: '',
  trustProxy: false,
  secureCookie: false,
  mailWorker: false,
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = 'http://127.0.0.1:' + server.address().port + '/'
const errors = []
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
let browser

async function createPage(account, width, register = true) {
  const page = await browser.newPage({
    viewport: { width, height: width < 600 ? 844 : 900 },
    locale: 'zh-CN',
    hasTouch: width < 600,
    isMobile: width < 600,
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(12000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (r) => (r.request().url().startsWith(base) ? r.continue() : r.abort()))
  const login = await page.request.post(base + 'api/' + (register ? 'register' : 'login'), { data: account })
  assert.equal(login.status(), 200)
  if (register) {
    // Deliberate ID collision: two private trips must never share conversation histories.
    const created = await page.request.put(base + 'api/trips/kyoto-sample', {
      data: {
        id: 'kyoto-sample',
        title: '京都漫游',
        destination: { name: '京都', address: '日本', lat: 35.01, lng: 135.76 },
        start: '2027-04-01',
        cover: 'spring',
        days: [{ stops: [] }, { stops: [] }, { stops: [] }],
        checklist: [],
      },
    })
    assert.equal(created.status(), 200)
  }
  await page.goto(base)
  await openChat(page)
  return page
}

async function openChat(page) {
  await button(page, 'AI 旅行助手').click()
  await page.locator('.chat .web-capability').filter({ hasText: '联网' }).waitFor()
  await button(page, '对话列表').waitFor()
}

async function send(page, prompt, reply) {
  await page.getByLabel('给旅行助手发消息').fill(prompt)
  const response = page.waitForResponse(
    (r) => r.url() === base + 'api/agent' && r.request().method() === 'POST',
  )
  await button(page, '发送').click()
  const res = await response
  assert.equal(res.status(), 200)
  await page.locator('.bubble.assistant').filter({ hasText: reply }).waitFor()
  const { conversationId, message } = res.request().postDataJSON()
  assert.doesNotMatch(message, shareFields)
  assert.ok(conversationId)
  return base + 'api/conversations/' + conversationId
}

async function checkCitation(page) {
  const link = page.locator('.bubble.assistant .chat-citation').first()
  await link.waitFor()
  assert.equal(await link.getAttribute('href'), source.url)
  assert.equal(await link.getAttribute('target'), '_blank')
  assert.match(await link.getAttribute('rel'), /noreferrer/)
}

async function threads(page, count) {
  if (!(await page.locator('.thread-open').first().isVisible())) await button(page, '对话列表').click()
  await page.waitForFunction((n) => document.querySelectorAll('.thread-row .thread-open').length === n, count)
  return page.locator('.thread-row')
}

async function switchTo(page, thread, reply) {
  await (await threads(page, 2)).locator('.thread-open').filter({ hasText: thread }).click()
  await page.locator('.bubble.assistant').filter({ hasText: reply }).waitFor()
  assert.equal(await page.locator('.bubble.user').count(), 1)
}

try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const alice = { username: '旅行甲', password: randomUUID() }
  const bob = { username: '旅行乙', password: randomUUID() }
  const a = await createPage(alice, 1440)
  // A pasted share URL may touch the first Chinese character without a space.
  const firstPath = await send(a, source.url + shareTail + instruction, fact)
  await checkCitation(a)
  assert.deepEqual(
    calls.map((c) => c.research),
    [true, false],
  )
  assert.deepEqual(calls[0].context.urls, [source.url])
  assert.ok(calls[0].context.question.includes(instruction))
  assert.ok(calls[1].context.message.includes(instruction))
  assert.doesNotMatch(JSON.stringify(calls), shareFields)
  const saved = await (await a.request.get(firstPath)).json()
  assert.ok(saved.messages[0].content.includes(instruction))
  assert.doesNotMatch(JSON.stringify(saved), shareFields)
  assert.ok(calls[0].tools.includes('web_search'))
  assert.ok(calls[1].context.research.facts.includes(fact))
  const first = await threads(a, 1)
  await button(first, '重命名对话').click()
  await a.getByLabel('对话名称', { exact: true }).fill(title)
  await button(a, '保存名称').click()
  await (await threads(a, 1)).locator('.thread-open').filter({ hasText: title }).waitFor()
  await button(a, '对话列表').click()
  await button(a, '新建对话').click()
  const secondPath = await send(a, second, '建议' + second)
  assert.notEqual(secondPath, firstPath)
  assert.deepEqual(calls.at(-1).context.history, [])
  await a.locator('.proposal').waitFor()
  await switchTo(a, title, fact)
  await checkCitation(a)
  assert.equal(await a.locator('.proposal').count(), 0)
  await switchTo(a, second, '建议' + second)
  assert.equal(await a.locator('.chat-citation').count(), 0)
  await button(a, '关闭窗口').click()
  await a.reload()
  await openChat(a)
  await switchTo(a, title, fact)
  await checkCitation(a)

  const b = await createPage(bob, 390)
  assert.equal((await b.request.get(firstPath)).status(), 404)
  const otherPath = await send(b, other, '建议' + other)
  assert.equal((await a.request.get(otherPath)).status(), 404)
  assert.deepEqual(calls.at(-1).context.history, [])
  const bRows = await threads(b, 1)
  await bRows.locator('.thread-open').filter({ hasText: other }).waitFor()
  assert.ok(!(await b.locator('.chat').innerText()).includes(title))
  assert.equal(await b.locator('.chat-citation').count(), 0)

  const remove = (await threads(a, 2)).filter({ hasText: second })
  await button(remove, '删除对话').click()
  const deleted = a.waitForResponse((r) => r.url() === secondPath && r.request().method() === 'DELETE')
  await button(a, '确认删除').click()
  assert.equal((await deleted).status(), 200)
  assert.equal((await a.request.get(secondPath)).status(), 404)
  await a.locator('.thread-open').filter({ hasText: second }).waitFor({ state: 'detached' })
  await button(a, '关闭窗口').click()
  await button(a, '导出行程').click()
  const download = a.waitForEvent('download')
  await button(a, '下载可恢复的行程备份（JSON）').click()
  const file = await (await download).path()
  await button(a, '关闭窗口').click()
  await button(a, '我的旅行').click()
  await a.getByLabel('选择行程备份').setInputFiles(file)
  await a.locator('.backup-preview').getByText('京都漫游').waitFor()
  const restoring = a.waitForResponse(base + 'api/backups/restore')
  await button(a, '恢复为私人副本').click()
  const { trip: copy } = await (await restoring).json()
  assert.equal(copy.shared, false)
  assert.notEqual(copy.id, 'kyoto-sample')
  await a.getByText('已恢复为新的私人旅行').waitFor()
  await openChat(a)
  await button(a, '对话列表').click()
  await a.locator('.thread-row').first().waitFor({ state: 'detached' })
  // Remove the test copy so the new profile will reopen the original.
  assert.ok((await a.request.delete(base + 'api/trips/' + copy.id)).ok())
  console.log('PASS: JSON download, preview and restore as a separate private trip')
  await a.context().close()
  // A fresh browser profile also verifies that saved sources aren't just in local storage.
  const fresh = await createPage(alice, 390, false)
  const restored = await threads(fresh, 1)
  await restored.locator('.thread-open').filter({ hasText: title }).click()
  await checkCitation(fresh)
  assert.equal(await fresh.locator('.bubble.user').count(), 1)
  assert.doesNotMatch(await fresh.locator('.bubble.user').innerText(), shareFields)
  assert.equal(calls.length, 4)
  assert.deepEqual(errors, [])
  console.log(
    'PASS: linked page research, citations, independent threads, rename, reload, delete, account isolation and fresh login',
  )
} finally {
  await browser?.close()
  await new Promise((resolve) => server.close(resolve))
  await rm(dataDir, { recursive: true, force: true })
}
