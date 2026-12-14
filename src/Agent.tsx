import { AIControl, aiRevision } from './AIControl'
import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, ExternalLink, LoaderCircle, RefreshCw, Send, Sparkles, Undo2 } from 'lucide-react'
import { asPlace, dateAt, isoDate, type Trip, type Stop, type Guide } from './model'
import type { useTrips } from './useTrips'
import { Quota } from './Admin'
import { propose } from './proposals'

async function assistant(body: Record<string, unknown>, uid: number, signal: AbortSignal) {
  const res = await fetch('/api/agent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Roam-User': String(uid) },
    body: JSON.stringify(body),
    signal,
  })
  window.dispatchEvent(new Event('roam-quota'))
  const data = await res.json().catch(() => null)
  if (!res.ok || !data) throw new Error(data?.error || '旅行助手暂时不可用，请重试')
  return data
}
type Message = { role: 'user' | 'assistant'; content: string }
type Suggestion = { base: Trip; result: ReturnType<typeof propose> }
export function Chat({
  trip,
  userId,
  day,
  apply,
  messages,
  setMessages,
}: {
  trip: Trip
  userId: number
  day: number
  apply: (t: Trip, d: number) => void
  messages: Message[]
  setMessages: (m: Message[]) => void
}) {
  const [revision, setRevision] = useState<number>()
  const [value, setValue] = useState('')
  const [idea, setIdea] = useState<Suggestion>()
  const [undo, setUndo] = useState<{ prev: Trip; day: number; changed: Trip }>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const ctrl = useRef<AbortController>(null)
  useEffect(() => () => ctrl.current?.abort(), [])
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [messages, busy, error])
  async function send(msg: string) {
    const message = msg.trim()
    if (!message || busy) return
    setValue('')
    setBusy(true)
    setIdea(undefined)
    setError('')
    setUndo(undefined)
    const turns: Message[] = [...messages.slice(-19), { role: 'user', content: message }]
    setMessages(turns)
    ctrl.current = new AbortController()
    try {
      const result = await assistant(
        {
          kind: 'chat',
          revision: revision ?? aiRevision(userId),
          trip: {
            ...trip,
            checklist: [],
            days: trip.days.map((d) => ({ stops: d.stops.map(({ guide, ...s }) => s) })),
          },
          day,
          message,
          history: messages.slice(-10),
        },
        userId,
        ctrl.current.signal,
      )
      setMessages([...turns, { role: 'assistant', content: result.reply }])
      if (result.changes?.length) {
        const suggestion = propose(trip, result.changes)
        if (result.changes.every((c: { op: string }) => c.op === 'pack')) {
          suggestion.day = day
          if (!suggestion.summary.length && !suggestion.warnings.length)
            suggestion.warnings.push('这些物品已在清单中。')
        }
        setIdea({ base: trip, result: suggestion })
      }
    } catch (e) {
      if (!ctrl.current.signal.aborted) {
        setError((e as Error).message)
        setValue(message)
        setMessages(messages)
      }
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="chat">
      <div className="chat-context">
        {trip.title} · {day < 0 ? '全程' : '第 ' + (day + 1) + ' 天'}
      </div>
      <AIControl userId={userId} busy={busy} onChange={setRevision} />
      <Quota userId={userId} busy={busy} />
      <div className="chat-scroll" ref={scroll}>
        {!messages.length && (
          <div className="chat-intro">
            <div>
              <Sparkles size={25} />
            </div>
            <h3>想怎么调整这趟旅行？</h3>
            <p>我会参考当前行程给出方案，经你确认后再修改行程和地图。</p>
            {[
              '检查行程的时间冲突和绕路，给出调整方案',
              '根据目的地和季节补充出行清单',
              '为同行朋友总结每天集合时间和地点，方便发到群里',
            ].map((s) => (
              <button key={s} onClick={() => send(s)}>
                {s}
                <ArrowUpRight size={15} />
              </button>
            ))}
          </div>
        )}
        {messages.map((m, i) => (
          <div className={'bubble ' + m.role} key={i}>
            {m.content}
          </div>
        ))}
        {busy && (
          <div className="working">
            <LoaderCircle size={17} className="spin" />
            正在安排路线…
          </div>
        )}
        {error && <div className="error-text">{error}</div>}
        {idea && trip.role !== 'viewer' && (
          <div className="proposal">
            <b>行程改动预览</b>
            {idea.result.summary.map((s, i) => (
              <p key={i}>{s}</p>
            ))}
            {idea.result.warnings.map((s, i) => (
              <p key={i} className="warn">
                {s}
              </p>
            ))}
            {idea.base !== trip ? (
              <p>行程有新修改，请重新生成建议。</p>
            ) : (
              <div className="form-actions">
                <button className="btn" onClick={() => setIdea(undefined)}>
                  放弃
                </button>
                <button
                  className="btn primary"
                  disabled={!idea.result.summary.length}
                  onClick={() => {
                    setUndo({ prev: trip, day, changed: idea.result.trip })
                    apply(idea.result.trip, idea.result.day)
                    setMessages([...messages, { role: 'assistant', content: '已应用以上调整。' }])
                    setIdea(undefined)
                  }}
                >
                  <Check size={16} />
                  应用到行程
                </button>
              </div>
            )}
          </div>
        )}
        {undo && trip.role !== 'viewer' && undo.changed.days === trip.days && (
          <button
            className="text-button"
            onClick={() => {
              apply({ ...undo.prev, version: trip.version }, undo.day)
              setUndo(undefined)
              setMessages([...messages, { role: 'assistant', content: '已撤销上一次调整。' }])
            }}
          >
            <Undo2 size={15} />
            撤销本次调整
          </button>
        )}
      </div>
      <div className="composer">
        <textarea
          placeholder="告诉我你的旅行想法…"
          aria-label="给旅行助手发消息"
          autoFocus
          value={value}
          rows={2}
          maxLength={2000}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void send(value)
            }
          }}
        />
        <button
          className="btn primary"
          aria-label="发送"
          onClick={() => send(value)}
          disabled={busy || !value.trim()}
        >
          <Send size={17} />
        </button>
      </div>
      <small className="hint">行程与近期对话会发送给模型。新增地点请核对位置。</small>
    </div>
  )
}

