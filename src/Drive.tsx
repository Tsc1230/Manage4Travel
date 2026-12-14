import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, CloudUpload, Copy, ExternalLink, FileJson, LoaderCircle, RefreshCw } from 'lucide-react'
import { tripRequest } from './useTrips'
import './drive.css'

type DriveStatus = {
  configured: boolean
  managedByEnv: boolean
  connected: boolean
  redirectUrl: string
  lastSuccess: number | null
  error: string
  pending: boolean
  folderUrl?: string
}
type Credentials = { clientId: string; clientSecret: string }
type Action = 'connect' | 'config' | 'backup' | 'disconnect' | 'refresh'

function googleLink(raw: string | undefined, origin: string) {
  if (!raw || !URL.canParse(raw)) return
  const url = new URL(raw)
  if (url.protocol === 'https:' && url.origin === origin && !url.username && !url.password) return url.href
}

function DriveSetup({
  redirectUrl,
  busy,
  save,
}: {
  redirectUrl: string
  busy: boolean
  save: (body: Credentials) => void
}) {
  const redirect = useRef<HTMLInputElement>(null)
  const id = useRef<HTMLInputElement>(null)
  const password = useRef<HTMLInputElement>(null)
  const upload = useRef<HTMLInputElement>(null)
  const [reading, setReading] = useState(false)
  const [feedback, setFeedback] = useState('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(redirectUrl)
      setFeedback('已复制回调地址。')
    } catch {
      redirect.current?.focus()
      redirect.current?.select()
      setFeedback('请手动复制已选中的回调地址。')
    }
  }
  async function importJSON(input: HTMLInputElement) {
    const file = input.files?.[0]
    input.value = ''
    if (!file || reading || busy) return
    setReading(true)
    if (id.current) id.current.value = ''
    if (password.current) password.current.value = ''
    setFeedback('')
    try {
      if (file.size > 128 * 1024) throw new Error()
      const web = JSON.parse(await file.text())?.web
      if (
        typeof web?.client_id !== 'string' ||
        !web.client_id.trim() ||
        typeof web.client_secret !== 'string' ||
        !web.client_secret.trim()
      )
        throw new Error()
      if (!id.current || !password.current) return
      id.current.value = web.client_id.trim()
      password.current.value = web.client_secret.trim()
      setFeedback(
        Array.isArray(web.redirect_uris) && !web.redirect_uris.includes(redirectUrl)
          ? '文件中没有本站回调地址，请先在 Google Cloud 添加。'
          : '已读取客户端信息，请确认后保存。',
      )
    } catch {
      setFeedback('请使用 Google Cloud 下载的 Web 应用 OAuth 客户端 JSON 文件。')
    } finally {
      setReading(false)
    }
  }
  return (
    <form
      className="drive-setup"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault()
        if (busy || reading || !password.current || !id.current) return
        const clientId = id.current.value.trim(),
          clientSecret = password.current.value.trim()
        if (!clientId || !clientSecret) {
          setFeedback('请填写客户端 ID 和密钥。')
          return
        }
        password.current.value = ''
        setFeedback('')
        save({ clientId, clientSecret })
      }}
    >
      <p>
        在{' '}
        <a target="_blank" rel="noreferrer" href="https://console.cloud.google.com/">
          Google Cloud <ExternalLink size={12} />
        </a>{' '}
        启用 Google Drive API，创建「Web 应用」类型的 OAuth 客户端。将下方地址添加到已获授权的重定向 URI。
      </p>
      <div className="drive-redirect">
        <input
          ref={redirect}
          aria-label="回调地址"
          value={redirectUrl}
          readOnly
          onFocus={(e) => e.currentTarget.select()}
        />
        <button type="button" aria-label="复制回调地址" title="复制回调地址" onClick={copy}>
          <Copy size={15} />
          复制
        </button>
      </div>
      <input
        type="file"
        hidden
        ref={upload}
        aria-label="选择 OAuth 客户端 JSON"
        accept=".json,application/json"
        onChange={(e) => void importJSON(e.currentTarget)}
        disabled={busy || reading}
      />
      <button type="button" className="btn" disabled={busy || reading} onClick={() => upload.current?.click()}>
        <FileJson size={15} />
        导入客户端 JSON
      </button>
      <label className="field">
        客户端 ID
        <input
          ref={id}
          required
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          disabled={busy || reading}
          placeholder="也可直接粘贴客户端 ID"
        />
      </label>
      <label className="field">
        客户端密钥
        <input
          ref={password}
          type="password"
          required
          autoComplete="off"
          disabled={busy || reading}
          placeholder="仅提交给本站服务器"
        />
      </label>
      {feedback && <p role="status">{feedback}</p>}
      <button className="btn primary" type="submit" disabled={busy || reading}>
        保存配置
      </button>
    </form>
  )
}

