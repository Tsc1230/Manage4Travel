import type { Stop, Trip } from './model'

export type Change = {
  op: 'add' | 'update' | 'remove' | 'move' | 'rename' | 'extend' | 'pack'
  id?: string
  day?: number
  position?: number
  name?: string
  address?: string
  lat?: number
  lng?: number
  start?: string
  end?: string
  note?: string
  mode?: Stop['mode']
}

const modes = { walk: '步行', bike: '骑行', car: '驾车', train: '公共交通' }
const clock = /^([01]\d|2[0-3]):[0-5]\d$/
const location = (day: number, index: number) => `第 ${day + 1} 天第 ${index + 1} 站`

function text(value: string | undefined, field: string, max: number, required = false) {
  const raw = value ?? ''
  if (typeof raw !== 'string' || (required && !raw.trim())) throw new Error(`请填写${field}`)
  if (raw.trim().length > max) throw new Error(`${field}不能超过 ${max} 个字符`)
  return raw.trim()
}

function schedule(change: Change, old?: Stop) {
  const start = change.start ?? old?.start ?? ''
  const end = change.end ?? old?.end ?? ''
  const mode = change.mode ?? old?.mode ?? 'walk'
  const note = change.note == null ? (old?.note ?? '') : text(change.note, '备注', 1000)
  if ([start, end].some((t) => typeof t !== 'string' || (t !== '' && !clock.test(t)))) {
    throw new Error('请使用 24 小时制时间，例如 09:30')
  }
  if (start && end && end <= start) throw new Error('结束时间应晚于开始时间')
  if (typeof mode !== 'string' || !Object.hasOwn(modes, mode)) throw new Error('交通方式无效')
  return { start, end, mode, note }
}

function when({ start, end }: Stop) {
  if (start && end) return start + '–' + end
  if (start) return start + ' 开始'
  if (end) return end + ' 结束'
  return '时间待定'
}

function findStop(trip: Trip, id?: string) {
  if (!id || typeof id !== 'string') throw new Error('缺少地点编号')
  for (const [day, { stops }] of trip.days.entries()) {
    const index = stops.findIndex((s) => s.id === id)
    if (index !== -1) return { day, index, stop: stops[index], stops }
  }
  throw new Error('找不到要修改的地点，行程可能已变更')
}

// The model uses 1-based positions in the final list, after any removal.
function target(trip: Trip, change: Change, sourceDay?: number) {
  if (!Number.isInteger(change.day) || !change.day || change.day < 1 || change.day > trip.days.length) {
    throw new Error('目标日期不在行程内，请先增加天数')
  }
  const day = change.day - 1
  const stops = trip.days[day].stops
  const last = stops.length + (sourceDay === day ? 0 : 1)
  const position = change.position ?? last
  if (!Number.isInteger(position) || position < 1 || position > last) {
    throw new Error(`第 ${change.day} 天的目标位置应为第 1 至 ${last} 站`)
  }
  return { day, stops, index: position - 1 }
}

// Check the final schedule, since later changes can resolve earlier overlaps.
function conflicts(trip: Trip, edited: Set<string>) {
  const warnings: string[] = []
  for (const [day, { stops }] of trip.days.entries()) {
    for (const [index, a] of stops.entries()) {
      if (!edited.has(a.id) || !a.start || !a.end) continue
      for (const [other, b] of stops.entries()) {
        if (other === index || (other < index && edited.has(b.id)) || !b.start || !b.end) continue
        if (a.start < b.end && b.start < a.end) {
          warnings.push(`第 ${day + 1} 天「${a.name}」和「${b.name}」的时间重叠，请核对安排`)
        }
      }
    }
  }
  return warnings
}

