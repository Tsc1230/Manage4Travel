import { useEffect, useState } from 'react'
import { BellRing, Check, Mail, RefreshCw, ShieldCheck, Users } from 'lucide-react'
import { tripRequest, type useTrips } from './useTrips'
import { dateRange, type Trip } from './model'
import { Account } from './Dialogs'
import { Sharing } from './Sharing'
import './mail.css'
type DB = ReturnType<typeof useTrips>
type Job = {
  id: number
  recipient: string
  status: 'sent' | 'queued' | 'failed' | 'cancelled' | 'sending'
  kind: 'verify' | 'test' | 'invite' | 'reminder'
  created: number
  code: string | null
}
type Config = { provider?: string; email?: string; ready: boolean; jobs: Job[] }
type Rule = { tripId: string; time: string; zone: string; daily: boolean; before: number }
type Reminders = { email: string | null; ready: boolean; jobs: Job[]; items: Rule[] }
const providers = {
  '163': '网易 163',
  '126': '网易 126',
  qq: 'QQ 邮箱',
  exmail: '腾讯企业邮',
  aliyun: '阿里邮箱',
  gmail: 'Gmail',
  outlook: 'Outlook',
}
const zoneNames: Record<string, string> = {
  'Asia/Shanghai': '中国 · 北京',
  'Asia/Seoul': '韩国 · 首尔',
  'Asia/Tokyo': '日本 · 东京',
  'Asia/Bangkok': '泰国 · 曼谷',
  'Asia/Singapore': '新加坡',
  'Europe/Paris': '法国 · 巴黎',
  'Europe/London': '英国 · 伦敦',
  'Australia/Sydney': '澳大利亚 · 悉尼',
  'America/Los_Angeles': '美国 · 洛杉矶',
  'America/New_York': '美国 · 纽约',
}
const defaultZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
const zones = Array.from(
  new Set([...Object.keys(zoneNames), defaultZone, ...(Intl.supportedValuesOf?.('timeZone') || [])]),
)
const stamp = (v: number) =>
  new Date(v).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const names = { verify: '验证邮箱', test: '发信测试', invite: '行程邀请', reminder: '行程提醒' }
