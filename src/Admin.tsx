import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CheckCircle2, ChevronDown, Database, LoaderCircle, RefreshCw, Sparkles } from 'lucide-react'
import './admin.css'

type Costs = { chat: number; guide: number }
type Balance = {
  personal: boolean
  disabled: boolean
  limit: number
  used: number
  remaining: number
  available: number
  resetAt: number
  costs: Costs
}
type Member = {
  id: number
  username: string
  verified: boolean
  admin: boolean
  disabled: boolean
  used: number
  limit: number
  custom: boolean
  sessions: number
}
type Dashboard = {
  day: string
  limit: number
  used: number
  costs: Costs
  defaults: { admin: number; member: number }
  members: Member[]
  stats: { healthy: boolean; dbBytes: number; trips: number; tripBytes: number }
  usage: {
    at: number
    username: string
    kind: 'chat' | 'guide'
    points: number
    status: 'charged' | 'pending' | 'refunded'
  }[]
  history: {
    at: number
    actor: string | null
    target: string | null
    action: string
    label: string
    previous: number | null
    current: number | null
  }[]
}

async function request<T>(userId: number, path: string, body?: object) {
  const res = await fetch('/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'X-Roam-User': String(userId) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  }).catch(() => {
    throw new Error('无法连接服务器，请检查网络后重试')
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data)
    throw Object.assign(new Error(data?.error || '请求失败，请重试'), { status: res.status })
  return data as T
}

export function Quota({ userId, busy = false }: { userId: number; busy?: boolean }) {
  const [quota, setQuota] = useState<Balance>()
  const [error, setError] = useState('')
  useEffect(() => {
    let serial = 0
    let timer = 0
    async function refresh() {
      const current = ++serial
      try {
        const next = await request<Balance>(userId, 'quota')
        if (current !== serial) return
        setQuota(next)
        setError('')
        window.clearTimeout(timer)
        timer = window.setTimeout(refresh, Math.max(10000, next.resetAt - Date.now() + 1000))
      } catch (e) {
        if (current === serial) setError((e as Error).message)
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('roam-quota', refresh)
    return () => {
      serial++
      window.clearTimeout(timer)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('roam-quota', refresh)
    }
  }, [userId, busy])
  return (
    <button
      type="button"
      className="quota-status"
      onClick={() => window.dispatchEvent(new Event('roam-quota'))}
      title={error || '北京时间每天零点重置，点击刷新额度'}
    >
      <Sparkles size={14} />
      {error ? (
        '额度读取失败，点击重试'
      ) : !quota ? (
        '查询额度…'
      ) : quota.disabled || !quota.limit ? (
        'AI 功能已关闭'
      ) : quota.personal ? (
        '个人 API 计费 · 不消耗站点点数'
      ) : (
        <>
          今日可用 {quota.available} / {quota.limit} 点
          {quota.available < quota.remaining ? '（受全站限制）' : ''}
          <span>
            对话 {quota.costs.chat} 点 · 攻略 {quota.costs.guide} 点
          </span>
        </>
      )}
    </button>
  )
}

function size(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / 1024 ** 2).toFixed(1) + ' MB'
}
const time = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Asia/Shanghai',
  hour12: false,
})
type Save = (path: string, body: object) => void

function Limit({
  label,
  value,
  busy,
  save,
}: {
  label: string
  value: number
  busy: boolean
  save: (n: number) => void
}) {
  const [draft, setDraft] = useState(String(value))
  return (
    <form
      className="admin-limit"
      onSubmit={(e) => {
        e.preventDefault()
        save(Number(draft))
      }}
    >
      <label className="field">
        {label}
        <input
          type="number"
          min={0}
          max={1000000}
          inputMode="numeric"
          required
          step={1}
          value={draft}
          disabled={busy}
          onChange={(e) => setDraft(e.currentTarget.value)}
        />
      </label>
      <button className="btn primary" disabled={busy || draft === '' || Number(draft) === value}>
        保存额度
      </button>
    </form>
  )
}

