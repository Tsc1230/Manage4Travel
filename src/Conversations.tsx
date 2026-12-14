import { useEffect, useState } from 'react'
import { Check, ChevronDown, History, LoaderCircle, MessageSquarePlus, Pencil, Trash2, X } from 'lucide-react'
import { tripRequest } from './useTrips'
import type { Message } from './Agent'
import './conversations.css'

export type Conversation = { id: string; title: string; updatedAt: number; version: number; tripId: string }
type Data = { conversation?: Conversation; messages: Message[] }
type Status = 'applied' | 'undone' | 'dismissed'
type Result = { conversation: Conversation }
const root = 'conversations'
const path = (item: Conversation) => root + '/' + encodeURIComponent(item.id)
const merge = (all: Conversation[], item: Conversation) => [item, ...all.filter((c) => c.id !== item.id)]

export function useConversations(userId: number, tripId: string) {
  const [list, setList] = useState<Conversation[]>([])
  const [session, setSession] = useState<Data>()
  const [generation, setGeneration] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)
  const key = 'mantu.last-thread.' + userId + '.' + tripId
  const current = session?.conversation
  function remember(id?: string) {
    try {
      if (id) localStorage.setItem(key, id)
      else localStorage.removeItem(key)
    } catch {
      /* the server also orders by recent use */
    }
  }
  async function perform(task: () => Promise<void>) {
    setError('')
    setLoading(true)
    try {
      await task()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }
  function switchTo(data: Data) {
    setSession(data)
    remember(data.conversation?.id)
    setGeneration((g) => g + 1)
    setOpen(false)
  }
  function accept(item: Conversation) {
    setSession((old) => ({ messages: old?.messages ?? [], conversation: item }))
    setList((rows) => merge(rows, item))
    remember(item.id)
  }
  async function select(item?: Conversation) {
    const data = item ? await tripRequest<Data>(path(item)) : { messages: [] }
    switchTo(data)
  }
  async function refreshList() {
    const { conversations } = await tripRequest<{ conversations: Conversation[] }>(
      root + '?trip=' + encodeURIComponent(tripId),
    )
    setList(conversations)
    return conversations
  }
  function load() {
    return perform(async () => {
      const all = await refreshList()
      let last: string | null = null
      try {
        last = localStorage.getItem(key)
      } catch {
        /* no browser storage */
      }
      await select(all.find((t) => t.id === last) ?? all[0])
    })
  }
  useEffect(() => {
    void load()
  }, [userId, tripId])
  async function create() {
    const { conversation } = await tripRequest<Result>(root, 'POST', { tripId })
    accept(conversation)
    return conversation
  }
  function setStatus(status: Status) {
    if (!current) return
    return perform(async () => {
      const { conversation } = await tripRequest<Result>(path(current), 'PATCH', {
        status,
        version: current.version,
      })
      accept(conversation)
    })
  }
  return {
    current,
    list,
    session,
    loading,
    error,
    open,
    generation,
    setStatus,
    load,
    accept,
    ensure: async () => current ?? (await create()),
    toggle: () => {
      setOpen(!open)
      if (!open) void perform(refreshListAsTask)
      else setError('')
    },
    add: () => perform(async () => switchTo({ conversation: await create(), messages: [] })),
    choose: (item: Conversation) => perform(() => select(item)),
    rename: (item: Conversation, title: string) =>
      perform(async () => {
        const { conversation } = await tripRequest<Result>(path(item), 'PATCH', {
          title,
          version: item.version,
        })
        if (current?.id === item.id) accept(conversation)
        else setList((rows) => merge(rows, conversation))
      }),
    remove: (item: Conversation) =>
      perform(async () => {
        await tripRequest(path(item), 'DELETE')
        const rows = list.filter((c) => c.id !== item.id)
        setList(rows)
        if (current?.id === item.id) await select(rows[0])
      }),
  }
  async function refreshListAsTask() {
    await refreshList()
  }
}
export type Threads = ReturnType<typeof useConversations>

export function ConversationBar({ threads: t, locked }: { threads: Threads; locked: boolean }) {
  const [edit, setEdit] = useState<string>()
  const [deleting, setDeleting] = useState<string>()
  const [name, setName] = useState('')
  const disabled = t.loading || locked
  return (
    <>
      <div className="thread-bar">
        <button
          className="thread-select"
          aria-label="对话列表"
          title="对话列表"
          aria-expanded={t.open}
          disabled={disabled}
          onClick={() => {
            setEdit(undefined)
            setDeleting(undefined)
            t.toggle()
          }}
        >
          {t.loading ? <LoaderCircle size={16} className="spin" /> : <History size={16} />}
          <b>{t.open ? '对话列表' : t.current?.title || '对话列表'}</b>
          <ChevronDown size={14} />
        </button>
        <button className="text-button" aria-label="新建对话" disabled={disabled} onClick={() => void t.add()}>
          <MessageSquarePlus size={16} />
          新建对话
        </button>
      </div>
      {t.error && (
        <div className="thread-error" role="alert">
          {t.error}{' '}
          <button className="text-button" onClick={t.load}>
            重新载入
          </button>
        </div>
      )}
      {t.open && (
        <section className="thread-list" aria-label="本次旅行的对话">
          <p>只有你能查看这些对话。删除对话不会改动已保存的旅程。</p>
          {!t.list.length && <p>{t.loading ? '正在同步…' : '这趟旅行还没有对话。'}</p>}
          {t.list.map((item) => (
            <div key={item.id} className="thread-row" data-current={t.current?.id === item.id}>
              <div className="thread-actions">
                <button className="thread-open" onClick={() => void t.choose(item)} disabled={disabled}>
                  <b>{item.title}</b>
                  <small>
                    {new Date(item.updatedAt).toLocaleString('zh-CN', {
                      month: 'short',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                    {item.id === t.current?.id ? ' · 当前对话' : ''}
                  </small>
                </button>
                <button
                  className="icon"
                  aria-label="重命名对话"
                  title="重命名"
                  disabled={disabled}
                  onClick={() => {
                    setEdit(item.id)
                    setName(item.title)
                    setDeleting(undefined)
                  }}
                >
                  <Pencil size={15} />
                </button>
                <button
                  className="icon"
                  aria-label="删除对话"
                  title="删除"
                  disabled={disabled}
                  onClick={() => {
                    setDeleting(item.id)
                    setEdit(undefined)
                  }}
                >
                  <Trash2 size={15} />
                </button>
              </div>
              {edit === item.id && (
                <form
                  className="thread-edit"
                  onSubmit={async (e) => {
                    e.preventDefault()
                    if (!name.trim() || disabled) return
                    await t.rename(item, name.trim())
                    setEdit(undefined)
                  }}
                >
                  <input
                    aria-label="对话名称"
                    autoFocus
                    maxLength={80}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <button aria-label="保存名称" className="icon" disabled={!name.trim() || disabled}>
                    <Check size={17} />
                  </button>
                  <button
                    type="button"
                    aria-label="取消重命名"
                    className="icon"
                    onClick={() => setEdit(undefined)}
                  >
                    <X size={16} />
                  </button>
                </form>
              )}
              {deleting === item.id && (
                <div className="thread-confirm">
                  <small>删除后无法恢复。</small>
                  <button type="button" className="text-button" onClick={() => setDeleting(undefined)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn danger"
                    disabled={disabled}
                    onClick={() => void t.remove(item)}
                  >
                    确认删除
                  </button>
                </div>
              )}
            </div>
          ))}
        </section>
      )}
    </>
  )
}
