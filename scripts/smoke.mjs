// Run with "node scripts/smoke.mjs" while Vite and the local API are running.
// Creates a throwaway account. Use a test DATA_DIR and leave INVITE_CODE unset.
// Only the map background and AI responses are faked. Search uses built-in city/POI data.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const baseURL = 'http://127.0.0.1:5173'
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const username = 'smoke-' + randomUUID().slice(0, 10)
const password = randomUUID()
const changedPassword = randomUUID()
const item = '旅行充电宝'
const testName = '西湖周末游'
const problems = []
let guideCalls = 0
let page
const dialog = () => page.getByRole('dialog')
const button = (name, root = page) => root.getByRole('button', { name, exact: true })
const click = (name, root) => button(name, root).click()
const close = () => click('关闭窗口', dialog())
const title = (name) => page.locator('h1').getByText(name, { exact: true }).waitFor()
const stop = (name) => page.locator('.stop-name').getByText(name, { exact: true })
const synced = () => page.locator('.saved').getByText('已同步').waitFor()

async function start(mobile = false) {
  const viewport = mobile ? { width: 375, height: 812 } : { width: 1440, height: 900 }
  page = await browser.newPage({
    baseURL,
    viewport,
    isMobile: mobile,
    hasTouch: mobile,
    locale: 'zh-CN',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(7500)
  page.on('pageerror', (error) => problems.push(error.message))
  page.on('response', (res) => {
    if (res.url().startsWith(baseURL + '/api/') && res.status() >= 400) {
      problems.push(res.status() + ' ' + new URL(res.url()).pathname)
    }
  })
  await page.route('**/api/agent', (route) => {
    const { kind } = route.request().postDataJSON()
    if (kind === 'guide') {
      guideCalls++
      return route.fulfill({
        json: {
          text: '预留步行时间 [1]',
          createdAt: Date.now(),
          sources: [{ title: '测试来源', url: 'https://example.org/test' }],
        },
      })
    }
    return route.fulfill({ json: { reply: '建议增加一天。', changes: [{ op: 'extend' }] } })
  })
  // Retain the actual projection, markers, controls and click handling without fetching public tiles.
  await page.route('https://tiles.openfreemap.org/**', (route) => {
    const headers = { 'Access-Control-Allow-Origin': '*' }
    const tiles = ['https://tiles.openfreemap.org/test/{z}/{x}/{y}.pbf']
    return new URL(route.request().url()).pathname === '/planet'
      ? route.fulfill({ headers, json: { tilejson: '3.0.0', tiles, maxzoom: 14 } })
      : route.fulfill({ headers, contentType: 'application/x-protobuf', body: Buffer.alloc(0) })
  })
  await page.route('https://tile.openstreetmap.org/**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"/>',
    }),
  )
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.locator('.topbar').waitFor()
}

async function search(root, name) {
  await root.locator('.search-field input').fill(name)
  await root.locator('.result b').getByText(name, { exact: true }).click()
}

async function create(name, city) {
  await page.locator('.new-trip').click()
  await dialog().getByLabel('旅行名称').fill(name)
  await search(dialog(), city)
  await click('创建旅行', dialog())
  await title(name)
}

async function credentials(register, secret) {
  await page.locator('.account').click()
  if (register) await click('注册', dialog())
  await dialog().locator('[name=username]').fill(username)
  await dialog().locator('[name=password]').fill(secret)
  await dialog().locator('.btn.primary').click()
}

async function layout() {
  const overflows = await page
    .locator('body, .topbar, .dialog-body, .timeline, .map')
    .evaluateAll((els) =>
      els.filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map((el) => el.className),
    )
  assert.deepEqual(overflows, [], 'Unexpected horizontal overflow: ' + overflows.join(', '))
}