function Overview({ data, busy, save }: { data: Dashboard; busy: boolean; save: Save }) {
  const { stats, limit, used, members, costs } = data
  return (
    <div className="form">
      <div className="admin-spend">
        <div className="admin-row">
          <h3>今日 AI 用量</h3>
          <small>{data.day} · 北京时间</small>
        </div>
        <strong>
          {used} <span>/ {limit} 点</span>
        </strong>
        <div className="progress">
          <div style={{ width: Math.min(100, (100 * used) / Math.max(1, limit)) + '%' }} />
        </div>
        <p>
          {!limit ? '全站 AI 已关闭' : used >= limit ? '今日全站额度已用完' : `全站剩余 ${limit - used} 点`} ·
          对话 {costs.chat} 点 · 攻略 {costs.guide} 点
        </p>
      </div>
      <Limit
        label="全站每日额度（点）"
        key={limit}
        value={limit}
        busy={busy}
        save={(n) => save('settings', { limit: n })}
      />
      <p className="hint">每天零点重置。设为 0 会关闭全站 AI。进行中的请求会预扣点数，失败后退回。</p>
      <div className="admin-stats">
        <div>
          <small>注册账号</small>
          <strong>{members.length}</strong>
        </div>
        <div>
          <small>已保存行程</small>
          <strong>{stats.trips}</strong>
        </div>
        <div>
          <small>行程总大小</small>
          <strong>{size(stats.tripBytes)}</strong>
        </div>
        <div>
          <small>数据库大小</small>
          <strong>{size(stats.dbBytes)}</strong>
        </div>
      </div>
      <div className="admin-row">
        <span>
          <Database size={15} /> SQLite 快速检查
        </span>
        <span className={stats.healthy ? 'admin-ok' : 'error-text'}>
          {stats.healthy ? (
            <>
              <CheckCircle2 size={15} /> 正常
            </>
          ) : (
            '发现异常，请检查数据库'
          )}
        </span>
      </div>
    </div>
  )
}

