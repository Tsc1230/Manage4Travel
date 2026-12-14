import { AIControl, aiRevision } from './AIControl'
import { prepareChatMessage } from '../web-evidence.mjs'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowDown,
  ArrowUpRight,
  Check,
  ExternalLink,
  Globe2,
  ImagePlus,
  ListChecks,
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
import './chat-research.css'
import { ConversationBar, useConversations, type Conversation, type Threads } from './Conversations'

type Progress = (message: string) => void
type Research = {
  engine?: 'codex'
  sources?: { title: string; url: string }[]
  activity?: string[]
  notice?: string
}
type Outcome = 'applied' | 'undone' | 'dismissed'
export type Message = {
  role: 'user' | 'assistant'
  content: string
  changes?: Change[]
  status?: Outcome
  tripVersion?: number
  imageMode?: ImageMode
} & Research
type ChatResult = { reply: string; changes: Change[]; conversation?: Conversation } & Research
const interrupted = '助手回复中断，请重试'

// Network chunks can split a UTF-8 character, split an event or carry several at once.
async function readEvents(body: ReadableStream<Uint8Array>, progress: Progress) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      pending += decoder.decode(value, { stream: !done })
      const lines = pending.split('\n')
      pending = done ? '' : lines.pop()!
      for (const line of lines) {
        if (!line.trim()) continue
        let event
        try {
          event = JSON.parse(line)
        } catch {
          throw new Error(interrupted)
        }
        if (event.type === 'progress' && typeof event.message === 'string') progress(event.message)
        if (event.type === 'result' && event.data) return event.data
        if (event.type === 'error') throw new Error(event.error || interrupted)
      }
      if (done) throw new Error(interrupted)
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

async function assistant(body: Record<string, unknown>, uid: number, signal: AbortSignal, progress?: Progress) {
  try {
    const res = await fetch('/api/agent', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Roam-User': String(uid),
        ...(progress && { Accept: 'application/x-ndjson' }),
      },
      body: JSON.stringify(body),
      signal,
    })
    if (progress && res.ok && res.body && res.headers.get('content-type')?.includes('application/x-ndjson')) {
      return await readEvents(res.body, progress)
    }
    const data = await res.json().catch(() => null)
    if (!res.ok || !data) throw new Error(data?.error || '旅行助手暂时不可用，请重试')
    return data
  } finally {
    window.dispatchEvent(new Event('roam-quota'))
  }
}

