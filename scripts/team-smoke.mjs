// End-to-end, local-only: two browser profiles, a temporary database and a fake mail transport.
import { chromium } from 'playwright'
import { createRoamServer } from '../server.mjs'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
const dataDir = await mkdtemp(join(tmpdir(), 'mantu-friends-'))
const out = []
const server = createRoamServer({
  dataDir,
  publicUrl: 'https://example.org',
  inviteCode: 'local-only',
  transport: () => ({
    verify: async () => true,
    sendMail: async (m) => {
      out.push(m)
      return { rejected: [] }
    },
  }),
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + server.address().port + '/'
const db = new DatabaseSync(join(dataDir, 'roam.sqlite'))
const browser = await chromium.launch({ headless: true, channel: 'chrome' })
const button = (p, name) => p.getByRole('button', { name, exact: true })
const errors = []
const start = async (mobile = false) => {
  const p = await browser.newPage({
    viewport: mobile ? { width: 375, height: 812 } : { width: 1366, height: 860 },
    isMobile: mobile,
    locale: 'zh-CN',
  })
  p.setDefaultTimeout(12000)
  p.on('pageerror', (e) => errors.push(e.message))
  await p.route('https://tiles.openfreemap.org/**', (r) =>
    r.fulfill({ body: Buffer.alloc(0), headers: { 'Access-Control-Allow-Origin': '*' } }),
  )
  return p
}
const api = async (p, path, data) => {
  const resp = await p.request.post(url + 'api/' + path, { data })
  assert.equal(resp.status(), 200, await resp.text())
  return resp.json()
}
try {
  const owner = await start(),
    friend = await start(true)
  await api(owner, 'register', { username: '小晴', password: randomUUID(), inviteCode: 'local-only' })
  db.exec('UPDATE users SET admin=1 WHERE id=1')
  await api(owner, 'admin/mail', {
    provider: '163',
    email: 'fake@example.org',
    pass: 'local-only',
    bindToSelf: true,
  })
  await owner.goto(url)
  await button(owner, '管理中心').click()
  await button(owner, '邮件').click()
  await owner.getByText('发信服务已开启').waitFor()
  await button(owner, '关闭窗口').click()
  await button(owner, '行程协作').click()
  await button(owner, '用邮箱邀请').click()
  await owner.getByLabel('同行人邮箱').fill('friend@example.org')
  await owner.getByLabel('邀请权限').selectOption('editor')
  await button(owner, '发送邀请').click()
  for (let tries = 0; !out.length && tries < 60; tries++) await pause(250)
  assert.equal(out.length, 1)
  await button(owner, '关闭窗口').click()
  const fragment = out[0].text.match(/#invite=[\w-]+/)[0]
  await friend.goto(url + fragment)
  await button(friend, '注册').click()
  await friend.locator('input[name=username]').fill('小林')
  await friend.locator('input[name=password]').fill(randomUUID())
  await button(friend, '注册并登录').click()
  await friend
    .locator('.team-tag')
    .getByText(/共同编辑/)
    .waitFor()
  assert.equal(await friend.locator('.admin-open').count(), 0)
  await button(friend, '通知与提醒').click()
  await friend.locator('dialog').getByText('friend@example.org').waitFor()
  await friend.getByLabel('出发前提醒').selectOption('3')
  await button(friend, '保存提醒').click()
  await friend.getByText('提醒设置已保存。').waitFor()
  await button(friend, '关闭窗口').click()
  const sharedWrite = friend.waitForResponse(
    (r) => r.request().method() === 'PUT' && r.url().includes('shared_'),
  )
  await button(friend, '添加一天').click()
  assert.equal((await sharedWrite).status(), 200)
  // Both profiles must pick up each other's changes without reloading the application.
  await button(owner, '第 4 天').waitFor({ timeout: 18000 })
  await button(owner, '行程协作').click()
  const changeRole = owner.waitForResponse((r) => r.request().method() === 'PATCH')
  await owner.locator('.share-row select').selectOption('viewer')
  assert.equal((await changeRole).status(), 200)
  await friend
    .locator('.team-tag')
    .getByText(/仅查看/)
    .waitFor({ timeout: 18000 })
  assert.equal(await friend.locator('.stop-tools,.add-day,.cover-edit').count(), 0)
  await button(friend, '出行清单').click()
  assert.equal(await friend.locator('input[type=checkbox]').first().isDisabled(), true)
  assert.deepEqual(errors, [])
  console.log(
    'PASS: invitation from mock email → private signup → reminder → collaborative edit → role downgrade → read-only controls',
  )
} finally {
  await browser.close()
  await new Promise((done) => server.close(done))
  db.close()
  await rm(dataDir, { recursive: true, force: true })
}
