import { useEffect, useState, type FormEvent } from 'react'
import {
  Check,
  ChevronDown,
  History,
  Inbox,
  LoaderCircle,
  LogOut,
  Mail,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import { dateRange, photo, type Trip } from './model'
import { tripRequest, type Invitation, type useTrips } from './useTrips'
import './sharing.css'

type DB = ReturnType<typeof useTrips>
type Role = Invitation['role']
type Member = { id: number; username: string; role: 'owner' | Role }
type SentInvite = { id: number; username?: string; email?: string; role: Role; expiresAt: number }
type Revision = { version: number; title: string; updatedAt: number; editedBy: string }
type Details = { members: Member[]; invitations: SentInvite[]; history: Revision[]; mailReady: boolean }
type Props = { trip: Trip; db: DB; open: (tripId: string) => void; close: () => void; inbox?: boolean }
type Confirm = {
  title: string
  description: string
  submit: string
  action: () => Promise<void>
  danger?: boolean
}
const roles = { owner: '创建者', editor: '可编辑', viewer: '仅查看' }
const message = (error: unknown) => (error instanceof Error ? error.message : '操作未完成，请重试')
const date = (ms: number) =>
  new Date(ms).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })

function RoleChoice({
  label,
  value,
  change,
  disabled,
}: {
  label: string
  value: Role
  change: (role: Role) => void
  disabled: boolean
}) {
  return (
    <label className="share-role">
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(e) => change(e.target.value as Role)}
      >
        <option value="viewer">仅查看</option>
        <option value="editor">可编辑</option>
      </select>
      <ChevronDown size={14} />
    </label>
  )
}

export function Sharing(props: Props) {
  return <SharePanel key={props.db.user?.id + '/' + (props.inbox ? 'inbox' : props.trip.id)} {...props} />
}

