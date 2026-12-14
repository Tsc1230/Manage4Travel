import assert from 'node:assert/strict'
import test from 'node:test'
import { createDraftTool } from '../trip-draft.mjs'
import { propose } from '../src/proposals.ts'

const stop = (id, name, lat, lng, start = '', end = '') => ({
  id,
  name,
  lat,
  lng,
  start,
  end,
  address: '',
  mode: 'walk',
  note: '私人备注',
  guide: { text: '私人攻略' },
})
const trip = {
  id: 'PRIVATE',
  title: '京都三日',
  updatedAt: 40,
  version: 8,
  cover: '私人封面',
  checklist: [{ id: 'p', text: '护照', done: true }],
  days: [
    { stops: [stop('a', '京都站', 34.985, 135.758)] },
    { stops: [stop('b', '京都塔', 34.987, 135.759)] },
    { stops: [stop('c', '清水寺', 34.995, 135.785), stop('d', '晚餐预订', 35.01, 135.77, '17:00', '18:00')] },
  ],
}
const add = { op: 'add', day: 3, position: 2, name: '八坂神社', lat: 35.004, lng: 135.778, mode: 'car' }
const setup = (message = '调整行程', options = {}) =>
  createDraftTool({
    trip,
    context: { currentDay: 1, message },
    validate: (changes) => changes,
    ...options,
  })
const check = (tool, ...changes) => tool.run({ changes })

test('同一预览引擎支持七种操作，清单去重，草案不写入也不返回原始资料', () => {
  const before = structuredClone(trip)
  const draft = setup()
  const changes = [
    { op: 'extend' },
    { op: 'rename', name: '京都慢行' },
    { op: 'pack', name: '护 照' },
    { op: 'pack', name: '雨衣' },
    { op: 'move', id: 'b', day: 4 },
    { op: 'update', id: 'b', note: '日落' },
    { op: 'remove', id: 'a' },
    add,
  ]
  assert.equal(draft.tool.name, 'preview_changes')
  assert.equal(draft.tool.inputSchema.properties.changes.items.properties.op.enum.length, 7)
  const result = check(draft, ...changes)
  assert.equal(result.ok, true)
  assert.equal(result.saved, false)
  assert.deepEqual(result.days, [1, 2, 3, 4])
  assert.deepEqual(result.counts, { newDays: 1, packed: 1, edits: 7 })
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|私人/)
  const replay = propose(trip, draft.draft())
  assert.deepEqual(result.summary, replay.summary)
  assert.deepEqual(replay.trip.days[3].stops[0].guide, trip.days[1].stops[0].guide)
  assert.deepEqual(trip, before)
})

test('按消息限定当天，不会因正在查看第 1 天、图片或分享链接而误改其他日期', () => {
  for (const message of [
    'https://example.org/?id=42第3天的行程是这里的套餐B，帮我更新',
    '只调整第三天，不改其他天',
    'D3 行程',
    'Day 3 changes only',
    '把第 ３ 天改成图里的路线',
  ]) {
    const draft = setup(message, { context: { currentDay: 1, message, imageMode: 'memory' } })
    for (const op of [
      { ...add, day: 1 },
      { op: 'update', id: 'a', note: '早到' },
      { op: 'remove', id: 'a' },
      { op: 'move', id: 'a', day: 3 },
      { op: 'move', id: 'c', day: 2 },
      { op: 'extend' },
    ]) {
      const result = check(draft, op)
      assert.equal(result.ok, false, message)
      assert.match(result.error, /第 3 天/)
    }
    assert.deepEqual(draft.draft(), [])
    assert.deepEqual(check(draft, { op: 'update', id: 'c', note: '按计划' }, add).days, [3])
  }
})

test('明确要求跨天移动、多天安排与扩展到新的一天可以预览', () => {
  const move = { op: 'move', id: 'b', day: 3 }
  assert.deepEqual(
    check(setup('把京都塔移到第3天'), move, { op: 'update', id: 'b', start: '10:00' }).days,
    [2, 3],
  )
  assert.equal(check(setup('把第2天的京都塔移到第3天'), move).ok, true)
  assert.equal(check(setup('更新第1天和第3天'), { op: 'remove', id: 'a' }, add).ok, true)
  assert.equal(check(setup('从第2天起重新安排行程'), add).ok, true)
  const single = { title: '旅行', days: [{ stops: [] }] }
  assert.equal(
    check(setup('安排第3天', { trip: single }), { op: 'extend' }, { op: 'extend' }, { ...add, position: 1 }).ok,
    true,
  )
})

test('重试以原始资料为准，时间冲突可纠正，失败不丢失上次有效预览，空数组可撤回', () => {
  const draft = setup()
  const overlap = { ...add, start: '16:30', end: '17:30' }
  const warning = check(draft, overlap)
  assert.equal(warning.ok, true)
  assert.match(warning.warnings[0], /重叠/)
  assert.equal(check(draft, { op: 'remove', id: 'd' }, { ...add, lat: 100 }).ok, false)
  const copy = draft.draft()
  copy.pop()
  assert.deepEqual(draft.draft(), [overlap])
  const corrected = { ...overlap, end: '17:00' }
  assert.deepEqual(check(draft, corrected).warnings, [])
  corrected.note = '后改的内容'
  assert.equal(draft.draft()[0].note, undefined)
  assert.deepEqual(check(draft).days, [])
  assert.deepEqual(draft.draft(), [])
  assert.equal(check(draft, { op: 'pack', name: '护照' }).counts.edits, 0)
  assert.equal(draft.draft().length, 0)
})

test('同日新增同地点同时间时反馈去重，保留其他天和回访场景', () => {
  const draft = setup()
  const another = { ...add, position: 1, day: 1 }
  const duplicate = { ...add, name: '八坂 神社' }
  assert.match(check(draft, add, duplicate).error, /去重/)
  assert.match(check(draft, { ...add, name: '清水寺', lat: 34.995, lng: 135.785 }).error, /去重/)
  assert.deepEqual(draft.draft(), [])
  assert.equal(check(draft, add, another, { ...add, start: '15:00' }).ok, true)
})

test('无效操作整批拒绝，校验失败不会泄露异常或保存未经校验的数据', () => {
  const tool = setup()
  assert.equal(tool.run({ tripId: 'other', changes: [add] }).ok, false)
  for (const changes of [
    null,
    [null],
    Array(25).fill(add),
    [{ op: '__proto__' }],
    [{ op: 'update', id: 'c', name: '不支持' }],
    [{ op: 'remove', id: 'unknown' }],
    [{ ...add, position: 10 }],
    [
      { op: 'rename', name: '新标题' },
      { ...add, start: '15:00', end: '14:30' },
    ],
  ]) {
    assert.equal(tool.run({ changes }).ok, false)
    assert.deepEqual(tool.draft(), [])
  }
  const bad = setup('', {
    validate() {
      throw new Error('PRIVATE')
    },
  })
  assert.doesNotMatch(check(bad, add).error, /PRIVATE/)
  assert.deepEqual(bad.draft(), [])
  const clean = setup('', { validate: () => [{ ...add, note: '清洗后' }] })
  assert.equal(check(clean, { ...add, note: 'PRIVATE' }).ok, true)
  assert.equal(clean.draft()[0].note, '清洗后')
})
