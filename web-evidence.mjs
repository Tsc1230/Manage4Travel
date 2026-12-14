// These URLs are for hosted web search and user-visible citations only.
// Never fetch an arbitrary URL from the application server.
const tracking = /^(?:utm_.*|fbclid|gclid|msclkid|spm|igshid|ref_src|mc_cid|mc_eid)$/i
const fliggyDetail = '/app/trip/rx-travel-detail/pages/index'

export function isFliggyDetail(url) {
  return (
    ['h5.m.fliggy.hk', 'h5.m.fliggy.com'].includes(url.hostname) &&
    url.pathname.replace(/\/$/, '') === fliggyDetail
  )
}

// The product is identified by its numeric ID. Drop the app/share envelope
// without looking for particular field names or inspecting their contents.
function productLink(url) {
  if (!isFliggyDetail(url)) return
  const ids = url.searchParams.getAll('id')
  if (ids.length !== 1 || !/^\d{1,24}$/.test(ids[0])) return
  const product = new URL(fliggyDetail, url.origin)
  product.searchParams.set('id', ids[0])
  for (const key of ['skuId', 'packageId']) {
    const value = url.searchParams.get(key)
    if (value && /^\d{1,24}$/.test(value)) product.searchParams.set(key, value)
  }
  return product.href
}

export function safeUrl(value) {
  // Pasting a Markdown link may escape query separators or underscores.
  if (typeof value === 'string') value = value.replace(/\\([&_])/g, '$1')
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    !/^https?:\/\/[^/]/i.test(value) ||
    /[\s\\\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value) ||
    !URL.canParse(value)
  )
    return
  const url = new URL(value)
  const host = url.hostname.replace(/\.$/, '')
  if (
    url.username ||
    url.password ||
    url.port ||
    !host.includes('.') ||
    host.length > 253 ||
    !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
    /\.(?:\d+|localhost|local|internal|lan|intranet|home|arpa|onion)$/i.test(host)
  )
    return
  url.hostname = host
  const product = productLink(url)
  if (product) return product
  for (const key of [...url.searchParams.keys()]) if (tracking.test(key)) url.searchParams.delete(key)
  if (url.href.length <= 2048) return url.href
}

// Only used for long-lived records and shared guides, never to gate a lookup.
const sensitive =
  /(?:token|password|passwd|secret|authorization|credentials?|signature|session|cookie|apikey|accesskey|privatekey|^auth|^(?:pwd|key|sid|sig|jwt|otp|code|csrf|ticket|bearer)$)/i