try {
  await start()
  await title('京都春日漫游')
  await layout()
  await stop('清水寺').click()
  await page.locator('.place-info').getByText('清水寺').waitFor()
  await page.locator('.pin.hot .drop').waitFor()
  await click('查看完整行程')
  await create('东京短途', '东京')
  await create(testName, '杭州')
  await click('添加地点')
  await search(dialog(), '西湖')
  await dialog().locator('input[type=time]').first().fill('09:30')
  await dialog().locator('textarea').fill('沿湖慢走')
  await click('添加地点', dialog())
  await stop('西湖').waitFor()
  await page.locator('.pin[aria-label="查看西湖"] .drop').click()
  await page.locator('.place-info').getByText('西湖').waitFor()
  await click('地图选点')
  const map = page.locator('.map-container')
  const { width, height } = await map.boundingBox()
  await map.click({ position: { x: width * 0.32, y: height * 0.38 } })
  await click('加入行程')
  await dialog().getByLabel('地点名称').fill('湖边茶馆')
  await click('添加地点', dialog())
  await page.locator('.route-summary').getByText('2 个地点').waitFor()
  await click('湖边茶馆更多操作')
  await click('编辑地点')
  await dialog().getByLabel('行程日期').selectOption('1')
  await dialog().getByLabel('地点名称').fill('茶馆集合')
  await click('保存修改', dialog())
  await stop('茶馆集合').waitFor()
  assert.equal(await page.locator('.tabs .active').textContent(), '第 2 天')
  assert.equal(await page.locator('.pin').count(), 1)
  console.log('PASS guest trips, search, synchronized map, coordinate picking, editing and moving stops')

  await click('出行清单')
  await dialog().getByPlaceholder('添加要带的物品').fill(item)
  await click('添加', dialog())
  await dialog().getByLabel(item).check()
  await close()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await title(testName)
  await stop('西湖').waitFor()
  await click('出行清单')
  assert.ok(await dialog().getByLabel(item).isChecked())
  await close()
  await click('导出行程')
  const preview = await dialog().locator('pre').textContent()
  for (const text of ['09:30', '沿湖慢走', '茶馆集合', item]) assert.ok(preview.includes(text), text)
  await close()
  await click('我的旅行')
  assert.equal(await dialog().locator('.lib-row').count(), 2)
  await close()
  console.log('PASS checklist, guest persistence after reload and text export')

  await credentials(true, password)
  await click('导入 2 份行程', dialog())
  await dialog().locator('.lib-row').getByText(testName, { exact: true }).click()
  await synced()
  await click('搜索攻略')
  await dialog().locator('.guide-text').getByText('预留步行时间').waitFor()
  assert.equal(await dialog().locator('.source-link').getAttribute('href'), 'https://example.org/test')
  await close()
  await synced()
  await click('AI 旅行助手')
  await dialog().locator('textarea').fill('再加一天')
  await click('发送', dialog())
  await button('应用到行程', dialog()).waitFor()
  assert.equal(await page.locator('.tabs button').count(), 4)
  await click('应用到行程', dialog())
  assert.equal(await page.locator('.tabs button').count(), 5)
  await click('撤销本次调整', dialog())
  assert.equal(await page.locator('.tabs button').count(), 4)
  await close()
  await synced()
  await page.locator('.account').click()
  await dialog().locator('[name=current]').fill(password)
  await dialog().locator('[name=password]').fill(changedPassword)
  await click('修改密码', dialog())
  await dialog().waitFor({ state: 'hidden' })
  await page.locator('.account').click()
  await click('退出登录', dialog())
  await page.locator('.saved').getByText('已保存至本机').waitFor()
  assert.ok(await button('搜索攻略').isVisible(), 'Guest data must not include the account guide')
  await page.context().close()
  console.log(
    'PASS registration, import, mocked guide + AI preview/apply/undo, password change, logout separation',
  )

  await start(true)
  await layout()
  await credentials(false, changedPassword)
  await title(testName)
  await click('查看攻略')
  await dialog().locator('.guide-text').getByText('预留步行时间').waitFor()
  assert.equal(guideCalls, 1, 'Guide should survive cross-device login')
  await layout()
  await close()
  await click('第 2 天')
  await stop('茶馆集合').click()
  await page.locator('.place-info').getByText('茶馆集合').waitFor()
  await layout()
  await click('行程')
  await click('我的旅行')
  await layout()
  await dialog().locator('.lib-row').getByText('东京短途', { exact: true }).click()
  await title('东京短途')
  await page.locator('.account').click()
  await click('退出登录', dialog())
  await title('京都春日漫游')
  assert.deepEqual(problems, [])
  console.log('PASS mobile login, persisted cloud trips + guide, mobile map, logout to clean guest')
} catch (error) {
  console.error('API or page errors:', problems)
  if (page && !page.isClosed()) console.error('Active dialog:', await dialog().allTextContents())
  throw error
} finally {
  await browser.close()
}
