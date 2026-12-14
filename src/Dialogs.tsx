import { type ReactNode, useState, useEffect, useRef } from 'react'
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  Import,
  LoaderCircle,
  LogOut,
  Plus,
  Trash2,
  X,
} from 'lucide-react'
import { type Trip, dateRange, photo, countStops, tripText, uid, sample } from './model'
import { tripRequest, type useTrips } from './useTrips'
type DB = ReturnType<typeof useTrips>

export function Modal({
  children,
  title,
  close,
  extra = '',
}: {
  children: ReactNode
  title: string
  close: () => void
  extra?: string
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = dialog.current!
    d.showModal()
    return () => d.close()
  }, [])
  return (
    <dialog
      ref={dialog}
      className={extra}
      aria-label={title}
      onCancel={close}
      onClick={(e) => {
        if (e.target === dialog.current) close()
      }}
    >
      <div className="dialog-content">
        <div className="dialog-header">
          <h2>{title}</h2>
          <button className="icon" onClick={close} aria-label="关闭窗口">
            <X size={21} />
          </button>
        </div>
        <div className="dialog-body">{children}</div>
      </div>
    </dialog>
  )
}
export function Account({
  db,
  done,
  reason,
  inviteToken,
  children,
}: {
  db: DB
  done: (msg: string, tripId?: string) => void
  reason: string
  inviteToken?: string
  children?: ReactNode
}) {
  const [register, setRegister] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function run(action: () => Promise<void | string | undefined>, msg: string) {
    setError('')
    setBusy(true)
    try {
      const joined = await action()
      done(msg, joined || undefined)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        const get = (k: string) => String(data.get(k) || '')
        if (db.user) void run(() => db.password(get('current'), get('password')), '密码已更新')
        else
          void run(
            () => db.login(register, get('username'), get('password'), get('inviteCode'), inviteToken),
            register ? '注册成功' : '登录成功',
          )
      }}
    >
      {!db.user ? (
        <>
          <div className="switch">
            <button
              type="button"
              className={!register ? 'active' : ''}
              onClick={() => {
                setRegister(false)
                setError('')
              }}
            >
              登录
            </button>
            <button
              type="button"
              className={register ? 'active' : ''}
              onClick={() => {
                setRegister(true)
                setError('')
              }}
            >
              注册
            </button>
          </div>
          <p className="subtext">{reason || '登录后可跨设备保存行程，使用 AI 旅行助手和景点攻略。'}</p>
          <label className="field">
            用户名
            <input
              name="username"
              autoComplete="username"
              minLength={2}
              maxLength={64}
              placeholder="输入用户名"
              required
            />
          </label>
        </>
      ) : (
        <>
          <p className="subtext">
            当前账号 <b>{db.user.username}</b>
            {db.user.admin ? ' · 管理员' : ''}
          </p>
          {children}
          <label className="field">
            当前密码
            <input name="current" type="password" autoComplete="current-password" required />
          </label>
        </>
      )}
      <label className="field">
        {db.user ? '新密码' : '密码'}
        <input
          name="password"
          type="password"
          minLength={8}
          maxLength={128}
          autoComplete={db.user || register ? 'new-password' : 'current-password'}
          placeholder="至少 8 个字符"
          required
        />
      </label>
      {register && !db.user && !inviteToken && db.inviteRequired && (
        <label className="field">
          邀请码
          <input name="inviteCode" placeholder="向网站所有者索取邀请码" required />
        </label>
      )}
      {error && <span className="error-text">{error}</span>}
      <button className="btn primary" disabled={busy}>
        {busy && <LoaderCircle className="spin" size={17} />}
        {db.user ? '修改密码' : register ? '注册并登录' : '登录'}
      </button>
      {db.user && (
        <button type="button" className="btn" disabled={busy} onClick={() => run(db.logout, '已退出登录')}>
          <LogOut size={16} />
          退出登录
        </button>
      )}
    </form>
  )
}