function ChatReply({ message, jump }: { message: Message; jump?: () => void }) {
  // Preserve source numbering even if an invalid link has to be skipped.
  const sources = (message.sources || []).map(({ title, url }, i) => {
    const href = publicUrl(url)
    if (!href) return
    const host = new URL(href).hostname.replace(/^www\./, '')
    return { href, host, title: title || host, number: i + 1 }
  })
  return (
    <>
      {(message.engine === 'codex' || !!message.activity?.length || jump) && (
        <div className="chat-activity">
          <span>
            {[...(message.engine === 'codex' ? ['Codex'] : []), ...(message.activity ?? [])].join(' · ')}
          </span>
          {jump && (
            <button className="text-button" onClick={jump}>
              查看改动 <ArrowDown size={13} />
            </button>
          )}
        </div>
      )}
      {message.notice && <div className="chat-notice">{message.notice}</div>}
      {message.content.split(/(\[\d+\])/g).map((text, i) => {
        const source = i % 2 ? sources[Number(text.slice(1, -1)) - 1] : undefined
        return source ? (
          <a
            className="chat-citation"
            key={i}
            href={source.href}
            target="_blank"
            rel="noopener noreferrer"
            title={source.title + ' · ' + source.host}
            aria-label={'来源 ' + source.number + ' · ' + source.title}
          >
            {text}
          </a>
        ) : (
          text
        )
      })}
      {message.status && (
        <span className="change-status">
          {
            { applied: '已应用以上调整。', dismissed: '已放弃这份建议。', undone: '已撤销上一次调整。' }[
              message.status
            ]
          }
        </span>
      )}
      {sources.some(Boolean) && (
        <div className="chat-sources" aria-label="参考来源">
          {sources.map(
            (source) =>
              source && (
                <a
                  key={source.number}
                  href={source.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={source.title}
                >
                  <span>{source.number}</span>
                  <span>
                    {source.title}
                    {source.title !== source.host && <small>{source.host}</small>}
                  </span>
                  <ExternalLink size={14} />
                </a>
              ),
          )}
        </div>
      )}
    </>
  )
}
const modes = { plan: '规划行程', memory: '补记旅行' }
type ImageMode = keyof typeof modes
type Suggestion = {
  base: Trip
  result: ReturnType<typeof propose>
  selection?: { mode: ImageMode; stops: Change[]; skipped: number[] }
}
type ChatProps = {
  trip: Trip
  userId: number
  day: number
  apply: (t: Trip, d: number) => void
}
function suggestionFor(trip: Trip, day: number, message?: Message): Suggestion | undefined {
  if (!message?.changes?.length || message.status || message.tripVersion !== (trip.version ?? 0)) return
  // Per-stop selection is safe only for appends. Dropping or reordering an item
  // in a replacement or an explicit insertion would change the rest of the plan.
  if (
    message.imageMode &&
    message.changes.every((c) => c.op === 'extend' || (c.op === 'add' && c.position == null))
  ) {
    const stops = message.changes.filter((c) => c.op === 'add')
    const lastDay = Math.max(trip.days.length, ...stops.map((stop) => stop.day ?? 0))
    const extensions = message.changes.length - stops.length
    if (stops.length && lastDay === trip.days.length + extensions) {
      return {
        base: trip,
        result: proposeImages(trip, stops, []),
        selection: { mode: message.imageMode, stops, skipped: [] },
      }
    }
  }
  const result = propose(trip, message.changes)
  if (message.changes.every((c) => c.op === 'pack')) {
    result.day = day
    if (!result.summary.length && !result.warnings.length) result.warnings.push('这些物品已在清单中。')
  }
  return { base: trip, result }
}
export function Chat(props: ChatProps) {
  const threads = useConversations(props.userId, props.trip.id)
  if (!threads.session)
    return (
      <div className="working" role="status">
        {threads.error ? (
          <>
            {threads.error}
            <button className="text-button" onClick={threads.load}>
              重试
            </button>
          </>
        ) : (
          <>
            <LoaderCircle className="spin" size={18} />
            正在同步对话…
          </>
        )}
      </div>
    )
  return (
    <ChatSession key={threads.generation} {...props} threads={threads} initial={threads.session.messages} />
  )
}
function ChatSession({
  trip,
  userId,
  day,
  apply,
  threads,
  initial,
}: ChatProps & { threads: Threads; initial: Message[] }) {
  const [messages, setMessages] = useState(initial)
  const [revision, setRevision] = useState<number>()
  const [protocol, setProtocol] = useState<string>()
  const [codex, setCodex] = useState(false)
  const [progress, setProgress] = useState('')
  const online = protocol === 'responses'
  const [value, setValue] = useState('')
  const [idea, setIdea] = useState<Suggestion | undefined>(() => suggestionFor(trip, day, initial.at(-1)))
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
  const locked = busy || preparing || threads.loading || threads.open
  const scroll = useRef<HTMLDivElement>(null)
  const preview = useRef<HTMLDivElement>(null)
  const ctrl = useRef<AbortController>(null)
  useEffect(() => () => ctrl.current?.abort(), [])
  useEffect(() => {
    const box = scroll.current
    if (!box) return
    const reply =
      !busy &&
      !error &&
      !messages.at(-1)?.status &&
      messages.at(-1)?.role === 'assistant' &&
      box.querySelectorAll('.bubble')[messages.length - 1]
    if (reply) box.scrollTop += reply.getBoundingClientRect().top - box.getBoundingClientRect().top - 8
    else box.scrollTop = messages.length || error ? box.scrollHeight : 0
  }, [messages, busy, error, withImages, progress])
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
    if (threads.open || !event.clipboardData?.files.length) return
    event.preventDefault()
    void attach([...event.clipboardData.files])
  })
  useEffect(() => {
    const dialog = picker.current?.closest('dialog')
    dialog?.addEventListener('paste', paste)
    return () => dialog?.removeEventListener('paste', paste)
  }, [])
  async function send(msg: string) {
    const message = prepareChatMessage(msg.trim())
    if ((!message && !withImages) || locked) return
    setValue('')
    setProgress('')
    setBusy(true)
    setIdea(undefined)
    setError('')
    setUndo(undefined)
    // Images belong to a single request. Only keep the mode and count in the transcript.
    const content = withImages ? `[${modes[imageMode]} · ${images.length} 张图片]\n${message}`.trim() : message
    const turns: Message[] = [...messages, { role: 'user', content }]
    setMessages(turns)
    ctrl.current = new AbortController()
    try {
      const conversation = await threads.ensure()
      if (ctrl.current.signal.aborted) return
      const result: ChatResult = await assistant(
        {
          kind: 'chat',
          conversationId: conversation.id,
          conversationVersion: conversation.version,
          revision: revision ?? aiRevision(userId),
          trip: {
            id: trip.id,
            version: trip.version ?? 0,
            title: trip.title,
            start: trip.start,
            destination: { name: trip.destination.name },
            days: trip.days.map((d) => ({ stops: d.stops.map(({ guide, photo, ...s }) => s) })),
          },
          day,
          message,
          ...(withImages && { images, imageMode }),
        },
        userId,
        ctrl.current.signal,
        setProgress,
      )
      if (ctrl.current.signal.aborted) return
      if (typeof result.reply !== 'string' || !result.reply.trim()) throw new Error(interrupted)
      const { reply, activity, notice, sources } = result
      setImages([])
      if (result.conversation) threads.accept(result.conversation)
      const response: Message = {
        role: 'assistant',
        engine: result.engine,
        content: reply,
        activity,
        notice,
        sources,
        changes: result.changes,
        imageMode: withImages ? imageMode : undefined,
        tripVersion: trip.version ?? 0,
      }
      setMessages([...turns, response])
      setIdea(suggestionFor(trip, day, response))
    } catch (e) {
      if (!ctrl.current.signal.aborted) {
        setError((e as Error).message)
        setValue(message)
        setMessages(messages)
        setIdea(idea)
        setUndo(undo)
      }
    } finally {
      setBusy(false)
    }
  }
  function record(status: Outcome) {
    setMessages(messages.map((m, i) => (i === messages.length - 1 ? { ...m, status } : m)))
    if (threads.current?.version) void threads.setStatus(status)
  }
  const last = messages.at(-1)
  const selection = idea?.selection
  const removals = last?.changes?.filter((c) => c.op === 'remove').length ?? 0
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
      <ConversationBar threads={threads} locked={busy || preparing} />
      <div className="chat-context">
        <span>
          {trip.title} · {day < 0 ? '全程' : '第 ' + (day + 1) + ' 天'}
        </span>
        {protocol && (
          <span
            className="web-capability"
            title={online ? '可自动查询资料和读取公开链接' : '联网需要支持网页搜索的 Responses 接口'}
          >
            <span className={codex ? 'chat-engine codex' : 'chat-engine'}>{codex ? 'Codex' : '兼容模式'}</span>
            {online && <Globe2 size={13} />}
            {online ? '可联网' : '仅对话'}
          </span>
        )}
      </div>
      <AIControl
        userId={userId}
        busy={busy}
        onChange={(next, profile, enabled) => {
          setRevision(next)
          setProtocol(profile.configured ? profile.protocol : undefined)
          setCodex(enabled && profile.configured)
        }}
      />
      <Quota userId={userId} busy={busy} />
      <div className="chat-scroll" ref={scroll}>
        {!messages.length && !withImages && !error && (
          <div className="chat-intro">
            <div>
              <Sparkles size={25} />
            </div>
            <h3>想怎么调整这趟旅行？</h3>
            <p>
              {codex
                ? '发来链接或截图，说说想改哪一天。我会核对现有安排，等你确认后再更新行程。'
                : online
                  ? '粘贴公开链接、上传截图，或让我查攻略。确认方案后，行程和地图会一起更新。'
                  : '告诉我你的想法，或上传行程截图。确认方案后，行程和地图会一起更新。'}
            </p>
            {[
              ...(online
                ? ['深度研究目的地攻略，核对预约、交通和预算', '查天气和景点开放时间，安排每天的路线']
                : ['根据目的地和季节补充出行清单', '为同行朋友总结每天集合时间和地点，方便发到群里']),
              '检查行程的时间冲突和绕路，给出调整方案',
            ].map((s) => (
              <button key={s} disabled={locked} onClick={() => send(s)}>
                {s}
                <ArrowUpRight size={15} />
              </button>
            ))}
          </div>
        )}
        {!messages.length && withImages && !error && (
          <div className="chat-intro image-intro">
            <div>
              <ImagePlus size={25} />
            </div>
            <h3>{imageMode === 'memory' ? '把走过的路线记下来' : '从图片整理行程'}</h3>
            <p>
              {codex
                ? '告诉我目标日期、选中的套餐，以及想保留的安排。可以在应用前核对每一项改动。'
                : imageMode === 'memory'
                  ? '可以补充实际去过的地点和时间，没去的地方也可以告诉我。'
                  : '多张截图请按行程顺序添加。图里有多个套餐时，可以告诉我选哪一个。'}
            </p>
          </div>
        )}
        {messages.map((m, i) => (
          <div className={'bubble ' + m.role} key={i}>
            {m.role === 'assistant' ? (
              <ChatReply
                message={m}
                jump={
                  idea && m === last && trip.role !== 'viewer' && (m.sources?.length || m.content.length > 100)
                    ? () => {
                        preview.current?.focus({ preventScroll: true })
                        preview.current?.scrollIntoView({ block: 'start' })
                      }
                    : undefined
                }
              />
            ) : (
              m.content
            )}
          </div>
        ))}
        {busy && (
          <div className="working" role="status">
            <LoaderCircle size={17} className="spin" />
            {progress || (withImages ? '正在识别图片、整理行程…' : '正在分析行程…')}
          </div>
        )}
        {error && (
          <div className="error-text chat-error" role="alert">
            <AlertCircle size={17} />
            {error}
          </div>
        )}
        {!idea && !busy && !!last?.changes?.length && !last.status && trip.role !== 'viewer' && (
          <small className="change-status">行程版本已更新，请重新生成建议。</small>
        )}
        {idea && trip.role !== 'viewer' && (
          <div className="proposal" ref={preview} tabIndex={-1} aria-label="行程改动预览" role="region">
            <div className="proposal-head">
              <ListChecks size={18} />
              <b>行程改动预览</b>
              <small>待确认</small>
            </div>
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
              <>
                {removals > 0 && <p className="warn">方案包含移除 {removals} 个地点，请先核对以下改动。</p>}
                <ol className="proposal-steps">
                  {idea.result.summary.map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ol>
              </>
            )}
            {idea.result.warnings.map((s, i) => (
              <p key={i} className="warn">
                {s}
              </p>
            ))}
            {idea.result.skippedCount > 0 && <p className="warn">部分修改无法执行。请先让助手重新调整方案。</p>}
            {idea.base !== trip ? (
              <p>行程有新修改，请重新生成建议。</p>
            ) : (
              <div className="form-actions">
                <button
                  disabled={locked}
                  className="btn"
                  onClick={() => {
                    setIdea(undefined)
                    record('dismissed')
                  }}
                >
                  放弃
                </button>
                <button
                  className="btn primary"
                  disabled={locked || !idea.result.summary.length || !!idea.result.skippedCount}
                  onClick={() => {
                    setUndo({ prev: trip, day, changed: idea.result.trip })
                    apply(idea.result.trip, idea.result.day)
                    record('applied')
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
            className="text-button proposal-undo"
            disabled={locked}
            onClick={() => {
              apply({ ...undo.prev, version: trip.version }, undo.day)
              setUndo(undefined)
              record('undone')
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
          placeholder={
            withImages ? '直接发送，或补充说明…' : online ? '贴公开链接，或说说想法…' : '告诉我你的旅行想法…'
          }
          aria-label="给旅行助手发消息"
          autoFocus
          value={value}
          rows={2}
          maxLength={2000}
          disabled={busy || threads.loading}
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
          : protocol === 'chat'
            ? '当前接口仅支持对话。联网请在「模型与 API」中切换到支持网页搜索的 Responses 接口。'
            : '对话仅自己可见。行程、近期消息和链接参数可能发给模型，请只粘贴可分享的内容。'}
      </small>
    </div>
  )
}

function publicUrl(url: string) {
  try {
    const u = new URL(url)
    if (
      ['https:', 'http:'].includes(u.protocol) &&
      !u.username &&
      !u.password &&
      u.hostname.includes('.') &&
      !/\.(?:local|localhost|\d+)\.?$/i.test(u.hostname)
    )
      return u.href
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
