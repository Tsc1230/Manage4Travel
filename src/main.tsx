import { AIControl } from './AIControl'
import { DriveBackup } from './Drive'
import { useEffect, useState, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import {
  CalendarDays,
  Bell,
  Users,
  ShieldCheck,
  X,
  Check,
  CircleAlert,
  ClipboardCheck,
  CloudCheck,
  Download,
  List,
  LoaderCircle,
  Luggage,
  Map,
  MapPinPlus,
  Plus,
  Sparkles,
  UserRound,
} from 'lucide-react'
import { TripMap, type Focus } from './TripMap'
import { Admin, Quota } from './Admin'
import { Sharing } from './Sharing'
import { MailSettings, Notifications, InviteLanding } from './Mail'
import { Timeline } from './Timeline'
import { Search } from './Search'
import { Account, Checklist, Export, Library, LocalImport, Modal } from './Dialogs'
import { TripEditor, StopEditor } from './Editors'
import { Chat, GuidePanel, useGuides } from './Agent'
import { useTrips } from './useTrips'
import { type Trip, type Stop, type Place } from './model'
import './style.css'
import './dialogs.css'
type Panel =
  | 'admin'
  | 'share'
  | 'notifications'
  | 'invitation'
  | 'library'
  | 'create'
  | 'edit'
  | 'add'
  | 'stop'
  | 'delete'
  | 'deleteTrip'
  | 'account'
  | 'check'
  | 'export'
  | 'import'
  | 'guide'
  | 'chat'
  | null
const screen = window.matchMedia('(max-width:760px)')
function App() {
  const db = useTrips()
  const [id, setId] = useState('')
  const trip = db.trips.find((t) => t.id === id) ?? db.trips[0]
  const [tab, setTab] = useState(0)
  const day = Math.min(tab, trip.days.length - 1)
  const [panel, setPanel] = useState<Panel>(null)
  const [token, setToken] = useState('')
  const afterLogin = useRef<Panel>(null)
  const tripLink = useRef('')
  const [reason, setReason] = useState('')
  const [toDelete, setToDelete] = useState<Trip>()
  const [focus, setFocus] = useState<Focus | null>(null)
  const [draft, setDraft] = useState<Focus>()
  const [hover, onHover] = useState<string>()
  const [picking, setPicking] = useState(false)
  const [compact, setCompact] = useState(screen.matches)
  const [mapView, setMapView] = useState(false)
  const [toast, setToast] = useState('')
  const timer = useRef(0)
  const [err, setErr] = useState('')
  const [driveView, setDriveView] = useState('')
  useEffect(() => {
    const resize = () => setCompact(screen.matches)
    screen.addEventListener('change', resize)
    return () => screen.removeEventListener('change', resize)
  }, [])
  useEffect(() => {
    if (!db.ready) return
    function navigate() {
      const hash = new URLSearchParams(location.hash.slice(1))
      if (hash.has('drive')) {
        setDriveView(hash.get('drive') || 'setup')
        history.replaceState(null, '', location.pathname + location.search)
        setPanel('account')
        if (!db.user) {
          afterLogin.current = 'account'
          setReason('请登录后设置 Google Drive 自动备份。')
        }
        return
      }
      const token = hash.get('invite')
      const target = hash.get('trip')
      if (!token && !target) return
      history.replaceState(null, '', location.pathname + location.search)
      if (token) {
        setToken(token)
        setPanel('invitation')
      } else if (target) {
        if (db.user) openById(target)
        else {
          tripLink.current = target
          setReason('登录后打开这份行程。')
          setPanel('account')
        }
      }
    }
    navigate()
    window.addEventListener('hashchange', navigate)
    return () => window.removeEventListener('hashchange', navigate)
  }, [db.ready, db.user?.id])
  useEffect(() => {
    if (db.ready && id !== trip.id) setId(trip.id)
    if (!db.ready) return
    setPanel((p) => (p && ['edit', 'add', 'stop', 'delete', 'check', 'guide', 'chat'].includes(p) ? null : p))
    setFocus(null)
    setDraft(undefined)
    setPicking(false)
  }, [trip.id, db.user?.id])
  useEffect(() => {
    if (trip.role === 'viewer') {
      setPanel((p) => (p && ['edit', 'add', 'stop', 'delete'].includes(p) ? null : p))
    }
    if (focus?.id) {
      const index = trip.days.findIndex((d) => d.stops.some((s) => s.id === focus.id))
      const item = trip.days[index]?.stops.find((s) => s.id === focus.id)
      if (!item) setFocus(null)
      else if (item !== focus.place) setFocus({ place: item, day: index, id: item.id })
    }
  }, [trip.version, trip.role])
  useEffect(() => {
    document.title = trip.title + ' · 漫途'
  }, [trip.title])
  useEffect(() => {
    setErr('')
  }, [panel])
  function notify(msg: string) {
    setToast(msg)
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setToast(''), 2400)
  }
  const close = () => {
    setDriveView('')
    setToken('')
    afterLogin.current = null
    tripLink.current = ''
    setPanel(null)
  }
  function openById(id: string) {
    setId(id)
    changeDay(0)
    setMapView(false)
    close()
  }
  function access(to: 'notifications' | 'share') {
    if (db.user) setPanel(to)
    else {
      afterLogin.current = to
      setReason(
        to === 'share'
          ? '登录后可以邀请同行人一起规划行程。'
          : '登录后可查看同行邀请，设置出发和每日行程提醒。',
      )
      setPanel('account')
    }
  }
  function changeDay(n: number) {
    setTab(n)
    setPicking(false)
    setFocus(null)
    onHover(undefined)
  }
  function open(t: Trip) {
    if (!db.trips.includes(t)) db.save(t)
    setId(t.id)
    changeDay(0)
    setMapView(false)
    close()
  }
  function choose(s: Focus | null) {
    setFocus(s)
    setPicking(false)
    if (s && compact) setMapView(true)
    if (day === -1 && s?.day !== undefined) setTab(s.day)
  }
  function edit(p: Place, d: number, stopId?: string) {
    setDraft({ place: p, day: d, id: stopId })
    setPanel('stop')
  }
  function remove(s: Stop, d: number) {
    setDraft({ place: s, id: s.id, day: d })
    setPanel('delete')
  }
  const job = useGuides(db, notify)
  function ai(type: 'chat' | 'guide') {
    if (db.user) setPanel(type)
    else {
      setReason(
        type === 'guide'
          ? '登录后可搜索公开攻略、查看来源，并把结果保存在行程里。'
          : '登录后可让 AI 旅行助手根据你的想法调整行程。',
      )
      setPanel('account')
    }
  }
  function guide(s: Stop, d: number) {
    setDraft({ place: s, id: s.id, day: d })
    if (db.user && !s.guide && trip.role !== 'viewer') void job(trip, s, d).load()
    ai('guide')
  }
  const titles = {
    admin: '管理中心',
    share: '行程协作',
    notifications: '通知与提醒',
    invitation: '旅行邀请',
    library: '我的旅行',
    edit: '编辑旅行',
    create: '新建旅行',
    stop: draft?.id ? '编辑地点' : '添加地点',
    delete: '删除地点',
    deleteTrip: '删除旅行',
    add: '添加地点',
    account: db.user ? '账号设置' : '欢迎来到漫途',
    check: '出行清单',
    export: '导出行程',
    import: '导入本机行程',
    chat: 'AI 旅行助手',
    guide: '景点攻略',
  }
  if (!db.ready)
    return (
      <div className="splash">
        <img src="/mark.svg" alt="漫途" />
        <LoaderCircle className="spin" size={20} />
      </div>
    )
  return (
    <>
      <header className="topbar">
        <button
          className="brand"
          aria-label="漫途首页"
          onClick={() => {
            setMapView(false)
            changeDay(0)
          }}
        >
          <img src="/mark.svg" alt="" />
          漫途
        </button>
        <nav>
          <button
            className={!compact || !mapView ? 'current' : ''}
            onClick={() => {
              setMapView(false)
              setFocus(null)
              setPicking(false)
            }}
          >
            <CalendarDays />
            行程规划
          </button>
          <button onClick={() => setPanel('library')}>
            <Luggage />
            我的旅行
          </button>
          {compact && (
            <button
              className={'mobile-toggle' + (mapView ? ' current' : '')}
              onClick={() => {
                setMapView(!mapView)
                setPicking(false)
              }}
            >
              {mapView ? (
                <>
                  <List />
                  行程
                </>
              ) : (
                <>
                  <Map />
                  地图
                </>
              )}
            </button>
          )}
          <button onClick={() => setPanel('check')}>
            <ClipboardCheck />
            出行清单
          </button>
          {compact && (
            <button className="mobile-ai" aria-label="AI 旅行助手" onClick={() => ai('chat')}>
              <Sparkles />
              AI 助手
            </button>
          )}
        </nav>
        <div className="top-actions">
          {db.status === 'error' ? (
            <button className="error-text" title={db.error} onClick={db.retry}>
              <CircleAlert size={16} />
              重试保存
            </button>
          ) : (
            <div className="saved" title={db.user ? '行程会自动同步到账号' : '游客行程仅保存在当前浏览器'}>
              {db.status === 'saving' ? <LoaderCircle className="spin" size={17} /> : <CloudCheck size={18} />}
              {db.status === 'saving' ? '保存中' : db.user ? '已同步' : '已保存至本机'}
            </div>
          )}
          <button
            className="btn export-btn"
            title="导出行程"
            aria-label="导出行程"
            onClick={() => setPanel('export')}
          >
            <Download size={16} />
            <span>导出</span>
          </button>
          <button
            className="btn share-btn"
            aria-label="行程协作"
            title="邀请同行人"
            onClick={() => access('share')}
          >
            <Users size={17} />
            <span>协作</span>
          </button>
          <button className="btn primary new-trip" onClick={() => setPanel('create')}>
            <Plus size={17} />
            新建旅行
          </button>
          <span className="account-line" />
          {db.user?.admin && (
            <button
              className="admin-open"
              aria-label="管理中心"
              title="管理中心"
              onClick={() => setPanel('admin')}
            >
              <ShieldCheck size={18} />
              <span>管理</span>
            </button>
          )}
          <button
            className="noti-button"
            title="通知与提醒"
            aria-label="通知与提醒"
            onClick={() => access('notifications')}
          >
            <Bell size={19} />
            {db.invitations.length > 0 && <em>{db.invitations.length}</em>}
          </button>
          <button
            className={'account' + (db.user ? ' signed' : '')}
            title={db.user ? '账号设置' : '登录'}
            aria-label={db.user ? '账号设置' : '登录'}
            onClick={() => {
              setReason('')
              setPanel('account')
            }}
          >
            <span className="avatar">
              {db.user ? db.user.username[0].toUpperCase() : <UserRound size={18} />}
            </span>
            <span>{db.user?.username || '登录'}</span>
          </button>
        </div>
      </header>
      <main className={mapView ? 'map-view' : ''}>
        <Timeline
          trip={trip}
          day={day}
          changeDay={changeDay}
          save={db.save}
          editTrip={() => setPanel('edit')}
          add={() => setPanel('add')}
          edit={(s, d) => edit(s, d, s.id)}
          select={(s, d) => choose({ day: d, id: s.id, place: s })}
          guideBusy={(s, d) => job(trip, s, d).busy}
          guide={guide}
          remove={remove}
          activeId={focus?.id}
          hoverId={hover}
          onHover={onHover}
        />
        <TripMap
          changeDay={changeDay}
          onGuide={guide}
          trip={trip}
          day={day}
          focus={focus}
          pick={picking}
          onPick={setPicking}
          onSelect={choose}
          onEdit={edit}
          visible={!compact || mapView}
          hoverId={hover}
          onHover={onHover}
        />
        {!compact && (
          <button className="assistant-btn" onClick={() => ai('chat')}>
            <Sparkles size={19} fill="currentColor" />
            AI 旅行助手
          </button>
        )}
      </main>
      {db.status === 'error' && (
        <button className="sync-error" onClick={db.retry}>
          {db.error} · 重试
        </button>
      )}
      {db.notice && (
        <div className="notice-bar" role="status">
          {db.notice}
          <button aria-label="关闭提示" onClick={db.dismissNotice}>
            <X size={17} />
          </button>
        </div>
      )}
      {toast && (
        <div className="toast" role="status">
          <Check size={17} />
          {toast}
        </div>
      )}
      {panel && (!['admin', 'notifications', 'share'].includes(panel) || db.user) && (
        <Modal key={panel} title={titles[panel]} close={close} extra={panel + '-modal'}>
          {panel === 'invitation' && token && <InviteLanding token={token} db={db} open={openById} />}
          {panel === 'admin' && db.user?.admin && (
            <Admin userId={db.user.id} mailSettings={<MailSettings db={db} />} />
          )}
          {panel === 'notifications' && db.user && (
            <Notifications trip={trip} db={db} open={openById} close={close} />
          )}
          {panel === 'share' && db.user && (
            <Sharing trip={trip} db={db} key={trip.id} open={openById} close={close} />
          )}
          {panel === 'library' && (
            <Library
              db={db}
              open={open}
              create={() => setPanel('create')}
              remove={(t) => {
                setToDelete(t)
                setPanel('deleteTrip')
              }}
              importTrips={() => setPanel('import')}
              restored={(id) => {
                openById(id)
                notify('已恢复为新的私人旅行')
              }}
            />
          )}
          {(panel === 'create' || panel === 'edit') && (
            <TripEditor
              initial={panel === 'edit' ? trip : undefined}
              close={close}
              onSave={(t) => {
                if (panel === 'create') open(t)
                else {
                  db.save(t)
                  choose(null)
                  close()
                }
                notify(panel === 'create' ? '旅行已创建' : '旅行已更新')
              }}
            />
          )}
          {panel === 'add' && (
            <div className="add-content">
              <Search
                autoFocus
                placeholder="搜索城市、景点或地址"
                center={trip.days[day]?.stops.at(-1) || trip.destination}
                known={trip.days.flatMap((d) => d.stops)}
                select={(p) => edit(p, Math.max(0, day))}
              />
              <button
                className="btn"
                onClick={() => {
                  close()
                  choose(null)
                  setPicking(true)
                  setMapView(true)
                }}
              >
                <MapPinPlus size={16} />
                在地图上选点
              </button>
            </div>
          )}
          {panel === 'stop' && draft && (
            <StopEditor
              trip={trip}
              day={draft.day!}
              place={draft.place}
              id={draft.id}
              close={close}
              onDelete={() => setPanel('delete')}
              onSave={(t, d) => {
                db.save(t)
                changeDay(d)
                close()
                setMapView(false)
                notify(draft.id ? '地点已更新' : '已加入第 ' + (d + 1) + ' 天')
              }}
            />
          )}
          {panel === 'delete' && draft && (
            <div className="form">
              <p>确定从行程中删除「{draft.place.name}」吗？</p>
              <div className="form-actions">
                <button className="btn" onClick={close}>
                  取消
                </button>
                <button
                  className="btn danger"
                  onClick={() => {
                    db.save({
                      ...trip,
                      days: trip.days.map((d) => ({ stops: d.stops.filter((s) => s.id !== draft.id) })),
                    })
                    choose(null)
                    close()
                  }}
                >
                  确认删除
                </button>
              </div>
            </div>
          )}
          {panel === 'deleteTrip' && toDelete && (
            <div className="form">
              <p>确定删除「{toDelete.title}」和其中的所有地点吗？删除后无法恢复。</p>
              {err && <p className="error-text">{err}</p>}
              <div className="form-actions">
                <button className="btn" onClick={() => setPanel('library')}>
                  取消
                </button>
                <button
                  className="btn danger"
                  onClick={async () => {
                    try {
                      await db.remove(toDelete.id)
                      changeDay(0)
                      setPanel('library')
                    } catch (e) {
                      setErr((e as Error).message)
                    }
                  }}
                >
                  确认删除
                </button>
              </div>
            </div>
          )}
          {panel === 'account' && (
            <div className="form">
              {driveView === 'error' && (
                <span className="error-text" role="alert">
                  未能连接 Google Drive，请重新发起授权。
                </span>
              )}
              {db.user && <DriveBackup userId={db.user.id} admin={db.user.admin} expanded={!!driveView} />}
              <Account
                db={db}
                reason={reason}
                done={(msg) => {
                  if (msg !== '密码已更新') {
                    setId('')
                    changeDay(0)
                    setMapView(false)
                  }
                  if ((msg === '登录成功' || msg === '注册成功') && tripLink.current) openById(tripLink.current)
                  else if ((msg === '登录成功' || msg === '注册成功') && db.guestTrips.length && !driveView)
                    setPanel('import')
                  else if ((msg === '登录成功' || msg === '注册成功') && afterLogin.current) {
                    setPanel(afterLogin.current)
                    afterLogin.current = null
                  } else close()
                  notify(msg)
                }}
              >
                {db.user && (
                  <>
                    <AIControl userId={db.user.id} />
                    <Quota userId={db.user.id} />
                    <div className="account-links">
                      {db.user.admin && (
                        <button type="button" className="btn" onClick={() => setPanel('admin')}>
                          <ShieldCheck size={15} />
                          管理中心
                        </button>
                      )}
                      <button type="button" className="btn" onClick={() => access('notifications')}>
                        <Bell size={15} />
                        邮箱提醒
                      </button>
                      <button type="button" className="btn" onClick={() => setPanel('export')}>
                        <Download size={15} />
                        导出
                      </button>
                    </div>
                  </>
                )}
              </Account>
            </div>
          )}
          {panel === 'import' && (
            <LocalImport
              db={db}
              done={() => {
                setId('')
                changeDay(0)
                setPanel('library')
                notify('行程已导入')
              }}
            />
          )}
          {panel === 'check' && <Checklist trip={trip} save={db.save} />}
          {panel === 'export' && <Export trip={trip} db={db} />}
          {panel === 'chat' && db.user && (
            <Chat
              trip={trip}
              userId={db.user.id}
              day={day}
              key={db.user.id + '-' + trip.id}
              apply={(t, d) => {
                db.save(t)
                changeDay(d < 0 ? day : d)
                notify('行程已更新')
              }}
            />
          )}
          {panel === 'guide' &&
            db.user &&
            draft &&
            trip.days[draft.day!]?.stops.some((s) => s.id === draft.id) && (
              <GuidePanel
                userId={db.user.id}
                job={job}
                trip={trip}
                stop={trip.days[draft.day!]?.stops.find((s) => s.id === draft.id) ?? (draft.place as Stop)}
                day={draft.day!}
              />
            )}
        </Modal>
      )}
    </>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
