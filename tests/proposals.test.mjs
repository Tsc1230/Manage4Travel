import assert from 'node:assert/strict'
import test from 'node:test'
import { propose, proposeImages } from '../src/proposals.ts'

const place = { name: '京都', address: '日本', lat: 35.01, lng: 135.76 }
const stop = (id, name, start, end) => ({ ...place, id, name, start, end, note: '原备注', mode: 'walk' })
const trip = {
  id: 'kyoto',
  title: '京都漫步',
  updatedAt: 0,
  cover: 'spring',
  start: '2027-04-03',
  destination: place,
  checklist: [{ id: 'one', text: '护照', done: true }],
  days: [
    { stops: [stop('a', '清水寺', '09:00', '10:00'), stop('b', '八坂神社', '11:00', '12:00')] },
    { stops: [stop('c', '金阁寺', '09:30', '10:30')] },
  ],
}
const add = { op: 'add', day: 1, name: '京都塔', lat: 34.9875, lng: 135.7593 }

test('顺序预览六类操作，保证预览可重复且原行程不变', () => {
  const before = structuredClone(trip)
  const changes = [
    { op: 'rename', name: '秋日京都' },
    { op: 'extend' },
    { ...add, day: 3, note: '看夜景', start: '18:00', end: '20:00', id: 'a', photo: 'x' },
    { op: 'move', id: 'a', day: 3, position: 1 },
    { op: 'update', id: 'a', start: '10:00', end: '11:00', mode: 'train', note: '早午餐' },
    { op: 'remove', id: 'c' },
  ]
  const result = propose(trip, changes)
  assert.deepEqual(result, propose(trip, changes))
  assert.deepEqual(trip, before)
  assert.equal(result.day, 2)
  assert.equal(result.summary.length, 6)
  assert.deepEqual(result.warnings, [])
  const { days } = result.trip
  assert.equal(result.trip.title, '秋日京都')
  assert.equal(days[0].stops[0].id, 'b')
  assert.equal(days[1].stops.length, 0)
  assert.equal(days[2].stops[0].mode, 'train')
  assert.equal(days[2].stops[0].note, '早午餐')
  assert.equal(days[2].stops[1].name, '京都塔')
  assert.notEqual(days[2].stops[1].id, 'a')
  assert.equal(days[2].stops[1].photo, undefined)
  assert.match(result.summary[4], /清水寺.*10:00–11:00.*早午餐/)
  result.trip.checklist[0].done = false
  assert.deepEqual(trip, before)
})

test('移动位置按移出后的列表计算，失败的移动不会丢失地点', () => {
  const result = propose(trip, [
    { op: 'move', id: 'a', day: 1, position: 3 },
    { op: 'move', id: 'a', day: 1, position: 2 },
    { op: 'move', id: 'b', day: 2 },
  ])
  assert.equal(result.warnings.length, 1)
  assert.equal(result.summary.length, 2)
  assert.deepEqual(
    result.trip.days.map((d) => d.stops.map((s) => s.id)),
    [['a'], ['c', 'b']],
  )
})

test('无效格式、字段、编号和时间均不可修改行程', () => {
  const changes = [
    null,
    { op: '???' },
    { op: 'rename', name: ' ' },
    { ...add, lat: 91 },
    { ...add, lng: -181 },
    { ...add, lat: NaN },
    { ...add, lng: null },
    { ...add, name: '' },
    { ...add, day: 0 },
    { ...add, day: 3 },
    { ...add, position: 1.5 },
    { op: 'remove' },
    { op: 'update', id: 'missing', note: '无效' },
    { op: 'update', id: 'a', start: '10:30' },
    { op: 'update', id: 'a', end: '09:00' },
    { op: 'update', id: 'a', start: '9:00' },
    { op: 'update', id: 'a', end: '24:00' },
    { op: 'update', id: 'a', mode: 'plane' },
    { op: 'update', id: 'a', note: ['a'] },
  ]
  const result = propose(trip, changes)
  assert.deepEqual(result.trip, trip)
  assert.equal(result.warnings.length, changes.length)
  assert.deepEqual(result.summary, [])
})

test('仅对最终重叠的时间发出一次提示，主动清空备注或时间可生效', () => {
  const change = { op: 'update', id: 'a', end: '11:10' }
  const warning = propose(trip, [change, { op: 'update', id: 'b', start: '10:30' }])
  assert.equal(warning.warnings.length, 1)
  assert.match(warning.warnings[0], /清水寺.*八坂神社.*重叠/)
  const clean = propose(trip, [change, { op: 'update', id: 'b', start: '11:10', note: '' }])
  assert.equal(clean.warnings.length, 0)
  assert.equal(clean.trip.days[0].stops[1].note, '')
  const blank = propose(trip, [{ op: 'update', id: 'c', start: '', end: '' }])
  assert.equal(blank.day, 1)
  assert.equal(blank.trip.days[1].stops[0].end, '')
  assert.equal(blank.trip.days[1].stops[0].note, '原备注')
})

test('达到天数和建议上限时不再扩展，空操作不影响其他有效建议', () => {
  const full = { ...trip, days: Array.from({ length: 60 }, () => ({ stops: [] })) }
  assert.equal(propose(full, [{ op: 'extend' }]).trip.days.length, 60)
  assert.deepEqual(propose(trip, Array(25).fill(add)).trip, trip)
  const result = propose(trip, [
    { op: 'rename', name: trip.title },
    { op: 'move', day: 1, id: 'a', position: 1 },
    { op: 'update', id: 'a', mode: 'walk' },
    { ...add, day: 2 },
    { ...add, day: 2 },
  ])
  assert.equal(result.summary.length, 2)
  assert.equal(result.day, 1)
  const [first, second] = result.trip.days[1].stops.slice(1)
  assert.notEqual(first.id, second.id)
  assert.equal(first.start, '')
  assert.equal(first.mode, 'walk')
})
test('AI 清单建议去重并保留已勾选的物品', () => {
  const result = propose(trip, [
    { op: 'pack', name: '护照' },
    { op: 'pack', name: '雨衣' },
    { op: 'pack', name: '雨 衣' },
  ])
  assert.equal(result.summary.length, 1)
  assert.deepEqual(
    result.trip.checklist.map((c) => [c.text, c.done]),
    [
      ['护照', true],
      ['雨衣', false],
    ],
  )
  assert.equal(trip.checklist.length, 1)
})

test('图片导入可以逐站跳过，保留原有日期和景点，去掉未选的末尾天数', () => {
  const stops = [
    { ...add, position: 1 },
    { ...add, name: '东寺', day: 3 },
    { ...add, day: 4, name: '银阁寺' },
  ]
  const result = proposeImages(trip, stops, [2])
  assert.equal(result.trip.days.length, 3)
  assert.equal(result.day, 0)
  assert.deepEqual(
    result.trip.days[0].stops.map((s) => s.name),
    ['清水寺', '八坂神社', '京都塔'],
  )
  assert.equal(result.trip.days[2].stops[0].name, '东寺')
  assert.equal(proposeImages(trip, stops, [0, 1]).day, 3)
  assert.deepEqual(proposeImages(trip, stops, [0, 1, 2]).trip, trip)
})