const status = {
  sent: '已交给邮件服务商',
  failed: '发送失败',
  queued: '等待发送',
  sending: '发送中',
  cancelled: '已取消',
}
function Outbox({ jobs, refresh }: { jobs: Job[]; refresh: () => void }) {
  return (
    <div className="outbox">
      <div className="mail-title">
        <b>最近发信</b>
        <button className="text-button" type="button" onClick={refresh}>
          <RefreshCw size={13} />
          刷新
        </button>
      </div>
      {!jobs.length && <p className="subtext">暂时没有发信记录。</p>}
      {jobs.map((j) => (
        <div className="job" key={j.id}>
          <span>
            <b>{names[j.kind]}</b>
            <small>{j.recipient}</small>
          </span>
          <span className={j.status === 'failed' ? 'error-text' : j.status === 'sent' ? 'success' : ''}>
            {status[j.status]}
            <small>{j.code || stamp(j.created)}</small>
          </span>
        </div>
      ))}
    </div>
  )
}
function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [msg, setMsg] = useState('')
  async function run(task: () => Promise<void>, success = '') {
    setBusy(true)
    setError('')
    setMsg('')
    try {
      await task()
      setMsg(success)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const feedback = error ? (
    <p className="error-text" role="alert">
      {error}
    </p>
  ) : msg ? (
    <p role="status" className="success">
      {msg}
    </p>
  ) : null
  return { busy, run, feedback }
}
export function MailSettings({ db }: { db: DB }) {
  const [status, setStatus] = useState<Config>()
  const [editing, setEditing] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const { run, busy, feedback } = useAction()
  async function load() {
    setStatus(await tripRequest<Config>('admin/mail'))
  }
  useEffect(() => {
    void run(load)
  }, [])
  return (
    <div className="form mail-content">
      <div className="mail-info">
        <Mail size={20} />
        <div>
          <b>{status?.ready ? '发信服务已开启' : status ? '发信服务未开启' : '读取配置…'}</b>
          <small>{status?.email || '配置发信服务后，可以发送行程邀请和出行提醒。'}</small>
        </div>
      </div>
      {status && (
        <>
          {editing || !status.ready ? (
            <form
              className="form"
              onSubmit={(e) => {
                e.preventDefault()
                const data = Object.fromEntries(new FormData(e.currentTarget))
                void run(async () => {
                  await tripRequest('admin/mail', 'POST', data)
                  setEditing(false)
                  await load()
                  await db.refresh()
                }, '邮件服务已通过验证并启用。')
              }}
            >
              <label className="field">
                邮件服务商
                <select name="provider" defaultValue={status.provider || '163'}>
                  {Object.entries(providers).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                发信邮箱
                <input type="email" name="email" autoComplete="off" defaultValue={status.email} required />
              </label>
              <label className="field">
                SMTP 授权码
                <input
                  type="password"
                  name="pass"
                  placeholder="请使用邮箱的独立授权码"
                  autoComplete="new-password"
                  required
                />
              </label>
              <p className="subtext">验证 SMTP 登录成功后才会替换发信配置。授权码加密保存在服务器上。</p>
              <div className="form-actions">
                {status.ready && (
                  <button type="button" className="btn" onClick={() => setEditing(false)}>
                    取消
                  </button>
                )}
                <button className="btn primary" disabled={busy}>
                  {busy ? '正在验证…' : '验证并启用'}
                </button>
              </div>
            </form>
          ) : confirm ? (
            <div className="form">
              <p>关闭发信将取消待发送的邮件。已注册的朋友仍可通过站内邀请加入。</p>
              <div className="form-actions">
                <button className="btn" onClick={() => setConfirm(false)}>
                  取消
                </button>
                <button
                  className="btn danger"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await tripRequest('admin/mail/disable', 'POST', {})
                      await load()
                      await db.refresh()
                      setConfirm(false)
                    })
                  }
                >
                  确认关闭
                </button>
              </div>
            </div>
          ) : (
            <>
              <p className="subtext">测试邮件仅发送至上方发信邮箱。每分钟最多测试一次。</p>
              <div className="mail-buttons">
                <button
                  className="btn primary"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await tripRequest('admin/mail/test', 'POST', {})
                      await load()
                    }, '测试邮件已交给邮件服务商，请检查收件箱。')
                  }
                >
                  {busy ? '请稍候…' : '发送测试邮件'}
                </button>
                <button className="btn" disabled={busy} onClick={() => setEditing(true)}>
                  更换邮箱
                </button>
                <button className="text-button danger" disabled={busy} onClick={() => setConfirm(true)}>
                  关闭发信
                </button>
              </div>
            </>
          )}
        </>
      )}
      {feedback}
      {status && <Outbox jobs={status.jobs} refresh={() => run(load)} />}
    </div>
  )
}
function ReminderForm({ trip, db }: { trip: Trip; db: DB }) {
  const [data, setData] = useState<Reminders>()
  const [mode, setMode] = useState(false)
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [sent, setSent] = useState(false)
  const [rule, setRule] = useState<Rule>({
    tripId: trip.id,
    before: 0,
    daily: false,
    time: '08:00',
    zone: defaultZone,
  })
  const { run, busy, feedback } = useAction()
  const saved = data?.items.find((r) => r.tripId === trip.id)
  async function load(reset = false) {
    const fresh = await tripRequest<Reminders>('reminders')
    setData(fresh)
    const item = fresh.items.find((r) => r.tripId === trip.id)
    if (reset && item) setRule(item)
  }
  useEffect(() => {
    void run(() => load(true))
  }, [trip.id])
  const active = rule.before > 0 || rule.daily
  return (
    <div className="form mail-content">
      {data && (
        <>
          {data.email && !mode ? (
            <div className="mail-info">
              <ShieldCheck size={21} />
              <div>
                <b>{data.email}</b>
                <small>已验证 · 仅接收你开启的提醒</small>
              </div>
              <button className="text-button" type="button" onClick={() => setMode(true)}>
                更换
              </button>
            </div>
          ) : (
            data.ready && (
              <form
                className="form"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (!sent)
                    void run(async () => {
                      await tripRequest('email/request', 'POST', { email })
                      setSent(true)
                    }, '验证码已加入发送队列，10 分钟内有效。')
                  else
                    void run(async () => {
                      await tripRequest('email/verify', 'POST', { email, code })
                      await db.refresh()
                      await load()
                      setMode(false)
                      setSent(false)
                      setCode('')
                    }, '邮箱已验证。')
                }}
              >
                <label className="field">
                  接收提醒的邮箱
                  <input
                    type="email"
                    required
                    placeholder="输入你的邮箱"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => {
                      setSent(false)
                      setEmail(e.target.value)
                    }}
                  />
                </label>
                {sent && (
                  <label className="field">
                    验证码
                    <input
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      required
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                      placeholder="6 位验证码"
                    />
                  </label>
                )}
                <div className="mail-buttons">
                  <button className="btn primary" disabled={busy}>
                    {sent ? '确认绑定' : '发送验证码'}
                  </button>
                  {sent && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await tripRequest('email/request', 'POST', { email })
                        }, '验证码已重新加入发送队列。')
                      }
                    >
                      重新发送
                    </button>
                  )}
                  {data.email && (
                    <button className="btn" type="button" onClick={() => setMode(false)}>
                      取消
                    </button>
                  )}
                </div>
              </form>
            )
          )}
          {!data.ready && <p className="subtext">邮件服务未开启，请联系管理员。站内邀请仍然可用。</p>}
          {!mode && data.email && (
            <div className="form">
              <div className="mail-title">
                <div>
                  <b>{trip.title}</b>
                  <small>{dateRange(trip)}</small>
                </div>
                <span>{saved ? '已开启' : '未开启'}</span>
              </div>
              <label className="field">
                出发前提醒
                <select
                  value={rule.before}
                  onChange={(e) => setRule({ ...rule, before: Number(e.target.value) })}
                >
                  <option value={0}>不提醒</option>
                  {[1, 3, 7].map((n) => (
                    <option key={n} value={n}>
                      出发前 {n} 天
                    </option>
                  ))}
                </select>
              </label>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={rule.daily}
                  onChange={(e) => setRule({ ...rule, daily: e.target.checked })}
                />
                旅行期间每天发送当天行程
              </label>
              <div className="pair">
                <label className="field">
                  发送时间
                  <input
                    type="time"
                    required
                    value={rule.time}
                    onChange={(e) => setRule({ ...rule, time: e.target.value })}
                  />
                </label>
                <label className="field">
                  时区
                  <select value={rule.zone} onChange={(e) => setRule({ ...rule, zone: e.target.value })}>
                    {zones.map((z) => (
                      <option key={z} value={z}>
                        {zoneNames[z] || z}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <p className="subtext">
                邮件包含当天地点、时间和待准备物品数量。按所选时区发送，每趟旅行每天最多一封。
              </p>
              <button
                disabled={busy || (!active && !saved) || !rule.time || (active && !data.ready)}
                className="btn primary"
                onClick={() =>
                  run(
                    async () => {
                      if (active) await db.ensureSaved(trip)
                      await tripRequest('reminders', 'POST', rule)
                      await load()
                    },
                    active ? '提醒设置已保存。' : '已关闭本次旅行的提醒。',
                  )
                }
              >
                {active ? '保存提醒' : '关闭本次旅行的提醒'}
              </button>
            </div>
          )}
        </>
      )}
      {feedback}
      {data && <Outbox jobs={data.jobs} refresh={() => run(() => load())} />}
    </div>
  )
}
type SharedProps = { trip: Trip; db: DB; open: (id: string) => void; close: () => void }
export function Notifications(props: SharedProps) {
  const count = props.db.invitations.length
  const [inbox, setInbox] = useState(count > 0)
  return (
    <div className="form">
      <div className="switch">
        <button className={inbox ? 'active' : ''} onClick={() => setInbox(true)}>
          <Users size={16} />
          协作邀请{count ? ' (' + count + ')' : ''}
        </button>
        <button className={!inbox ? 'active' : ''} onClick={() => setInbox(false)}>
          <BellRing size={16} />
          邮箱提醒
        </button>
      </div>
      {inbox ? (
        <Sharing {...props} inbox />
      ) : (
        <ReminderForm db={props.db} trip={props.trip} key={props.trip.id} />
      )}
    </div>
  )
}
type Preview = { ownerName: string; title: string; email: string; role: string; expiresAt: number }
export function InviteLanding({ token, db, open }: { token: string; db: DB; open: (id: string) => void }) {
  const [info, setInfo] = useState<Preview>()
  const { run, feedback, busy } = useAction()
  useEffect(() => {
    void run(async () => setInfo(await tripRequest<Preview>('invitations/preview', 'POST', { token })))
  }, [token])
  return (
    <div className="form">
      {info && (
        <>
          <div className="mail-info">
            <Users size={24} />
            <div>
              <b>
                {info.ownerName} 邀你加入「{info.title}」
              </b>
              <small>
                {info.role === 'editor' ? '可编辑' : '仅查看'} · {info.email} · {stamp(info.expiresAt)} 前有效
              </small>
            </div>
          </div>
          {!db.user ? (
            <Account
              db={db}
              reason="已有账号请登录后确认加入，也可以直接用此邀请注册新账号。"
              inviteToken={token}
              done={(_, tripId) => {
                if (tripId) open(tripId)
              }}
            />
          ) : (
            <>
              <p className="subtext">
                当前账号为 {db.user.username}。
                {db.user.email ? '请使用已绑定受邀邮箱的账号。' : '确认后将为当前账号绑定受邀邮箱。'}
              </p>
              <button
                disabled={busy}
                className="btn primary"
                onClick={() =>
                  run(async () => {
                    const result = await tripRequest<{ tripId: string }>('invitations/accept', 'POST', {
                      token,
                    })
                    await db.refresh()
                    open(result.tripId)
                  })
                }
              >
                <Check size={16} />
                接受邀请
              </button>
              <button disabled={busy} className="text-button" onClick={() => run(db.logout)}>
                切换账号
              </button>
            </>
          )}
        </>
      )}
      {feedback}
    </div>
  )
}
