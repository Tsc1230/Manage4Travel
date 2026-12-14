import { AIControl, aiRevision } from './AIControl'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Check,
  ExternalLink,
  ImagePlus,
  LoaderCircle,
  RefreshCw,
  Send,
  Sparkles,
  Undo2,
  X,
} from 'lucide-react'
import { asPlace, dateAt, isoDate, type Trip, type Stop, type Guide } from './model'
import type { useTrips } from './useTrips'
import { Quota } from './Admin'
import { propose, proposeImages, type Change } from './proposals'
import { acceptImages, maxChatImages, prepareImage } from './images'
import './chat-images.css'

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
const modes = { plan: '规划行程', memory: '补记旅行' }
type ImageMode = keyof typeof modes
type Suggestion = {
  base: Trip
  result: ReturnType<typeof propose>
  selection?: { mode: ImageMode; stops: Change[]; skipped: number[] }
}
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
  const [images, setImages] = useState<string[]>([])
  const [imageMode, setImageMode] = useState<ImageMode>(() =>
    isoDate(dateAt(trip.start, trip.days.length - 1)) < isoDate() ? 'memory' : 'plan',
  )
  const [preparing, setPreparing] = useState(false)
  const [dragging, setDragging] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const withImages = images.length > 0
  const locked = busy || preparing
  const scroll = useRef<HTMLDivElement>(null)
  const ctrl = useRef<AbortController>(null)
  useEffect(() => () => ctrl.current?.abort(), [])
  const reviewingImages = !!idea?.selection
  useEffect(() => {
    const box = scroll.current
    if (!box) return
    const reply = reviewingImages && !error && box.querySelector('.proposal')?.previousElementSibling
    if (reply) box.scrollTop += reply.getBoundingClientRect().top - box.getBoundingClientRect().top - 8
    else box.scrollTop = messages.length || error ? box.scrollHeight : 0
  }, [messages, busy, error, withImages, reviewingImages])
  async function attach(files: File[]) {
    if (locked || !files.length) return
    if (files.length + images.length > maxChatImages) {
      setError(`一次最多上传 ${maxChatImages} 张图片，请分批添加。`)
      return
    }
    setError('')
    setPreparing(true)
    try {
      // Decode one at a time to bound memory when selecting several full-size photos on mobile.
      const added: string[] = []
      for (const file of files) added.push(await prepareImage(file, 'chat'))
      setImages([...images, ...added])
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setPreparing(false)
    }
  }
  // The browser can focus the dialog's close button before the first paste.
  const paste = useEffectEvent((event: ClipboardEvent) => {
    if (!event.clipboardData?.files.length) return
    event.preventDefault()
    void attach([...event.clipboardData.files])
  })
  useEffect(() => {
    const dialog = picker.current?.closest('dialog')
    dialog?.addEventListener('paste', paste)
    return () => dialog?.removeEventListener('paste', paste)
  }, [])
  async function send(msg: string) {
    const message = msg.trim()
    if ((!message && !withImages) || locked) return
    setValue('')
    setBusy(true)
    setIdea(undefined)
    setError('')
    setUndo(undefined)
    // Images belong to a single request. Only keep the mode and count in the transcript.
    const content = withImages ? `[${modes[imageMode]} · ${images.length} 张图片]\n${message}`.trim() : message
    const turns: Message[] = [...messages.slice(-19), { role: 'user', content }]
    setMessages(turns)
    ctrl.current = new AbortController()
    try {
      const result = await assistant(
        {
          kind: 'chat',
          revision: revision ?? aiRevision(userId),
          trip: {
            title: trip.title,
            start: trip.start,
            destination: { name: trip.destination.name },
            days: trip.days.map((d) => ({ stops: d.stops.map(({ guide, photo, ...s }) => s) })),
          },
          day,
          message,
          ...(withImages && { images, imageMode }),
          history: messages.slice(-10),
        },
        userId,
        ctrl.current.signal,
      )
      if (ctrl.current.signal.aborted) return
      setImages([])
      setMessages([...turns, { role: 'assistant', content: result.reply }])
      if (withImages && result.changes?.length) {
        const stops = result.changes.filter((c: Change) => c.op === 'add')
        if (stops.length)
          setIdea({
            base: trip,
            result: proposeImages(trip, stops, []),
            selection: { mode: imageMode, stops, skipped: [] },
          })
      } else if (result.changes?.length) {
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
  const selection = idea?.selection
  return (
    <div
      className={'chat' + (dragging ? ' dropping' : '')}
      onDragOver={(e) => {
        if (!e.currentTarget.contains(e.target as Node) || !e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.dataTransfer.dropEffect = locked ? 'none' : 'copy'
        setDragging(!locked)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
      }}
      onDrop={(e) => {
        setDragging(false)
        if (!e.currentTarget.contains(e.target as Node) || !e.dataTransfer.files.length) return
        e.preventDefault()
        void attach([...e.dataTransfer.files])
      }}
    >
      <div className="chat-context">
        {trip.title} · {day < 0 ? '全程' : '第 ' + (day + 1) + ' 天'}
      </div>
      <AIControl userId={userId} busy={busy} onChange={setRevision} />
      <Quota userId={userId} busy={busy} />
      <div className="chat-scroll" ref={scroll}>
        {!messages.length && !withImages && (
          <div className="chat-intro">
            <div>
              <Sparkles size={25} />
            </div>
            <h3>想怎么调整这趟旅行？</h3>
            <p>告诉我你的想法，或上传行程截图。确认方案后，行程和地图会一起更新。</p>
            {[
              '检查行程的时间冲突和绕路，给出调整方案',
              '根据目的地和季节补充出行清单',
              '为同行朋友总结每天集合时间和地点，方便发到群里',
            ].map((s) => (
              <button key={s} disabled={locked} onClick={() => send(s)}>
                {s}
                <ArrowUpRight size={15} />
              </button>
            ))}
          </div>
        )}
        {!messages.length && withImages && (
          <div className="chat-intro image-intro">
            <div>
              <ImagePlus size={25} />
            </div>
            <h3>{imageMode === 'memory' ? '把走过的路线记下来' : '从图片整理行程'}</h3>
            <p>
              {imageMode === 'memory'
                ? '可以补充实际去过的地点和时间，没去的地方也可以告诉我。'
                : '多张截图请按行程顺序添加。图里有多个套餐时，可以告诉我选哪一个。'}
            </p>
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
            {withImages ? '正在识别图片、整理行程…' : '正在安排路线…'}
          </div>
        )}
        {error && (
          <div className="error-text" role="alert">
            {error}
          </div>
        )}
        {idea && trip.role !== 'viewer' && (
          <div className="proposal">
            <b>行程改动预览</b>
            {selection ? (
              <>
                <p className="warn">
                  {selection.mode === 'memory'
                    ? '只勾选实际去过的地点，核对时间和顺序。'
                    : '请核对地点、时间和顺序，取消勾选即可跳过。'}
                  未注明的交通方式按步行估算。
                </p>
                {selection.stops.map((stop, i) => {
                  const checked = !selection.skipped.includes(i)
                  const mode =
                    stop.mode && { walk: '步行', bike: '骑行', car: '驾车', train: '公共交通' }[stop.mode]
                  const time = [stop.start, stop.end].filter(Boolean).join(' – ')
                  return (
                    <label className="image-stop" key={i}>
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={'保留' + stop.name}
                        onChange={() => {
                          const skipped = checked
                            ? [...selection.skipped, i]
                            : selection.skipped.filter((n) => n !== i)
                          setIdea({
                            base: idea.base,
                            result: proposeImages(idea.base, selection.stops, skipped),
                            selection: { ...selection, skipped },
                          })
                        }}
                      />
                      <span>
                        <strong>
                          第 {stop.day} 天 · {stop.name}
                        </strong>
                        <small>
                          {[time, mode, stop.address || [stop.lat, stop.lng].join(', ')]
                            .filter(Boolean)
                            .join(' · ')}
                        </small>
                        {stop.note && <small>{stop.note}</small>}
                      </span>
                    </label>
                  )
                })}
                <div className="image-count" aria-live="polite">
                  已选 {selection.stops.length - selection.skipped.length} / {selection.stops.length} 站
                  {idea.result.trip.days.length > idea.base.days.length &&
                    ' · 新增 ' + (idea.result.trip.days.length - idea.base.days.length) + ' 天'}
                </div>
              </>
            ) : (
              idea.result.summary.map((s, i) => <p key={i}>{s}</p>)
            )}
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
        <input
          ref={picker}
          type="file"
          accept={acceptImages}
          multiple
          hidden
          disabled={locked}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            e.target.value = ''
            void attach(files)
          }}
        />
        {withImages && (
          <div className="chat-images" role="group" aria-label="待发送的图片">
            {images.map((src, i) => (
              <div key={i}>
                <img src={src} draggable={false} alt={`第 ${i + 1} 张图片`} />
                <button
                  type="button"
                  aria-label={`移除第 ${i + 1} 张图片`}
                  disabled={locked}
                  onClick={() => {
                    setImages(images.filter((_, index) => index !== i))
                    setError('')
                  }}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          placeholder={withImages ? '直接发送，或补充说明…' : '告诉我你的旅行想法…'}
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
        <div className="chat-actions">
          <button
            type="button"
            className="chat-upload"
            aria-label="上传图片"
            title={`可选取、粘贴或拖入图片，每次最多 ${maxChatImages} 张`}
            onClick={() => picker.current?.click()}
            disabled={locked || images.length >= maxChatImages}
          >
            {preparing ? <LoaderCircle size={17} className="spin" /> : <ImagePlus size={17} />}
            {withImages ? `${images.length}/${maxChatImages}` : preparing ? '处理中…' : '上传图片'}
          </button>
          {withImages ? (
            <div className="chat-mode" role="group" aria-label="图片用途">
              {(['plan', 'memory'] as const).map((m) => (
                <button
                  type="button"
                  key={m}
                  disabled={busy}
                  onClick={() => setImageMode(m)}
                  aria-pressed={m === imageMode}
                >
                  {modes[m]}
                </button>
              ))}
            </div>
          ) : (
            <small>
              可粘贴<span>或拖入</span> · 最多 {maxChatImages} 张
            </small>
          )}
          <button
            className="btn primary"
            aria-label="发送"
            onClick={() => send(value)}
            disabled={locked || (!value.trim() && !withImages)}
          >
            <Send size={17} />
          </button>
        </div>
      </div>
      <small className="hint">
        {withImages
          ? '行程、近期对话和图片将发给所选模型。图片仅随本次发送，请遮挡隐私信息。'
          : '行程与近期对话会发送给模型。新增地点请核对位置。'}
      </small>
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
