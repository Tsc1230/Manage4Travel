import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronRight, KeyRound, LoaderCircle, SlidersHorizontal, Trash2 } from 'lucide-react'
import { Modal } from './Dialogs'
import './ai-control.css'

type Mode = 'site' | 'personal'
type Profile = { configured: boolean; protocol: string; model: string; effort: string }
type Settings = {
  revision: number
  mode: Mode
  codex?: boolean
  site: Profile & { models: string[] }
  personal: Profile & { provider: string }
  providers: { name: string; url: string; protocol: string }[]
}
const levels: Record<string, string> = { auto: '自动', low: '低', medium: '中', high: '高', xhigh: '极高' }
// Remember only the version last seen in this tab. Never cache the key.
const revisions = new Map<number, number>()
export const aiRevision = (userId: number) => revisions.get(userId)
async function settings(userId: number, body?: object, remove = false): Promise<Settings> {
  const response = await fetch('/api/ai-settings' + (remove ? '/remove' : ''), {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'X-Roam-User': String(userId) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
    cache: 'no-store',
  }).catch(() => {
    throw new Error('无法连接服务器，请稍后重试')
  })
  const data = await response.json().catch(() => null)
  if (!response.ok || !data) throw new Error(data?.error || '无法读取 AI 设置')
  revisions.set(userId, Math.max(data.revision, revisions.get(userId) ?? 0))
  return data
}

export function AIControl({
  userId,
  busy = false,
  guide = false,
  onChange,
}: {
  userId: number
  busy?: boolean
  guide?: boolean
  onChange?: (revision: number, profile: Profile, codex: boolean) => void
}) {
  const [data, setData] = useState<Settings>()
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    setFailed(false)
    settings(userId)
      .then((next) => {
        if (active) {
          setData(next)
          onChange?.(next.revision, next[next.mode], next.codex === true)
        }
      })
      .catch(() => {
        if (active) setFailed(true)
      })
    return () => {
      active = false
    }
  }, [userId, retry])
  const choice = data?.[data.mode]
  const personal = data?.mode === 'personal'
  return (
    <>
      <button
        type="button"
        className="ai-control"
        aria-label="模型与 API"
        title="选择模型、推理强度和 API"
        disabled={busy}
        onClick={() => {
          setOpen(true)
          if (failed) setRetry((n) => n + 1)
        }}
      >
        <SlidersHorizontal size={15} />
        <span>模型与 API</span>
        <strong>
          {!data ? (
            failed ? (
              '读取失败，点击重试'
            ) : (
              '读取中…'
            )
          ) : choice?.configured ? (
            <>
              <span>{choice.model}</span>
              {' · ' + levels[choice.effort]}
            </>
          ) : (
            '设置个人密钥'
          )}
        </strong>
        {personal ? (
          <span className="own-key">个人</span>
        ) : guide && choice?.configured ? (
          <span>3 点</span>
        ) : null}
        <ChevronRight size={15} />
      </button>
      {open &&
        data &&
        createPortal(
          <Modal title="模型与 API" extra="ai-options" close={() => setOpen(false)}>
            <Options
              userId={userId}
              data={data}
              close={() => setOpen(false)}
              done={(next) => {
                setOpen(false)
                setData(next)
                onChange?.(next.revision, next[next.mode], next.codex === true)
                window.dispatchEvent(new Event('roam-quota'))
              }}
            />
          </Modal>,
          document.body,
        )}
    </>
  )
}