function publicUrl(url: string) {
  try {
    const u = new URL(url)
    if (['https:', 'http:'].includes(u.protocol)) return u.href
  } catch {
    /* ignore */
  }
}
type GuideState = { key: string; pending: boolean; error: string }
const jobKey = (userId: number, trip: Trip, stop: Stop, day: number) =>
  JSON.stringify([userId, trip.id, stop.id, day, trip.start, stop.lat, stop.lng, stop.name])

// Keep a search alive when its dialog is dismissed. Merge onto the newest
// version of the itinerary so other changes made during research are preserved.
export function useGuides(db: ReturnType<typeof useTrips>, notify: (text: string) => void) {
  const latest = useRef(db)
  latest.current = db
  const [jobs, setJobs] = useState<GuideState[]>([])
  const controllers = useRef(new Map<string, AbortController>())
  useEffect(
    () => () => {
      controllers.current.forEach((c) => c.abort())
      controllers.current.clear()
      setJobs([])
    },
    [db.user?.id],
  )
  function job(trip: Trip, stop: Stop, day: number) {
    const userId = db.user?.id || 0
    const key = jobKey(userId, trip, stop, day)
    const current = jobs.find((j) => j.key === key)
    async function load() {
      if (!userId || trip.role === 'viewer' || controllers.current.has(key)) return
      const c = new AbortController()
      controllers.current.set(key, c)
      const update = (pending: boolean, error = '') =>
        setJobs((prev) => [...prev.filter((j) => j.key !== key), { key, pending, error }])
      update(true)
      try {
        const guide: Guide = await assistant(
          {
            kind: 'guide',
            revision: aiRevision(userId),
            destination: trip.destination.name,
            place: asPlace(stop),
            date: isoDate(dateAt(trip.start, day)),
          },
          userId,
          c.signal,
        )
        const next = latest.current
        if (c.signal.aborted || next.user?.id !== userId) return
        const target = next.trips.find((t) => t.id === trip.id) ?? (trip.updatedAt === 0 ? trip : undefined)
        const same = target?.days[day]?.stops.find((s) => s.id === stop.id)
        if (target && target.role !== 'viewer' && same && key === jobKey(userId, target, same, day)) {
          next.save({
            ...target,
            days: target.days.map((d) => ({
              stops: d.stops.map((s) => (s.id === stop.id ? { ...s, guide } : s)),
            })),
          })
          notify(stop.name + '攻略已生成')
        } else notify('地点或日期已更改，请重新搜索攻略')
        update(false)
      } catch (e) {
        if (!c.signal.aborted) {
          update(false, (e as Error).message)
          notify(stop.name + '攻略检索失败，请重试')
        }
      } finally {
        controllers.current.delete(key)
      }
    }
    return { busy: !!current?.pending, error: current?.error, load }
  }
  return job
}