function MemberTools({
  member: m,
  save,
  busy,
  base,
}: {
  member: Member
  save: Save
  busy: boolean
  base: number
}) {
  const [confirm, setConfirm] = useState<'revoke' | 'suspend' | null>(null)
  const submit = (body: object) => {
    setConfirm(null)
    save('members/' + m.id, body)
  }
  return (
    <div className="admin-tools">
      <div className="hint">
        {m.verified ? '已验证邮箱' : '未绑定邮箱'} · {m.sessions} 个登录会话 · 默认每天 {base} 点
      </div>
      <Limit
        key={m.limit}
        label="个人每日额度（点）"
        value={m.limit}
        busy={busy}
        save={(limit) => submit({ limit })}
      />
      <div className="admin-row">
        <button className="text-button" disabled={busy || !m.custom} onClick={() => submit({ limit: null })}>
          恢复默认额度
        </button>
        {m.limit > 0 && (
          <button className="text-button" disabled={busy} onClick={() => submit({ limit: 0 })}>
            关闭此账号的 AI
          </button>
        )}
      </div>
      {!m.admin && (
        <>
          {confirm ? (
            <div role="alert">
              <p>
                {confirm === 'suspend'
                  ? '停用后将退出所有设备，保留行程，恢复后才可登录。'
                  : '此账号的所有设备都需要重新登录。'}
              </p>
              <div className="form-actions">
                <button className="btn" onClick={() => setConfirm(null)}>
                  取消
                </button>
                <button
                  className="btn danger"
                  disabled={busy}
                  onClick={() => submit(confirm === 'suspend' ? { disabled: true } : { revoke: true })}
                >
                  {confirm === 'suspend' ? '确认停用' : '确认退出'}
                </button>
              </div>
            </div>
          ) : (
            <div className="admin-row">
              {!m.disabled && (
                <button className="btn" disabled={busy || !m.sessions} onClick={() => setConfirm('revoke')}>
                  退出所有设备
                </button>
              )}
              {m.disabled ? (
                <button className="btn" disabled={busy} onClick={() => submit({ disabled: false })}>
                  恢复账号
                </button>
              ) : (
                <button className="text-button danger" disabled={busy} onClick={() => setConfirm('suspend')}>
                  停用账号
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}

function Members({ data, busy, save }: { data: Dashboard; busy: boolean; save: Save }) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<number>()
  const members = data.members.filter((m) => m.username.toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <div>
      <label className="field">
        <input
          type="search"
          aria-label="搜索成员"
          placeholder="按用户名搜索"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {!members.length && <p className="admin-empty">未找到匹配成员</p>}
      {members.map((m) => (
        <div className="admin-member" key={m.id}>
          <button
            className="admin-row"
            aria-expanded={open === m.id}
            onClick={() => setOpen(open === m.id ? undefined : m.id)}
          >
            <span>
              <b>{m.username}</b>
              {m.admin && <em>管理员</em>}
              {m.disabled && <em className="danger">已停用</em>}
            </span>
            <small>
              {m.limit ? `已用 ${m.used} / ${m.limit} 点` : 'AI 已关闭'} <ChevronDown size={16} />
            </small>
          </button>
          {open === m.id && (
            <MemberTools
              member={m}
              busy={busy}
              save={save}
              base={m.admin ? data.defaults.admin : data.defaults.member}
            />
          )}
        </div>
      ))}
    </div>
  )
}

function Logs({ data }: { data: Dashboard }) {
  const [manage, setManage] = useState(false)
  return (
    <div>
      <div className="admin-row admin-log-tabs">
        <button className={manage ? '' : 'text-button'} onClick={() => setManage(false)}>
          AI 调用
        </button>
        <button className={manage ? 'text-button' : ''} onClick={() => setManage(true)}>
          管理操作
        </button>
        <small>最近 50 条 · 北京时间</small>
      </div>
      {!(manage ? data.history : data.usage).length && <div className="admin-empty">暂无记录</div>}
      {manage
        ? data.history.map((h, i) => (
            <div key={i} className="admin-line">
              <div>
                <b>{h.actor || '已注销'}</b> {h.label}
                {h.target ? ' · ' + h.target : ''}
                {['site', 'limit'].includes(h.action) && (
                  <span>
                    　{h.previous ?? '默认'} → {h.current ?? '默认'}
                  </span>
                )}
              </div>
              <small>{time.format(h.at)}</small>
            </div>
          ))
        : data.usage.map((h, i) => (
            <div key={i} className="admin-line">
              <div>
                <b>{h.username}</b> · {h.kind === 'guide' ? '攻略' : '对话'} · {h.points} 点
                <em>{{ charged: '已扣除', refunded: '已退回', pending: '处理中' }[h.status]}</em>
              </div>
              <small>{time.format(h.at)}</small>
            </div>
          ))}
    </div>
  )
}

export function Admin({ userId, mailSettings }: { userId: number; mailSettings: ReactNode }) {
  const [data, setData] = useState<Dashboard>()
  const [tab, setTab] = useState('概览')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const serial = useRef(0)
  async function load(path = '', body?: object) {
    const n = ++serial.current
    setBusy(true)
    setNotice('')
    setError('')
    try {
      const next = await request<Dashboard>(userId, path ? 'admin/' + path : 'admin', body)
      if (n !== serial.current) return
      setData(next)
      if (body) {
        setNotice('设置已更新')
        window.dispatchEvent(new Event('roam-quota'))
      }
    } catch (e) {
      if (n !== serial.current) return
      if ([401, 403, 409].includes((e as { status: number }).status)) setData(undefined)
      setError((e as Error).message)
    } finally {
      if (n === serial.current) setBusy(false)
    }
  }
  useEffect(() => {
    setData(undefined)
    void load()
    return () => {
      serial.current++
    }
  }, [userId])
  return (
    <section className="admin-panel">
      <div className="admin-row">
        <div className="switch">
          {['概览', '成员', '日志', '邮件'].map((t) => (
            <button
              type="button"
              key={t}
              aria-pressed={tab === t}
              className={tab === t ? 'active' : ''}
              onClick={() => {
                setTab(t)
                setNotice('')
                if (t === '日志' && !busy) void load()
              }}
            >
              {t}
            </button>
          ))}
        </div>
        <button className="icon" title="刷新管理数据" disabled={busy} onClick={() => void load()}>
          <RefreshCw size={17} className={busy ? 'spin' : ''} />
        </button>
      </div>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="admin-ok">
          {notice}
        </p>
      )}
      {busy && !data && (
        <div className="admin-empty">
          <LoaderCircle size={20} className="spin" />
        </div>
      )}
      {data &&
        (tab === '概览' ? (
          <Overview data={data} busy={busy} save={load} />
        ) : tab === '成员' ? (
          <Members data={data} busy={busy} save={load} />
        ) : tab === '日志' ? (
          <Logs data={data} />
        ) : (
          mailSettings
        ))}
    </section>
  )
}