function SharePanel({ trip, db, open, close, inbox = false }: Props) {
  const user = db.user
  const owner = !trip.role || trip.role === 'owner'
  const path = 'trips/' + encodeURIComponent(trip.id)
  const [history, setHistory] = useState(false)
  const [email, setEmail] = useState(false)
  const [recipient, setRecipient] = useState('')
  const [role, setRole] = useState<Role>('viewer')
  const [details, setDetails] = useState<Details>()
  const [busy, setBusy] = useState(false)
  const [retry, setRetry] = useState(0)
  const [problem, setProblem] = useState('')
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [confirm, setConfirm] = useState<Confirm>()
  const mailReady = details?.mailReady ?? db.mailReady

  useEffect(() => {
    if (inbox || !user || !trip.version) return
    let disposed = false
    let reading = false
    async function read() {
      if (reading || disposed) return
      reading = true
      try {
        const data = await tripRequest<Details>(path + '/sharing', 'GET', undefined, user)
        if (!disposed) {
          setDetails(data)
          setProblem('')
        }
      } catch (e) {
        if (!disposed) setProblem(message(e))
      } finally {
        reading = false
      }
    }
    void read()
    const timer = window.setInterval(() => {
      if (!document.hidden) void read()
    }, 9000)
    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [inbox, path, trip.version, trip.role, trip.shared, user?.id, retry])

  async function act(task: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError('')
    setSuccess('')
    try {
      await task()
      setConfirm(undefined)
    } catch (e) {
      setError(message(e))
    } finally {
      setRetry((n) => n + 1)
      setBusy(false)
    }
  }
  function ask(next: Confirm) {
    setError('')
    setSuccess('')
    setConfirm(next)
  }
  function invite(e: FormEvent) {
    e.preventDefault()
    const to = recipient.trim()
    if (!to) return
    void act(async () => {
      const saved = await db.ensureSaved(trip)
      if (saved.id !== trip.id || saved.role !== 'owner') throw new Error('请确认当前行程的邀请权限')
      const { channel } = await tripRequest<{ channel: 'email' | 'inbox' }>(
        path + '/invite',
        'POST',
        { role, [email ? 'email' : 'username']: to },
        user,
      )
      setRecipient('')
      setSuccess(channel === 'email' ? '邀请邮件已加入发送队列。' : '邀请已发送至对方的漫途收件箱。')
      await db.refresh()
    })
  }
  async function update(endpoint: string, method: string, body?: unknown) {
    await tripRequest(path + endpoint, method, body, user)
    await db.refresh()
  }
  function restore(revision: Revision) {
    ask({
      title: '恢复到第 ' + revision.version + ' 版？',
      description:
        '将恢复 ' +
        date(revision.updatedAt) +
        ' 的行程和清单。所有同行人都会看到恢复后的内容，当前版本也会保留在历史中。',
      submit: '确认恢复',
      action: async () => {
        const saved = await db.ensureSaved(trip)
        if (saved.version !== trip.version) throw new Error('行程有新修改，请重新选择要恢复的版本。')
        await update('/restore', 'POST', { version: trip.version, restoreVersion: revision.version })
        setSuccess('已恢复第 ' + revision.version + ' 版的内容。')
      },
    })
  }

  if (!user) return <p className="subtext">请先登录后再与同行人共享行程。</p>
  if (confirm)
    return (
      <div className="form share-confirm">
        <h3>{confirm.title}</h3>
        <p>{confirm.description}</p>
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button
            disabled={busy}
            className="btn"
            onClick={() => {
              setConfirm(undefined)
              setError('')
            }}
          >
            取消
          </button>
          <button
            disabled={busy}
            className={'btn ' + (confirm.danger ? 'danger' : 'primary')}
            onClick={() => act(confirm.action)}
          >
            {confirm.submit}
          </button>
        </div>
      </div>
    )

  const feedback = (
    <>
      {busy && (
        <div className="share-message" role="status">
          <LoaderCircle size={15} className="spin" />
          正在处理…
        </div>
      )}
      {error && (
        <div role="alert" className="error-text">
          {error}
        </div>
      )}
      {!busy && !error && success && (
        <div className="share-message" role="status">
          <Check size={15} />
          {success}
        </div>
      )}
      {problem && (
        <div role="alert" className="error-text">
          {problem}{' '}
          <button className="text-button" onClick={() => setRetry((n) => n + 1)}>
            重试
          </button>
        </div>
      )}
    </>
  )

  if (inbox)
    return (
      <div className="sharing">
        {feedback}
        {db.invitations.length === 0 && (
          <div className="share-empty">
            <Inbox size={32} />
            暂无待处理的邀请
          </div>
        )}
        {db.invitations.map((inv) => (
          <div className="share-invite" key={inv.id}>
            <h3>{inv.title}</h3>
            <p>
              {inv.ownerName} 邀你一起规划旅行 · {roles[inv.role]}
            </p>
            <small>{date(inv.expiresAt)} 到期</small>
            <div className="form-actions">
              <button
                className="btn"
                disabled={busy}
                onClick={() =>
                  ask({
                    title: '拒绝这份邀请？',
                    description: '拒绝后，需要创建者再次邀请你加入「' + inv.title + '」。',
                    submit: '确认拒绝',
                    danger: true,
                    action: async () => {
                      await tripRequest('invitations/decline', 'POST', { id: inv.id }, user)
                      await db.refresh()
                      setSuccess('已拒绝邀请。')
                    },
                  })
                }
              >
                拒绝
              </button>
              <button
                className="btn primary"
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    const { tripId } = await tripRequest<{ tripId: string }>(
                      'invitations/accept',
                      'POST',
                      { id: inv.id },
                      user,
                    )
                    await db.refresh()
                    open(tripId)
                  })
                }
              >
                接受邀请
              </button>
            </div>
          </div>
        ))}
      </div>
    )

  const members =
    details?.members ??
    (!trip.version ? [{ id: user.id, username: user.username, role: 'owner' as const }] : [])
  const sent = details?.invitations ?? []
  const versions = (details?.history ?? []).filter((revision) => revision.version !== trip.version)
  const loading = !details && !!trip.version && !problem
  return (
    <div className="sharing">
      <div className="share-heading">
        <img src={photo(trip.cover)} alt="" />
        <div>
          <h3>{trip.title}</h3>
          <small>
            {dateRange(trip)} · {roles[trip.role || 'owner']}
          </small>
        </div>
      </div>
      {owner && (
        <div className="switch share-tabs">
          <button className={!history ? 'active' : ''} onClick={() => setHistory(false)}>
            <Users size={16} />
            同行人
          </button>
          <button className={history ? 'active' : ''} onClick={() => setHistory(true)}>
            <History size={16} />
            版本历史
          </button>
        </div>
      )}
      {owner && !history && (
        <form className="share-new" onSubmit={invite}>
          <div className="share-caption">
            <b>邀请同行人</b>
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setEmail(!email)
                setRecipient('')
                setError('')
                setSuccess('')
              }}
            >
              {email ? <UserPlus size={15} /> : <Mail size={15} />}
              {email ? '用用户名邀请' : '用邮箱邀请'}
            </button>
          </div>
          <div className="share-fields">
            <label className="field">
              <input
                value={recipient}
                type={email ? 'email' : 'text'}
                required
                autoComplete="off"
                aria-label={email ? '同行人邮箱' : '同行人用户名'}
                placeholder={email ? '输入邮箱地址' : '输入漫途用户名'}
                maxLength={email ? 254 : 64}
                onChange={(e) => setRecipient(e.target.value)}
              />
            </label>
            <RoleChoice label="邀请权限" value={role} change={setRole} disabled={busy} />
            <button className="btn primary" disabled={busy || !recipient.trim()}>
              发送邀请
            </button>
          </div>
          <small>
            {email
              ? mailReady
                ? '对方会收到一封带有加入链接的邀请邮件。'
                : '尚未配置邮件服务。已绑定邮箱的用户仍可在漫途收件箱收到邀请。'
              : '邀请将发送至对方的漫途收件箱，接受后即可查看行程和清单。'}
          </small>
        </form>
      )}
      {feedback}
      {loading ? (
        <div className="share-empty">
          <LoaderCircle size={22} className="spin" />
          正在加载…
        </div>
      ) : owner && history ? (
        <div className="share-list">
          <b>当前版本{trip.version ? ' · 第 ' + trip.version + ' 版' : ''}</b>
          {versions.length ? (
            versions.map((v) => (
              <div key={v.version} className="share-row">
                <div className="share-person">
                  <b>
                    第 {v.version} 版 · {v.title}
                  </b>
                  <small>
                    {v.editedBy} · {date(v.updatedAt)}
                  </small>
                </div>
                <button className="text-button" disabled={busy} onClick={() => restore(v)}>
                  恢复此版
                </button>
              </div>
            ))
          ) : (
            <p className="subtext">保存修改后，可以在这里恢复之前的行程。</p>
          )}
        </div>
      ) : (
        <>
          <div className="share-list">
            <b>同行人 · {members.length}</b>
            {members.map((member) => (
              <div key={member.id} className="share-row">
                <span className="share-avatar" aria-hidden>
                  {member.username[0]?.toUpperCase()}
                </span>
                <div className="share-person">
                  {member.username}
                  {member.id === user.id && '（我）'}
                </div>
                {owner && member.role !== 'owner' ? (
                  <>
                    <RoleChoice
                      label={member.username + '的权限'}
                      value={member.role}
                      disabled={busy}
                      change={(role) =>
                        act(async () => {
                          await update('/members/' + member.id, 'PATCH', { role })
                          setSuccess('已将权限改为“' + roles[role] + '”。')
                        })
                      }
                    />
                    <button
                      className="icon"
                      title="移除同行人"
                      disabled={busy}
                      aria-label={'移除' + member.username}
                      onClick={() =>
                        ask({
                          title: '移除同行人？',
                          description: member.username + ' 将失去这份行程的访问权限。',
                          danger: true,
                          submit: '确认移除',
                          action: async () => {
                            await update('/members/' + member.id, 'DELETE')
                            setSuccess('已移除同行人。')
                          },
                        })
                      }
                    >
                      <X size={17} />
                    </button>
                  </>
                ) : (
                  <span className="share-tag">{roles[member.role]}</span>
                )}
              </div>
            ))}
          </div>
          {owner && sent.length > 0 && (
            <div className="share-list">
              <b>等待接受 · {sent.length}</b>
              {sent.map((inv) => (
                <div key={inv.id} className="share-row">
                  <div className="share-person">
                    {inv.email || inv.username}
                    <small>
                      {roles[inv.role]} · {date(inv.expiresAt)} 到期
                    </small>
                  </div>
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() =>
                      ask({
                        title: '撤销这份邀请？',
                        description: '撤销后，' + (inv.email || inv.username) + ' 将无法通过此次邀请加入。',
                        danger: true,
                        submit: '确认撤销',
                        action: async () => {
                          await update('/invitations/' + inv.id, 'DELETE')
                          setSuccess('已撤销邀请。')
                        },
                      })
                    }
                  >
                    撤销邀请
                  </button>
                </div>
              ))}
            </div>
          )}
          {!owner && (
            <div className="share-footer">
              <span className="subtext">
                {trip.role === 'viewer'
                  ? '需要修改行程？请联系创建者开通编辑权限。'
                  : '你的修改会同步给所有同行人。'}
              </span>
              <button
                className="text-button danger"
                disabled={busy}
                onClick={() =>
                  ask({
                    title: '退出本次旅行？',
                    description: '退出后，你将无法访问「' + trip.title + '」。创建者可以再次邀请你。',
                    danger: true,
                    submit: '确认退出',
                    action: async () => {
                      await db.ensureSaved(trip)
                      await update('/leave', 'POST', {})
                      close()
                    },
                  })
                }
              >
                <LogOut size={15} />
                退出旅行
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