export function GuidePanel({
  userId,
  trip,
  stop,
  day,
  job,
}: {
  trip: Trip
  stop: Stop
  day: number
  userId: number
  job: ReturnType<typeof useGuides>
}) {
  const { busy, error, load } = job(trip, stop, day)
  const guide = stop.guide
  const xhs =
    'https://www.xiaohongshu.com/search_result?keyword=' +
    encodeURIComponent(trip.destination.name + ' ' + stop.name + ' 攻略')
  return (
    <div className="guide">
      <AIControl userId={userId} busy={busy} guide />
      <div className="guide-head">
        <strong>{stop.name}</strong>
        {!busy && trip.role !== 'viewer' && (
          <button className="text-button" onClick={load}>
            <RefreshCw size={14} />
            {guide ? '更新攻略' : '重新搜索'}
          </button>
        )}
      </div>
      {busy && (
        <div className="working">
          <LoaderCircle size={17} className="spin" />
          正在检索官网、旅游资讯和公开小红书笔记…
          <br />
          可关闭此窗口继续规划，完成后将自动保存。
        </div>
      )}
      {error && <div className="error-text">{error}</div>}
      {guide && (
        <>
          <small>{new Date(guide.createdAt).toLocaleString('zh-CN')} · 已随行程保存</small>
          <div className="guide-text">
            {guide.text.split(/\n+/g).map((part, j) =>
              part.length < 16 && !/[。！？]/.test(part) ? (
                <h4 key={j}>{part}</h4>
              ) : (
                <p key={j}>
                  {part.split(/(\[\d+\])/g).map((t, i) => {
                    const index = Number(t.slice(1, -1)) - 1
                    const source = guide.sources[index]
                    return source && t === '[' + (index + 1) + ']' ? (
                      <a
                        key={i}
                        href={publicUrl(source.url)}
                        target="_blank"
                        rel="noreferrer"
                        title={source.title}
                      >
                        {t}
                      </a>
                    ) : (
                      t
                    )
                  })}
                </p>
              ),
            )}
          </div>
          <h3>参考来源</h3>
          {guide.sources.map((s, i) => (
            <a className="source-link" key={i} href={publicUrl(s.url)} target="_blank" rel="noreferrer">
              <span>{i + 1}</span>
              {s.title || s.url}
              <ExternalLink size={14} />
            </a>
          ))}
        </>
      )}
      {!!guide?.noteLinks?.length && (
        <>
          <h3>小红书相关笔记</h3>
          <small>以下搜索结果尚未核验正文，未用于撰写攻略。</small>
          {guide.noteLinks.map((s, i) => (
            <a className="source-link" key={i} href={publicUrl(s.url)} target="_blank" rel="noreferrer">
              {s.title}
              <ExternalLink size={14} />
            </a>
          ))}
        </>
      )}
      <a className="xhs-link" href={xhs} target="_blank" rel="noreferrer">
        在小红书搜索「{stop.name}」 <ExternalLink size={15} />
      </a>
      <small>此处是搜索入口，部分笔记需登录小红书查看。</small>
    </div>
  )
}