export function retainedUrl(value) {
  const href = safeUrl(value)
  if (!href) return
  let decoded = href
  for (let pass = 0; pass <= 2; pass++) {
    for (const [, name] of decoded.matchAll(/[?&#;]([^?&#;=]*)=/g)) {
      if (sensitive.test(name.normalize('NFKC').replace(/[^a-z0-9]/gi, ''))) return
    }
    if (pass === 2 || !/%[a-f0-9]{2}/i.test(decoded)) break
    try {
      decoded = decodeURIComponent(decoded)
    } catch {
      return
    }
  }
  if (/(?:^|[\/=])(?:sk-[a-z0-9_-]{16,}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)/i.test(decoded)) return
  return href
}

const rawLink = /https?:\/\/(?:(?!\]\(https?:\/\/)[^\s<>"'`，。！？；：、【】（）《》“”‘’\ue200-\ue202])+/giu
function trimLink(value) {
  // Separate trailing Chinese prose but preserve path or query components in Chinese.
  let link = value
    .replace(/(?<=[a-z0-9_#-])\p{Script=Han}[^/?&=]*$/iu, '')
    .replace(/(?:请帮我|帮我|帮忙|请问|整理成|提取一下|安排到)[\p{Script=Han}0-9]*$/u, '')
    .replace(/[.,;!?*]+$/, '')
  for (const [open, close] of [
    ['(', ')'],
    ['[', ']'],
  ]) {
    let extra = link.split(close).length - link.split(open).length
    while (extra-- > 0 && link.endsWith(close)) link = link.slice(0, -1)
  }
  return link
}

export function extractLinks(text) {
  if (typeof text !== 'string') return []
  return [...text.matchAll(rawLink)].map(([raw]) => trimLink(raw))
}

// Rewrite matches once, by position. One URL may be a prefix of another,
// or contain a literal "$&" that must never be expanded as a replacement.
export function mapLinks(text, visit) {
  return text.replace(rawLink, (raw) => {
    const link = trimLink(raw)
    return visit(link) + raw.slice(link.length)
  })
}

export function prepareChatMessage(text) {
  return mapLinks(text, (link) => {
    const url = safeUrl(link)
    return url && isFliggyDetail(new URL(url)) ? url : link
  })
}

function annotations(response) {
  const parts = []
  for (const item of Array.isArray(response?.output) ? response.output : []) {
    if (
      item?.type !== 'message' ||
      (item.role && item.role !== 'assistant') ||
      item.phase === 'commentary' ||
      !Array.isArray(item.content)
    )
      continue
    for (const part of item.content) {
      if (!Array.isArray(part?.annotations)) continue
      for (const entry of part.annotations) {
        if (entry?.type !== 'url_citation') continue
        const a = entry.url_citation ?? entry
        const url = safeUrl(a.url)
        if (url) parts.push({ url, title: a.title, text: part.text, start: a.start_index, end: a.end_index })
      }
    }
  }
  return parts
}

// Keep annotation offsets local. They are not part of the returned API payload.
const spans = new WeakMap()
export function collectEvidence(response) {
  const sources = [],
    opened = [],
    cited = []
  let searched = false
  function add({ url, title }, list) {
    if (!url) return
    if (list.length < 10 && !list.includes(url)) list.push(url)
    if (sources.length >= 10 || sources.some((s) => s.url === url)) return
    const label =
      typeof title === 'string'
        ? title
            .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
            .trim()
            .slice(0, 150)
            .toWellFormed()
        : ''
    sources.push({ url, title: label || new URL(url).hostname })
  }
  const citations = annotations(response)
  spans.set(sources, citations)
  for (const citation of citations) add(citation, cited)
  // A search hit, including action.sources, is not evidence of having read a page.
  for (const item of Array.isArray(response?.output) ? response.output : []) {
    if (item?.type !== 'web_search_call' || item.status !== 'completed') continue
    const action = item.action
    if (action?.type === 'search') searched = true
    if (action?.type === 'open_page') add({ url: safeUrl(action.url), title: action.title }, opened)
  }
  return { sources, opened, searched, cited }
}

function annotate(text, citations, marker) {
  const edits = new Map()
  for (const { url, text: raw, start, end } of citations) {
    const ref = marker(url)
    if (
      !ref ||
      typeof raw !== 'string' ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end > raw.length
    )
      continue
    const fragment = raw.slice(start, end)
    const opaque = /^\ue200[^\ue201]*\ue201$/.test(fragment)
    const isMarker =
      opaque || /^(?:\[\d+\]|\(?\[[^\n]*\]\(https?:\/\/[^\n]*\)\)?|https?:\/\/\S+)$/i.test(fragment)
    // A structured JSON reply is only part of the annotated text. Use offsets
    // directly only for whole messages; unique marker spans survive JSON parsing.
    const offset =
      raw === text
        ? start
        : isMarker && text.indexOf(fragment) === text.lastIndexOf(fragment)
          ? text.indexOf(fragment)
          : -1
    if (offset < 0) continue
    const to = offset + fragment.length
    const edit = edits.get(to) || { from: to, refs: new Set() }
    if (isMarker) edit.from = offset
    edit.refs.add(ref)
    edits.set(to, edit)
  }
  for (const [to, { from, refs }] of [...edits].sort(([a], [b]) => b - a))
    text = text.slice(0, from) + [...refs].join('') + text.slice(to)
  return text
}

export function cleanCitations(text, sources = [], response) {
  if (typeof text !== 'string') return ''
  const marker = (value) => {
    const url = safeUrl(value)
    const i = url ? sources.findIndex((s) => s.url === url) : -1
    return i >= 0 ? '[' + (i + 1) + ']' : ''
  }
  return annotate(text, response ? annotations(response) : (spans.get(sources) ?? []), marker)
    .replace(/\ue200[^\ue201]*\ue201/g, '')
    .replace(
      /\[([^\]\n]{0,300})\]\(([^)\n]{0,2048})\)/g,
      (_, label, url) => marker(url) || (/^\d+$/.test(label) ? '' : label),
    )
    .replace(rawLink, (raw) => {
      const link = trimLink(raw)
      return marker(link) + raw.slice(link.length)
    })
    .replace(/\[(\d+)\]/g, (ref, n) => (Number(n) > 0 && Number(n) <= sources.length ? ref : ''))
    .replace(/\((\[\d+\])\)/g, '$1')
    .replace(/(\[\d+\])(?:\s*\1)+/g, '$1')
    .trim()
}