type TripBackup = { format: 'mantu.trip'; version: 1; trip: Trip }
function RestoreBackup({ db, restored }: { db: DB; restored: (id: string) => void }) {
  const file = useRef<HTMLInputElement>(null)
  const [backup, setBackup] = useState<TripBackup>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function read(input: HTMLInputElement) {
    const source = input.files?.[0]
    input.value = ''
    if (!source || busy) return
    setError('')
    setBusy(true)
    try {
      if (source.size > 1536 * 1024) throw new Error()
      const data = JSON.parse(await source.text())
      if (
        data?.format !== 'mantu.trip' ||
        data.version !== 1 ||
        typeof data.trip?.title !== 'string' ||
        !Array.isArray(data.trip.days) ||
        !data.trip.days.length ||
        typeof data.trip.start !== 'string'
      )
        throw new Error()
      setBackup(data)
    } catch {
      setError('请从网盘或本机选择漫途导出的行程 JSON 文件，最大 1.5 MB。')
    } finally {
      setBusy(false)
    }
  }
  async function restore() {
    if (!backup || busy) return
    setError('')
    setBusy(true)
    try {
      const { trip } = await tripRequest<{ trip: Trip }>('backups/restore', 'POST', backup, db.user)
      setBackup(undefined)
      try {
        await db.refresh()
      } catch {
        setError('副本已保存。请刷新页面查看，无需重复恢复。')
        return
      }
      restored(trip.id)
    } catch (e) {
      setError(e instanceof Error ? e.message : '恢复失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="restore-backup">
      <input
        ref={file}
        type="file"
        accept=".json,application/json"
        aria-label="选择行程备份"
        hidden
        onChange={(e) => void read(e.currentTarget)}
      />
      {backup ? (
        <div className="backup-preview">
          <b>{backup.trip.title.slice(0, 300)}</b>
          <p className="subtext">
            {backup.trip.start.slice(0, 10)} · {backup.trip.days.length} 天
          </p>
          <p className="subtext">恢复为新的私人旅行，原行程和共享设置保持不变。</p>
          <div className="form-actions">
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                setBackup(undefined)
                setError('')
              }}
            >
              取消
            </button>
            <button className="btn primary" disabled={busy} onClick={restore}>
              {busy ? '恢复中…' : '恢复为私人副本'}
            </button>
          </div>
        </div>
      ) : (
        <button className="text-button" disabled={busy} onClick={() => file.current?.click()}>
          <Import size={16} />
          从备份恢复旅行
        </button>
      )}
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
export function Library({
  db,
  open,
  create,
  remove,
  importTrips,
  restored,
}: {
  db: DB
  open: (t: Trip) => void
  create: () => void
  remove: (t: Trip) => void
  importTrips: () => void
  restored: (id: string) => void
}) {
  return (
    <div className="library">
      <div className="library-toolbar">
        <p className="subtext">{db.user ? '账号中的旅行' : '仅保存在这个浏览器中'}</p>
        <button className="btn primary" onClick={create}>
          <Plus size={16} />
          新建旅行
        </button>
      </div>
      {db.user && <RestoreBackup key={db.user.id} db={db} restored={restored} />}
      {db.user && db.guestTrips.length > 0 && (
        <button className="text-button" onClick={importTrips}>
          <Import size={16} />
          导入本机行程（{db.guestTrips.length}）
        </button>
      )}
      {db.trips.map((t) => (
        <div key={t.id} className="lib-row">
          <button onClick={() => open(t)}>
            <img loading="lazy" src={photo(t.cover)} alt="" />
            <span>
              <b>
                {t.title}
                {t === sample ? ' · 示例' : ''}
              </b>
              <small>
                {dateRange(t)} ·{' '}
                {t.shared ? (
                  <span className="shared-flag">
                    {t.role === 'owner' ? '我共享的' : t.role === 'editor' ? '共同编辑' : '仅查看'}
                  </span>
                ) : (
                  countStops(t) + ' 个地点'
                )}
              </small>
            </span>
            <ChevronRight size={17} />
          </button>
          {t !== sample && (!t.role || t.role === 'owner') && (
            <button className="icon" title="删除旅行" aria-label={'删除' + t.title} onClick={() => remove(t)}>
              <Trash2 size={16} />
            </button>
          )}
        </div>
      ))}
      {!db.trips.some((t) => t.id === sample.id) && (
        <button className="text-button" onClick={() => open({ ...sample, id: uid() })}>
          添加京都示例行程
        </button>
      )}
    </div>
  )
}
export function LocalImport({ db, done }: { db: DB; done: () => void }) {
  const [ids, setIds] = useState<string[]>(db.guestTrips.map((t) => t.id))
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <div className="form">
      <p className="subtext">选择要复制到当前账号的行程。本机数据将保留，已存在的行程会另存一份。</p>
      {db.guestTrips.map((t) => (
        <label key={t.id} className="check-row">
          <input
            type="checkbox"
            checked={ids.includes(t.id)}
            onChange={(e) => setIds(e.target.checked ? [...ids, t.id] : ids.filter((id) => id !== t.id))}
          />
          {t.title}
        </label>
      ))}
      {err && <div className="error-text">{err}</div>}
      <button
        className="btn primary"
        disabled={busy || !ids.length}
        onClick={async () => {
          setBusy(true)
          try {
            await db.importGuest(ids)
            done()
          } catch (e) {
            setErr((e as Error).message)
            setBusy(false)
          }
        }}
      >
        导入 {ids.length} 份行程
      </button>
    </div>
  )
}
export function Checklist({ trip, save }: { trip: Trip; save: (t: Trip) => void }) {
  const [text, setText] = useState('')
  const viewer = trip.role === 'viewer'
  const list = trip.checklist
  const done = list.filter((c) => c.done).length
  return (
    <div className="form">
      <div className="subtext">
        {trip.title} · 已准备 {done} / {list.length} 件
      </div>
      <div className="progress">
        <div style={{ width: (done / (list.length || 1)) * 100 + '%' }} />
      </div>
      <div>
        {list.map((c) => (
          <div className="check-wrap" key={c.id}>
            <label className={'check-row' + (c.done ? ' done' : '')}>
              <input
                type="checkbox"
                disabled={viewer}
                checked={c.done}
                onChange={() =>
                  save({ ...trip, checklist: list.map((v) => (v === c ? { ...v, done: !c.done } : v)) })
                }
              />
              {c.text}
            </label>
            {!viewer && (
              <button
                className="icon"
                title="删除物品"
                onClick={() => save({ ...trip, checklist: list.filter((v) => v !== c) })}
              >
                <X size={15} />
              </button>
            )}
          </div>
        ))}
      </div>
      {viewer ? (
        <p className="subtext">仅查看 · 清单由创建者和编辑者共同维护。</p>
      ) : (
        <form
          className="append"
          onSubmit={(e) => {
            e.preventDefault()
            if (text.trim()) {
              save({ ...trip, checklist: [...list, { id: uid(), text: text.trim(), done: false }] })
              setText('')
            }
          }}
        >
          <input
            value={text}
            placeholder="添加要带的物品"
            maxLength={100}
            onChange={(e) => setText(e.target.value)}
          />
          <button className="btn primary" disabled={!text.trim()}>
            <Plus size={17} />
            添加
          </button>
        </form>
      )}
    </div>
  )
}
export function Export({ trip, db }: { trip: Trip; db: DB }) {
  const [copied, setCopied] = useState(false)
  const [err, setErr] = useState('')
  const [saving, setSaving] = useState(false)
  function download(name: string, blob: Blob) {
    const a = document.createElement('a')
    a.download = name
    a.href = URL.createObjectURL(blob)
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  async function backup() {
    setSaving(true)
    setErr('')
    try {
      const saved = await db.ensureSaved(trip)
      const data = await tripRequest<TripBackup>(
        'backups/' + encodeURIComponent(saved.id),
        'GET',
        undefined,
        db.user,
      )
      download(data.trip.title + '.json', new Blob([JSON.stringify(data)], { type: 'application/json' }))
    } catch (e) {
      setErr(e instanceof Error ? e.message : '下载备份失败，请稍后重试')
    } finally {
      setSaving(false)
    }
  }
  const content = tripText(trip)
  return (
    <div className="form">
      <pre className="export-preview">{content}</pre>
      {err && (
        <span className="error-text" role="alert">
          {err}
        </span>
      )}
      {db.user && trip.role === 'owner' && (
        <button className="text-button" onClick={backup} disabled={saving}>
          <Download size={15} />
          {saving ? '正在准备备份…' : '下载可恢复的行程备份（JSON）'}
        </button>
      )}
      <div className="form-actions">
        <button
          className="btn"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(content)
              setCopied(true)
            } catch {
              setErr('浏览器未允许复制，请从预览中选择文本。')
            }
          }}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
          {copied ? '已复制' : '复制'}
        </button>
        <button
          className="btn primary"
          onClick={() => {
            download(trip.title + '.txt', new Blob([content], { type: 'text/plain;charset=utf-8' }))
          }}
        >
          <Download size={15} />
          下载行程
        </button>
      </div>
    </div>
  )
}