function Options({
  userId,
  data,
  close,
  done,
}: {
  userId: number
  data: Settings
  close: () => void
  done: (next: Settings) => void
}) {
  const [mode, setMode] = useState<Mode>(data.site.configured ? data.mode : 'personal')
  const [site, setSite] = useState(data.site)
  const [personal, setPersonal] = useState(data.personal)
  const [apiKey, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const own = mode === 'personal'
  const current = own ? personal : site
  const retained = personal.configured && personal.provider === data.personal.provider
  const allowed = data.providers.some((p) => p.url === personal.provider)
  function change(name: 'model' | 'effort', value: string) {
    if (own) setPersonal({ ...personal, [name]: value })
    else setSite({ ...site, [name]: value })
  }
  async function save(remove = false) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const revision = data.revision
      const next = await settings(
        userId,
        remove
          ? { revision }
          : {
              mode,
              revision,
              model: current.model.trim(),
              effort: current.effort,
              ...(own && { provider: personal.provider, protocol: personal.protocol, apiKey: apiKey.trim() }),
            },
        remove,
      )
      setKey('')
      done(next)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  if (confirm)
    return (
      <div className="form">
        <p>
          删除服务器上保存的个人 API 密钥和模型设置？
          {data.site.configured ? '之后将使用站点额度。' : '再次使用 AI 前需要重新配置。'}
        </p>
        <small>删除不会撤销服务商处的密钥。</small>
        {error && <p className="error-text">{error}</p>}
        <div className="form-actions">
          <button type="button" className="btn" disabled={busy} onClick={() => setConfirm(false)}>
            取消
          </button>
          <button type="button" className="btn danger" disabled={busy} onClick={() => save(true)}>
            确认删除
          </button>
        </div>
      </div>
    )
  return (
    <form
      className="form ai-fields"
      onSubmit={(e) => {
        e.preventDefault()
        e.stopPropagation()
        void save()
      }}
    >
      <div className="switch">
        {(['site', 'personal'] as Mode[]).map((m) => (
          <button
            type="button"
            key={m}
            className={mode === m ? 'active' : ''}
            aria-pressed={mode === m}
            disabled={busy || (m === 'site' && !site.configured)}
            onClick={() => {
              setMode(m)
              setKey('')
              setError('')
            }}
          >
            {m === 'site' ? (site.configured ? '站点额度' : '站点未配置') : '个人 API'}
          </button>
        ))}
      </div>
      {own && (
        <>
          <label className="field">
            服务商
            <select
              value={personal.provider}
              required
              onChange={(e) => {
                const provider = e.target.value
                const protocol = data.providers.find((p) => p.url === provider)!.protocol
                setKey('')
                setPersonal(
                  provider === data.personal.provider
                    ? data.personal
                    : { ...personal, provider, protocol, model: '', effort: 'auto' },
                )
              }}
            >
              {!allowed && (
                <option value={personal.provider} disabled>
                  原服务已停用，请切换
                </option>
              )}
              {data.providers.map((p) => (
                <option key={p.url} value={p.url}>
                  {p.name}
                </option>
              ))}
            </select>
            <small className="ai-url">{personal.provider}</small>
          </label>
          <label className="field">
            接口
            <select
              value={personal.protocol}
              onChange={(e) => setPersonal({ ...personal, protocol: e.target.value })}
            >
              <option value="responses">Responses</option>
              <option value="chat">Chat Completions</option>
            </select>
          </label>
          <label className="field">
            <span>
              <KeyRound size={14} /> API 密钥
            </span>
            <input
              type="password"
              required={!retained}
              autoComplete="new-password"
              spellCheck={false}
              maxLength={1024}
              minLength={8}
              value={apiKey}
              onChange={(e) => setKey(e.target.value)}
              placeholder={retained ? '已加密保存，留空继续使用' : '填写此服务商的个人密钥'}
            />
          </label>
        </>
      )}
      <label className="field">
        模型
        {own ? (
          <input
            value={personal.model}
            onChange={(e) => change('model', e.target.value)}
            placeholder="填写服务商提供的模型 ID"
            maxLength={150}
            spellCheck={false}
            required
          />
        ) : (
          <select value={site.model} onChange={(e) => change('model', e.target.value)}>
            {site.models.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        )}
      </label>
      <div className="field">
        <span>推理强度</span>
        <div className="effort" role="group" aria-label="推理强度">
          {Object.entries(levels).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={current.effort === value}
              onClick={() => change('effort', value)}
            >
              {label}
            </button>
          ))}
        </div>
        <small>
          {current.effort === 'auto'
            ? '由模型决定。遇到参数不兼容时，请选择自动。'
            : '强度越高，通常等待越久，服务商的费用也可能增加。'}
        </small>
      </div>
      <div className="ai-disclosure">
        {own
          ? '密钥将加密保存在本网站服务器。行程与对话会发送至所选服务商，费用由个人 API 承担，不扣站点点数。'
          : '对话和攻略共用此设置。对话每次 1 点，联网攻略每次 3 点，失败退回。'}
        {current.protocol === 'chat' ? (
          <b>
            本应用的 Chat Completions 仅支持对话。读取链接、联网搜索和查攻略需要支持网页搜索的 Responses 接口。
          </b>
        ) : (
          <b>对话可按需联网、读取公开链接。模型和服务商需支持网页搜索、工具调用与来源引用。</b>
        )}
      </div>
      {error && (
        <div role="alert" className="error-text">
          {error}
        </div>
      )}
      <div className="form-actions">
        {data.personal.configured && (
          <button
            type="button"
            className="text-button danger"
            disabled={busy}
            onClick={() => {
              setError('')
              setConfirm(true)
            }}
          >
            <Trash2 size={14} />
            删除密钥
          </button>
        )}
        <button type="button" className="btn" onClick={close} disabled={busy}>
          取消
        </button>
        <button type="submit" className="btn primary" disabled={busy || (own && !allowed)}>
          {busy ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />} 保存设置
        </button>
      </div>
    </form>
  )
}
