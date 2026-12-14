import { chromium } from 'playwright-core'

export function validQuery(q) {
  return (
    !!q &&
    typeof q.id === 'string' &&
    /^\d{1,24}$/.test(q.id) &&
    typeof q.packageName === 'string' &&
    q.packageName.length <= 120 &&
    !/[\x00-\x1f\x7f]/u.test(q.packageName) &&
    Object.keys(q).every((key) => key === 'id' || key === 'packageName')
  )
}

const compact = (value) =>
  value
    .normalize('NFKC')
    .replace(/[\s·:()]/gu, '')
    .toLowerCase()
const line = (value) =>
  value
    .replace(/[\s\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/ +/g, ' ')
    .trim()
const product = (id) => 'https://h5.m.fliggy.hk/app/trip/rx-travel-detail/pages/index?id=' + id
const cards = 'div[class*="td-route-shelf-"][class*="__packages-item"]:visible'

export function selectPackage(labels, keyword) {
  if (labels.length === 0 || labels.length > 60) throw new Error('package list unavailable')
  const choices = labels.map((raw, index) => {
    const label = line(raw)
    const match = /^套餐\s*(\d{1,3})\s*[:：]?\s*(.+)$/u.exec(label)
    if (!match || label.length > 150) throw new Error('invalid package label')
    return { index, label, number: match[1], name: match[2] }
  })
  if (new Set(choices.map((c) => c.number)).size !== choices.length) throw new Error('ambiguous package list')
  const key = compact(keyword)
  const number = /^(?:套餐)?(\d{1,3})$/.exec(key)
  const exact = choices.filter((c) =>
    number ? c.number === number[1] : [compact(c.label), compact(c.name)].includes(key),
  )
  const matches = exact.length || number || !key ? exact : choices.filter((c) => compact(c.label).includes(key))
  return { choices, selected: matches.length === 1 ? matches[0] : null }
}

export function allowedRequest(request, id) {
  if (request.method() !== 'GET') return false
  const url = new URL(request.url())
  if (url.username || url.password || url.protocol !== 'https:' || url.port) return false
  const type = request.resourceType()
  if (type === 'document') return url.href === product(id)
  if (type === 'script' || type === 'stylesheet') return url.hostname === 'g.alicdn.com'
  return type === 'xhr' && url.hostname === 'acs-m.fliggy.hk'
}

async function constrain(context, id) {
  await context.routeWebSocket('**/*', (socket) => socket.close())
  await context.route('**/*', async (route) => {
    if (!allowedRequest(route.request(), id)) return route.abort().catch(() => {})
    let res
    try {
      // Do not follow redirects. Chromium's DNS is disabled separately.
      res = await route.fetch({ maxRedirects: 0, timeout: 11000 })
      if (!res.ok()) await route.abort()
      else await route.fulfill({ response: res })
    } catch {
      await route.abort().catch(() => {})
    } finally {
      await res?.dispose().catch(() => {})
    }
  })
}

export function itinerary(summary, days, selected) {
  const s = summary.split('\n').map(line).filter(Boolean)
  if (
    !new RegExp('^套餐\\s*' + selected.number + '\\s*[·.・]\\s*行程包含$').test(s[0]) ||
    !days.length ||
    days.length > 30
  )
    throw new Error('package not confirmed')
  // Read only compact logistics and day headings. The marketing highlight list
  // can be in a different order and the rest of the page contains reviews.
  const summaryLines = s
    .slice(1)
    .filter(
      (t) =>
        t.length <= 90 &&
        /^(?:\d+个景点|[，,]?共玩|上门接|自行前往|自行返回|指定地点|商务车|旅游巴士|最多\d+人)/u.test(t),
    )
  const items = days.map(({ header, stops, details }, index) => {
    if (!header || !new RegExp('^第\\s*' + (index + 1) + '\\s*天').test(header) || header.length > 650)
      throw new Error('day not confirmed')
    const head = line(header)
    const path = stops.map(line).filter((t) => t.length <= 90 && t)
    const route = head.replace(/^第\s*\d+\s*天/, '').trim() || path.join(' → ')
    if (!route) throw new Error('no route data')
    const info = details
      .map(line)
      .filter(
        (t) =>
          t.length <= 130 && /^(?:集合地址|集合时间|散团地点|散团时间|下车地点|返程方式|详情)[：:]/u.test(t),
      )
    return ['第' + (index + 1) + '天 ' + route, ...info].join('\n')
  })
  const text = [selected.label, ...summaryLines, ...items].join('\n')
  if (text.length > 6000) throw new Error('itinerary too long')
  return text
}

export async function readPackage(query, signal) {
  if (!validQuery(query)) throw new Error('invalid query')
  signal.throwIfAborted()
  const { id, packageName } = query
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    headless: true,
    timeout: 8000,
    args: [
      '--disable-background-networking',
      '--disable-extensions',
      '--disable-webgl',
      '--disable-sync',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--renderer-process-limit=2',
    ],
  })
  const close = () => browser.close().catch(() => {})
  signal.addEventListener('abort', close, { once: true })
  try {
    signal.throwIfAborted()
    const context = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 1000 },
      serviceWorkers: 'block',
      acceptDownloads: false,
      permissions: [],
    })
    await constrain(context, id)
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const result = await page.goto(product(id), { waitUntil: 'domcontentloaded', timeout: 15000 })
    if (!result?.ok()) throw new Error('product unavailable')
    await page.getByText('套餐', { exact: true }).first().click()
    const options = page.locator(cards)
    await options.first().waitFor()
    const { choices, selected } = selectPackage(await options.allInnerTexts(), packageName)
    const title = line(await page.locator('.td-normal-title__title:visible').first().innerText()).slice(0, 220)
    if (!title) throw new Error('no product title')
    if (!selected)
      return {
        id,
        title,
        packageName: '',
        verified: false,
        text:
          '仅获取到套餐列表，请核对要选择的套餐。\n' +
          choices
            .map((c) => c.label)
            .join('\n')
            .slice(0, 5000),
      }
    const target = options.nth(selected.index)
    if (line(await target.innerText()) !== selected.label) throw new Error('label changed')
    await target.click()
    const heading = new RegExp('^套餐\\s*' + selected.number + '\\s*[·.・]\\s*行程包含$')
    await page.locator('.td-ctitle-txt:visible').filter({ hasText: heading }).first().waitFor()
    const root = page.locator('.td-main-screen:visible').first()
    await root.locator('.td-route-iplan__lhead-content:visible').first().waitFor()
    const snapshot = await root.evaluate((el) => {
      const summary = el.querySelector('.td-ctitle-txt')?.closest('.theme-box')?.innerText || ''
      const texts = (node, selector) =>
        Array.from(node.querySelectorAll(selector)).map((t) => t.innerText || '')
      const days = Array.from(el.querySelectorAll('.td-route-iplan__detail'))
        .filter((d) => d.getClientRects().length > 0)
        .map((d) => ({
          header: d.querySelector('.td-route-iplan__lhead-content')?.innerText || '',
          stops: texts(d, '.td-route-iplan__dtitle-txt'),
          details: texts(d, '.fdmod-rtext__t'),
        }))
      return { summary, days }
    })
    // The page adds its own client-side tracking query on selection.
    const current = new URL(page.url())
    const targetUrl = new URL(product(id))
    if (
      current.origin !== targetUrl.origin ||
      current.pathname !== targetUrl.pathname ||
      current.searchParams.get('id') !== id ||
      current.searchParams.getAll('id').length !== 1
    )
      throw new Error('product changed')
    return {
      id,
      title,
      verified: true,
      packageName: selected.label,
      text: itinerary(snapshot.summary, snapshot.days, selected),
    }
  } finally {
    signal.removeEventListener('abort', close)
    await close()
  }
}
