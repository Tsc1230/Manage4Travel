import { isDeepStrictEqual } from 'node:util'
import { propose } from './src/proposals.ts'
import { mapLinks } from './web-evidence.mjs'

const operations = {
  add: 'day position name address lat lng start end mode note',
  update: 'id start end mode note',
  move: 'id day position',
  remove: 'id',
  rename: 'name',
  extend: '',
  pack: 'name',
}
const string = { type: 'string' }
const tool = {
  name: 'preview_changes',
  description:
    '只预览，不保存。基于原行程按提交顺序模拟整批修改。重试时提交完整方案，空数组撤回。add 要求 day、name、准确的 lat/lng。update 仅改原 id 的时间、备注或交通。move 用 id 和目标 day。remove 用原 id。rename 和 pack 用 name。extend 追加一天。day 与 position 从 1 开始，移动先移出再定位，省略位置则追加。当地时间 HH:MM，可用空串清除。按警告纠错，保留用户未要求删除的地点。',
  inputSchema: {
    type: 'object',
    properties: {
      changes: {
        type: 'array',
        maxItems: 24,
        items: {
          type: 'object',
          properties: {
            op: { type: 'string', enum: Object.keys(operations) },
            id: string,
            day: { type: 'integer', minimum: 1, maximum: 60 },
            position: { type: 'integer', minimum: 1 },
            name: string,
            address: string,
            lat: { type: 'number' },
            lng: { type: 'number' },
            start: string,
            end: string,
            note: string,
            mode: { type: 'string', enum: ['walk', 'bike', 'car', 'train'] },
          },
          required: ['op'],
          additionalProperties: false,
        },
      },
    },
    required: ['changes'],
    additionalProperties: false,
  },
}

function dayNumber(raw) {
  if (/^\d+$/.test(raw)) return Number(raw)
  const digits = '零一二三四五六七八九'
  const [tens, units] = raw.replaceAll('两', '二').split('十')
  if (units === undefined) return digits.indexOf(tens)
  return (tens ? digits.indexOf(tens) : 1) * 10 + digits.indexOf(units)
}

// The selected tab is a hint. Only enforce a day when the request names
// one unambiguous day. Multi-day plans and deliberate moves remain possible.
function dayScope(message = '') {
  const text = mapLinks(message.normalize('NFKC'), () => ' ')
  const matches = text.matchAll(/第\s*([0-9一二三四五六七八九十两]+)\s*[天日]|\bd(?:ay)?\s*([1-9]\d?)\b/gi)
  const days = new Set(Array.from(matches, ([, zh, en]) => dayNumber(zh || en)))
  const [day] = days
  if (
    days.size !== 1 ||
    day < 1 ||
    day > 60 ||
    /跨天|每天|各天|前一天|后一天|次日|隔天|所有天|[天日]\s*(?:起|之后|开始|之前|到最后)/.test(text)
  )
    return
  const only = /(?:只|仅)(?:改|调整|更新|修改|替换|限|动)|其[他它].{0,5}(?:不动|不变|保留)|\bonly\b/i.test(text)
  return { day, only, move: !only && /移动|挪|移到|移至|换到|改到|调到|提前到|推迟到|\bmove\b/i.test(text) }
}

function outsideScope(trip, changes, { day, only, move }) {
  const dates = new Map(trip.days.flatMap((d, i) => d.stops.map((s) => [s.id, i + 1])))
  let length = trip.days.length
  return changes.some((item) => {
    if (item.op === 'extend') return ++length > day
    if (item.op === 'pack' || item.op === 'rename') return only
    if (item.day !== undefined && item.day !== day) return true
    if (item.op === 'move' && move) {
      dates.set(item.id, item.day)
      return false
    }
    return item.id !== undefined && dates.get(item.id) !== day
  })
}

const norm = (value) => value.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
function duplicate(a, b) {
  return (
    a !== b &&
    Math.abs(a.lat - b.lat) < 0.0001 &&
    Math.abs(a.lng - b.lng) < 0.0001 &&
    norm(a.name) === norm(b.name) &&
    (a.start || '') === (b.start || '') &&
    (a.end || '') === (b.end || '')
  )
}

const reject = (error) => ({ ok: false, saved: false, error })
const limit = (s) => s.slice(0, 200).toWellFormed()
const skipped = (result) => (result.skippedCount ? result.warnings[0] : undefined)

// Each turn owns its draft. The UI replays the same operations with the
// same engine on confirmation. The caller binds the trip and the user's role.
export function createDraftTool({ context, trip, validate }) {
  const original = { ...trip, checklist: trip.checklist ?? [] }
  const scope = dayScope(context.message)
  let last = []
  function run(args) {
    const raw = args?.changes
    if (!Array.isArray(raw) || raw.length > 24) return reject('请提交 changes 数组，每次最多 24 项。')
    if (Object.keys(args).some((key) => key !== 'changes'))
      return reject('请只提交 changes，当前行程由漫途指定。')
    for (const [index, item] of raw.entries()) {
      if (typeof item?.op !== 'string' || !Object.hasOwn(operations, item.op))
        return reject('第 ' + (index + 1) + ' 项操作类型无效。')
      const fields = operations[item.op].split(' ')
      if (Object.keys(item).some((k) => k !== 'op' && item[k] != null && !fields.includes(k)))
        return reject(
          '第 ' +
            (index + 1) +
            ' 项 ' +
            item.op +
            (fields[0] ? ' 只接受 ' + fields.join('、') : ' 无需其他字段'),
        )
    }
    let changes
    try {
      changes = validate(raw)
    } catch {
      const problem = skipped(propose(original, raw))
      return reject(problem ? limit(problem) : '请核对原始地点编号、天数、位置和时间后重新提交整份预览。')
    }
    if (scope && outsideScope(original, changes, scope))
      return reject('用户指定了第 ' + scope.day + ' 天，请只安排该天的地点，不要改动其他日期。')
    const result = propose(original, changes)
    const problem = skipped(result)
    if (problem) return reject(limit(problem))
    const days = []
    for (const [i, { stops }] of result.trip.days.entries()) {
      const before = original.days[i]?.stops
      if (isDeepStrictEqual(before, stops)) continue
      days.push(i + 1)
      const ids = new Set(before?.map((s) => s.id))
      for (const stop of stops) {
        if (!ids.has(stop.id) && stops.some((other) => duplicate(stop, other)))
          return reject('第 ' + (i + 1) + ' 天已有相同时间的「' + limit(stop.name) + '」，请去重或更新原地点。')
      }
    }
    const packed = result.trip.checklist.length - original.checklist.length
    const changed = days.length || packed || result.trip.title !== original.title
    last = changed ? structuredClone(changes) : []
    return {
      ok: true,
      saved: false,
      days,
      counts: {
        edits: changed ? result.summary.length : 0,
        packed,
        newDays: result.trip.days.length - original.days.length,
      },
      summary: changed ? result.summary.map(limit) : [],
      warnings: result.warnings.slice(0, 12).map(limit),
    }
  }
  return { tool, run, draft: () => structuredClone(last) }
}