function DrivePanel({ admin, expanded }: { admin: boolean; expanded: boolean }) {
  const region = useId()
  const [status, setStatus] = useState<DriveStatus>()
  const [open, setOpen] = useState(expanded)
  const [editing, setEditing] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState<Action>()
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  const generation = useRef(0)
  const run = useCallback(async (action: Action, body?: Credentials) => {
    const request = ++generation.current
    setBusy(action)
    setError('')
    setFeedback('')
    try {
      if (action === 'connect') {
        const result = await tripRequest<{ url: string }>('drive/connect', 'POST', {})
        if (request !== generation.current) return
        const link = googleLink(result.url, 'https://accounts.google.com')
        if (!link) throw new Error('Google 授权地址无效，请稍后重试。')
        window.location.assign(link)
        return
      }
      const next =
        action === 'refresh'
          ? await tripRequest<DriveStatus>('drive')
          : await tripRequest<DriveStatus>('drive/' + action, 'POST', body ?? {})
      if (request !== generation.current) return
      setStatus(next)
      if (!next.connected) setConfirm(false)
      if (action === 'disconnect') setFeedback('已停止备份。云端已有文件会保留。')
      if (action === 'config') {
        setEditing(false)
        setFeedback(next.connected ? '已更新配置。' : '已保存配置。请连接你的 Google 账号。')
      }
    } catch (e) {
      if (request === generation.current) setError((e as Error).message)
    } finally {
      if (request === generation.current) setBusy(undefined)
    }
  }, [])
  useEffect(() => {
    void run('refresh')
    return () => {
      generation.current++
    }
  }, [run])
  const pending = !!status?.connected && status.pending && !status.error
  useEffect(() => {
    if (!open || !pending || busy || error) return
    const timer = window.setTimeout(() => void run('refresh'), 5000)
    return () => window.clearTimeout(timer)
  }, [open, pending, busy, error, run])
  const state =
    error || status?.error
      ? '需检查'
      : !status
        ? '读取中'
        : !status.configured
          ? '待配置'
          : !status.connected
            ? '未连接'
            : pending
              ? '备份中'
              : '已连接'
  const folder = googleLink(status?.folderUrl, 'https://drive.google.com')
  return (
    <section className="drive-card">
      <button
        className="drive-head"
        type="button"
        aria-label="Google Drive 自动备份"
        aria-expanded={open}
        aria-controls={region}
        onClick={(e) => {
          const head = e.currentTarget
          if (!open) requestAnimationFrame(() => head.scrollIntoView({ block: 'start' }))
          setOpen(!open)
          setConfirm(false)
        }}
      >
        <CloudUpload size={18} />
        <strong>Google Drive 自动备份</strong>
        <small>{state}</small>
        <ChevronDown size={15} />
      </button>
      <div id={region} hidden={!open}>
        {open && (
          <div className="drive-body">
            <p>自动备份你创建的行程和封面，内容有变动时更新。不包含对话或他人共享给你的行程。</p>
            {status?.connected ? (
              <>
                <div className="drive-last" role="status">
                  <span>
                    {pending ? '正在等待备份完成…' : status.lastSuccess ? '上次备份成功' : '尚无成功备份'}
                  </span>
                  {status.lastSuccess && (
                    <time dateTime={new Date(status.lastSuccess).toISOString()}>
                      {new Date(status.lastSuccess).toLocaleString('zh-CN', {
                        dateStyle: 'medium',
                        timeStyle: 'short',
                      })}
                    </time>
                  )}
                </div>
                {folder && (
                  <a href={folder} target="_blank" rel="noreferrer" className="drive-folder">
                    打开备份文件夹 <ExternalLink size={14} />
                  </a>
                )}
                {confirm ? (
                  <>
                    <p>断开后将停止自动备份，云端已有文件会保留。</p>
                    <div className="drive-actions">
                      <button type="button" className="btn" onClick={() => setConfirm(false)}>
                        取消
                      </button>
                      <button
                        type="button"
                        className="btn danger"
                        disabled={!!busy}
                        onClick={() => void run('disconnect')}
                      >
                        确认断开
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="drive-actions">
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!!busy || pending}
                      onClick={() => void run('backup')}
                    >
                      <CloudUpload size={15} />
                      立即备份
                    </button>
                    <button
                      type="button"
                      className="text-button"
                      disabled={!!busy}
                      onClick={() => setConfirm(true)}
                    >
                      断开连接
                    </button>
                  </div>
                )}
              </>
            ) : status?.configured ? (
              <button
                type="button"
                className="btn primary"
                disabled={!!busy}
                onClick={() => void run('connect')}
              >
                连接 Google Drive <ExternalLink size={14} />
              </button>
            ) : (
              status &&
              (admin && !status.managedByEnv ? (
                <DriveSetup
                  redirectUrl={status.redirectUrl}
                  busy={!!busy}
                  save={(body) => void run('config', body)}
                />
              ) : (
                <p>
                  {admin
                    ? '请检查服务器上的 Google OAuth 客户端 ID 和密钥。'
                    : '本站尚未配置 Google Drive，请联系管理员。'}
                </p>
              ))
            )}
            {admin && status?.configured && !status.managedByEnv && (
              <>
                <button
                  type="button"
                  className="text-button drive-refresh"
                  disabled={!!busy}
                  onClick={() => setEditing(!editing)}
                >
                  {editing ? '取消修改' : '修改 Google OAuth 配置'}
                </button>
                {editing && (
                  <DriveSetup
                    redirectUrl={status.redirectUrl}
                    busy={!!busy}
                    save={(body) => void run('config', body)}
                  />
                )}
              </>
            )}
            {(error || status?.error) && (
              <p role="alert" className="error-text">
                {error || status?.error}
              </p>
            )}
            {feedback && <p role="status">{feedback}</p>}
            <button
              type="button"
              aria-label="刷新备份状态"
              className="text-button drive-refresh"
              disabled={!!busy}
              onClick={() => void run('refresh')}
            >
              {busy ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}刷新状态
            </button>
          </div>
        )}
      </div>
    </section>
  )
}

export function DriveBackup({
  userId,
  admin,
  expanded,
}: {
  userId: number
  admin: boolean
  expanded: boolean
}) {
  return <DrivePanel key={userId + ':' + expanded} admin={admin} expanded={expanded} />
}