export function propose(original: Trip, changes: Change[]) {
  const trip = structuredClone(original)
  const summary: string[] = []
  const warnings: string[] = []
  const edited = new Set<string>()
  let focus: number | undefined
  if (!Array.isArray(changes) || changes.length > 24) {
    return {
      trip,
      summary,
      warnings: ['建议格式无效或超过 24 项，请分次调整'],
      day: 0,
      skippedCount: Array.isArray(changes) ? changes.length : 1,
    }
  }

  // Stable IDs keep a repeated preview identical, even when rendered twice by React.
  const ids = new Set(original.days.flatMap((d) => d.stops.map((s) => s.id)))
  trip.checklist.forEach((item) => ids.add(item.id))
  let sequence = 0
  function nextId() {
    let id: string
    do {
      id = `ai-${original.updatedAt}-${++sequence}`
    } while (ids.has(id))
    ids.add(id)
    return id
  }

  function apply(c: Change) {
    switch (c?.op) {
      case 'pack': {
        const name = text(c.name, '清单物品', 100, true)
        const norm = (v: string) => v.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
        if (trip.checklist.some((item) => norm(item.text) === norm(name))) return
        if (trip.checklist.length >= 500) throw new Error('清单最多可有 500 件物品')
        trip.checklist.push({ id: nextId(), text: name, done: false })
        summary.push('出行清单添加「' + name + '」')
        return
      }
      case 'rename': {
        const name = text(c.name, '行程名称', 120, true)
        if (name === trip.title) return
        summary.push(`行程名称从「${trip.title}」改为「${name}」`)
        trip.title = name
        return
      }
      case 'extend': {
        if (trip.days.length >= 60) throw new Error('行程最多可安排 60 天')
        focus ??= trip.days.length
        trip.days.push({ stops: [] })
        summary.push(`新增第 ${trip.days.length} 天`)
        return
      }
      case 'add': {
        const { day, index, stops } = target(trip, c)
        const name = text(c.name, '地点名称', 120, true)
        const address = text(c.address, '地址', 250)
        const { lat, lng } = c
        if (
          typeof lat !== 'number' ||
          !(Math.abs(lat) <= 90) ||
          typeof lng !== 'number' ||
          !(Math.abs(lng) <= 180)
        )
          throw new Error(`「${name}」缺少有效的经纬度`)
        const stop: Stop = { name, address, lat, lng, ...schedule(c), id: nextId() }
        stops.splice(index, 0, stop)
        focus ??= day
        edited.add(stop.id)
        summary.push(
          [
            `${location(day, index)}添加「${name}」`,
            when(stop),
            address || `${lat}, ${lng}`,
            index ? modes[stop.mode] : '',
            stop.note,
          ]
            .filter(Boolean)
            .join(' · '),
        )
        return
      }
      case 'remove': {
        const { day, index, stops, stop } = findStop(trip, c.id)
        stops.splice(index, 1)
        focus ??= day
        summary.push(`移除${location(day, index)}「${stop.name}」`)
        return
      }
      case 'move': {
        const from = findStop(trip, c.id)
        const to = target(trip, c, from.day)
        if (from.day === to.day && from.index === to.index) return
        from.stops.splice(from.index, 1)
        to.stops.splice(to.index, 0, from.stop)
        focus ??= to.day
        if (from.day !== to.day) edited.add(from.stop.id)
        summary.push(
          `将「${from.stop.name}」从${location(from.day, from.index)}移至${location(to.day, to.index)}`,
        )
        return
      }
      case 'update': {
        const { day, index, stops, stop } = findStop(trip, c.id)
        const next = { ...stop, ...schedule(c, stop) }
        const details: string[] = []
        if (stop.start !== next.start || stop.end !== next.end) {
          details.push(`${when(stop)} → ${when(next)}`)
          edited.add(stop.id)
        }
        if (stop.mode !== next.mode) details.push(`改为${modes[next.mode]}前往`)
        if (stop.note !== next.note) details.push(next.note ? `备注改为「${next.note}」` : '清空备注')
        if (!details.length) return
        stops[index] = next
        focus ??= day
        summary.push(`第 ${day + 1} 天「${stop.name}」${details.join('，')}`)
        return
      }
      default:
        throw new Error('无法识别此项操作')
    }
  }

  // Validate each operation before mutating the draft, so a rejected move cannot lose a stop.
  changes.forEach((change, index) => {
    try {
      apply(change)
    } catch (error) {
      const reason = error instanceof Error ? error.message : '请检查建议内容'
      warnings.push(`已跳过第 ${index + 1} 项，${reason}`)
    }
  })
  // A skipped operation may make a replacement destructive. Treat it separately
  // from timing conflicts, which the user can still choose to accept.
  const skippedCount = warnings.length
  warnings.push(...conflicts(trip, edited))
  return { trip, summary, warnings, day: focus ?? 0, skippedCount }
}

// For append-only image imports keep day numbers stable, but don't add trailing
// empty days when the user leaves out the last part of the suggested route.
export function proposeImages(trip: Trip, stops: Change[], skipped: number[]) {
  const selected = stops.filter((stop, i) => stop.op === 'add' && !skipped.includes(i))
  const last = selected.reduce((max, stop) => Math.max(max, stop.day ?? 0), 0)
  const extra = Math.max(0, Math.min(60, last) - trip.days.length)
  const result = propose(trip, [
    ...Array.from({ length: extra }, (): Change => ({ op: 'extend' })),
    ...selected.map((s) => ({ ...s, position: undefined })),
  ])
  if (selected[0]?.day && selected[0].day <= result.trip.days.length) result.day = selected[0].day - 1
  return result
}
