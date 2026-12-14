import { useEffect, useSyncExternalStore } from 'react'
import { sample, uid, type Trip } from './model'

type User = { id: number; username: string; admin: boolean; email: string | null }
export type Invitation = {
  id: number
  title: string
  ownerName: string
  role: 'viewer' | 'editor'
  expiresAt: number
}
type State = {
  user: User | null
  inviteRequired: boolean
  mailReady: boolean
  ready: boolean
  trips: Trip[]
  guestTrips: Trip[]
  invitations: Invitation[]
  status: 'local' | 'saved' | 'saving' | 'error'
  error: string
  notice: string
}
type Change = [string, Trip | null]

const guestKey = 'mantu.guest.v1'
const pendingKey = (user: User) => 'mantu.pending.v1.' + user.id
const visible = (trips: Trip[]) => (trips.length ? trips : [sample])
const listeners = new Set<() => void>()
const subscribe = (notify: () => void) => {
  listeners.add(notify)
  return () => {
    listeners.delete(notify)
  }
}

function read<T>(key: string): T[] {
  try {
    const items = JSON.parse(localStorage.getItem(key) || '[]')
    return Array.isArray(items) ? items : []
  } catch {
    return []
  }
}

const guests = read<Trip>(guestKey)
let state: State = {
  user: null,
  inviteRequired: false,
  mailReady: false,
  ready: false,
  trips: visible(guests),
  guestTrips: guests,
  invitations: [],
  status: 'local',
  error: '',
  notice: '',
}
const snapshot = () => state
// A validator belongs to one published, complete account snapshot. Invalidate
// it on optimistic edits, write acknowledgements, conflicts and account changes.
let syncTag = ''
function patch(changes: Partial<State>, etag = '') {
  if ('trips' in changes || 'invitations' in changes || 'user' in changes) syncTag = etag
  state = { ...state, ...changes }
  listeners.forEach((notify) => notify())
}
function fail(reason: unknown) {
  patch({ status: 'error', error: reason instanceof Error ? reason.message : '保存失败，请重试' })
}
const dismissNotice = () => patch({ notice: '' })
class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}
async function request(path: string, method = 'GET', body?: unknown, owner = state.user, etag = '') {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (owner) headers.set('X-Roam-User', String(owner.id))
  if (etag) headers.set('If-None-Match', etag)
  return fetch('/api/' + path, {
    method,
    headers,
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: AbortSignal.timeout(20000),
  }).catch(() => {
    throw new Error('无法连接服务器，请检查网络后重试')
  })
}
async function parseResponse<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => null)
  if (!response.ok || !data) throw new ApiError(data?.error || '服务器暂时不可用，请重试', response.status)
  return data
}
export async function tripRequest<T = unknown>(
  path: string,
  method = 'GET',
  body?: unknown,
  owner = state.user,
): Promise<T> {
  return parseResponse<T>(await request(path, method, body, owner))
}

function apply(trips: Trip[], edits: Iterable<Change>) {
  let next = trips.filter((trip) => trip !== sample)
  for (const [id, trip] of edits) {
    next = next.filter((item) => item.id !== id)
    if (trip) next.unshift(trip)
  }
  return next
}

function storeGuests() {
  try {
    localStorage.setItem(guestKey, JSON.stringify(state.guestTrips))
    patch({ status: 'local', error: '' })
  } catch {
    fail(new Error('无法写入浏览器存储，请检查剩余空间或存储权限后重试'))
  }
}

// Retain referential equality when polling unchanged trips. A change of permissions
// can arrive without a version increment, so comparing just the revision isn't enough.
function reconcile(incoming: Trip[], previous: Trip[]) {
  if (!incoming.length && previous[0] === sample) return previous
  const lookup = new Map(previous.map((t) => [t.id, t]))
  const next = incoming.map((t) => {
    const old = lookup.get(t.id)
    if (!old || old === sample || old.version !== t.version || old.updatedAt !== t.updatedAt) return t
    return old.role === t.role &&
      old.ownerName === t.ownerName &&
      old.editedBy === t.editedBy &&
      old.shared === t.shared
      ? old
      : t
  })
  return next.length === previous.length && next.every((t, i) => t === previous[i]) ? previous : visible(next)
}

let pending = new Map<string, Trip | null>()
let saving: Promise<void> | null = null
let authenticating = false
let needsSession = true

function backup(user: User) {
  try {
    const key = pendingKey(user)
    if (pending.size) localStorage.setItem(key, JSON.stringify([...pending]))
    else localStorage.removeItem(key)
    return true
  } catch {
    return false
  }
}

function privateCopy(trip: Trip, id: string, title = trip.title): Trip {
  const { role, ownerName, editedBy, shared, version, ...content } = trip
  // A conflict copy is a different trip and can outlive the original share.
  // Never re-use a private image URL after losing access. Fresh uploads stay intact.
  const cover = content.cover?.startsWith('upload_') ? 'spring' : content.cover
  return { ...content, cover, id, title, version: 0, updatedAt: Date.now() }
}

const fetchTrips = (owner: User) => tripRequest<{ trips: Trip[] }>('trips', 'GET', undefined, owner)
type SyncData = Pick<State, 'trips' | 'invitations'> & { etag: string }
async function fetchSync(owner: User): Promise<SyncData>
async function fetchSync(owner: User, etag: string): Promise<SyncData | null>
async function fetchSync(owner: User, etag = '') {
  const response = await request('sync', 'GET', undefined, owner, etag)
  if (etag && response.status === 304) return null
  const data = await parseResponse<Pick<State, 'trips' | 'invitations'>>(response)
  return { ...data, etag: response.headers.get('ETag') || '' }
}

// A rejected version is never retried on top of a newer remote version. Keep the
// latest local draft, including edits made while the rejected request was in flight.
async function resolveConflict(owner: User, id: string, error: ApiError) {
  const { trips } = await fetchTrips(owner)
  if (state.user !== owner) return
  const remote = trips.find((t) => t.id === id)
  const local = pending.get(id)
  // A generic proxy error (for example a rejected Origin) must not fork the
  // same new draft forever. Confirm a real conflict or lost access first.
  if (error.status === 403 && remote?.role !== 'viewer' && (local || remote?.role !== 'editor')) throw error
  if (error.status === 404 && (remote || (local && !local.version))) throw error
  if (error.status === 409 && !remote && local && !local.version) throw error
  pending.delete(id)
  let notice = state.notice
  if (local) {
    // If only the acknowledgement was lost, there is no need for a second copy.
    const content = (t: Trip) => JSON.stringify([t.title, t.start, t.days, t.destination, t.cover, t.checklist])
    if (!remote || content(remote) !== content(local)) {
      const copy = privateCopy(local, uid(), Array.from(local.title).slice(0, 72).join('') + ' · 我的副本')
      pending.set(copy.id, copy)
      const cause =
        !remote || remote.role === 'viewer' ? '原行程已删除或权限已变更' : '其他设备或同行人已更新行程'
      notice = cause + '。你的修改已另存为「' + copy.title + '」，可在“我的旅行”中查看。'
    }
  } else if (remote) notice = '缺少删除权限，已重新载入行程。'
  const next = apply(trips, pending)
  // Only the original draft is being reconciled; never reuse it as the server copy.
  patch({
    trips: reconcile(
      next,
      state.trips.filter((t) => t.id !== id),
    ),
    notice,
  })
  backup(owner)
}

async function transmit(owner: User) {
  while (pending.size && state.user === owner) {
    const [id, draft] = pending.entries().next().value!
    const path = 'trips/' + encodeURIComponent(id)
    try {
      const ack = draft
        ? await tripRequest<{ trip: Trip }>(path, 'PUT', { ...draft, version: draft.version ?? 0 }, owner)
        : null
      if (!draft) await tripRequest(path, 'DELETE', undefined, owner)
      if (state.user !== owner) return
      const latest = pending.get(id)
      if (latest === draft) pending.delete(id)
      if (ack && latest) {
        // A newer edit based on our in-flight draft follows our own acknowledged
        // write. Rebase the version only, retaining the newer content and day refs.
        const { version, updatedAt, role, ownerName, shared, editedBy } = ack.trip
        const next = {
          ...latest,
          // The server replaces an inline cover with a short, private reference.
          // A newer edit may already have picked a different image.
          cover: latest.cover === draft?.cover ? ack.trip.cover : latest.cover,
          version,
          role,
          ownerName,
          shared,
          editedBy,
          updatedAt: latest === draft ? updatedAt : latest.updatedAt,
        }
        if (latest !== draft) pending.set(id, next)
        patch({ trips: state.trips.map((t) => (t.id === id ? next : t)) })
      }
      backup(owner)
    } catch (error) {
      if (error instanceof ApiError && [403, 404, 409].includes(error.status)) {
        await resolveConflict(owner, id, error)
      } else throw error
    }
  }
}

function flush(): Promise<void> {
  const owner = state.user
  if (saving) return saving
  if (!owner || !pending.size) return Promise.resolve()
  patch({ status: 'saving', error: '' })
  saving = transmit(owner)
    .then(() => {
      if (state.user === owner) patch({ status: 'saved', error: '' })
    })
    .catch((error) => {
      if (state.user === owner) {
        if (error instanceof ApiError && [401, 409].includes(error.status)) needsSession = true
        fail(error)
      }
      throw error
    })
    .finally(() => {
      saving = null
    })
  return saving
}

function edit(changes: Change[]) {
  const trips = apply(state.trips, changes)
  if (!state.user) {
    patch({ trips: visible(trips), guestTrips: trips })
    storeGuests()
    return Promise.resolve()
  }
  for (const [id, trip] of changes) pending.set(id, trip)
  backup(state.user)
  patch({ trips: visible(trips) })
  return flush()
}

function save(trip: Trip) {
  const existing = state.trips.find((t) => t.id === trip.id)
  if (trip.role === 'viewer' || existing?.role === 'viewer') {
    patch({ notice: '此行程仅可查看，请联系创建者开通编辑权限。' })
    return
  }
  if (!state.user && trip.role) return
  void edit([[trip.id, { ...trip, updatedAt: Date.now() }]]).catch(() => {})
}

async function ensureSaved(trip: Trip) {
  const user = state.user
  if (!user) throw new Error('请先登录')
  const current = state.trips.find((t) => t.id === trip.id)
  if (current === sample || (!current && !trip.version)) {
    await edit([[trip.id, privateCopy(trip, trip.id)]])
  } else await flush()
  const saved = state.trips.find((t) => t.id === trip.id)
  if (!saved?.version || state.user !== user) throw new Error('未找到行程，请刷新后重试')
  return saved
}

async function remove(id: string) {
  const trip = state.trips.find((t) => t.id === id)
  if (trip?.role && trip.role !== 'owner') throw new Error('只有创建者可以删除行程')
  await edit([[id, null]])
}

async function importGuest(ids: string[]) {
  if (!state.user) throw new Error('请先登录')
  const changes: Change[] = state.guestTrips
    .filter((t) => ids.includes(t.id))
    .reverse()
    .map((trip) => {
      const id = state.trips.some((t) => t !== sample && t.id === trip.id) ? uid() : trip.id
      return [id, privateCopy(trip, id)]
    })
  await edit(changes)
}

async function authenticate<T>(action: () => Promise<T>): Promise<T> {
  if (authenticating) throw new Error('正在确认登录状态，请稍候')
  authenticating = true
  try {
    return await action()
  } finally {
    authenticating = false
  }
}

async function load(user: User | null) {
  needsSession = true
  try {
    if (user) {
      let previous = state.trips
      let plans = await fetchSync(user)
      // An edit can complete during a manual refresh. Refetch after our own
      // transmission instead of discarding a newer local acknowledgement.
      while (saving || previous !== state.trips) {
        await saving?.catch(() => {})
        previous = state.trips
        plans = await fetchSync(user)
      }
      const { trips, invitations } = plans
      const sameAccount = user.id === state.user?.id
      if (!sameAccount) pending = new Map(read<Change>(pendingKey(user)))
      const all = pending.size ? apply(trips, pending) : trips
      patch(
        {
          user,
          invitations,
          trips: sameAccount ? reconcile(all, state.trips) : visible(all),
          status: 'saved',
          ready: true,
          error: '',
          notice: sameAccount ? state.notice : '',
        },
        pending.size ? '' : plans.etag,
      )
      void flush().catch(() => {})
    } else {
      pending.clear()
      patch({
        user,
        invitations: [],
        trips: visible(state.guestTrips),
        status: 'local',
        ready: true,
        error: '',
        notice: '',
      })
    }
    needsSession = false
  } catch (error) {
    fail(error)
    throw error
  }
}

async function refresh() {
  await authenticate(async () => {
    await saving?.catch(() => {})
    const session = await tripRequest<{ user: User | null; inviteRequired: boolean; mailReady: boolean }>(
      'session',
    )
    patch({ inviteRequired: session.inviteRequired, mailReady: !!session.mailReady })
    if (session.user?.id !== state.user?.id && state.user && pending.size && !backup(state.user)) {
      throw new Error('仍有未保存的行程，请先重试保存')
    }
    await load(session.user)
  })
}

function restore() {
  if (authenticating) return
  void refresh().catch((error) => {
    patch({ ready: true })
    fail(error)
  })
}

const login = (
  register: boolean,
  username: string,
  password: string,
  inviteCode?: string,
  inviteToken?: string,
) =>
  authenticate(async () => {
    const { user, tripId } = await tripRequest<{ user: User; tripId?: string }>(
      register ? 'register' : 'login',
      'POST',
      {
        username,
        password,
        inviteCode,
        inviteToken: register ? inviteToken : undefined,
      },
    )
    await load(user)
    return tripId
  })

const logout = () =>
  authenticate(async () => {
    await saving?.catch(() => {})
    if (state.user && pending.size && !backup(state.user)) throw new Error('仍有未保存的行程，请先重试保存')
    await tripRequest('logout', 'POST')
    await load(null)
  })

const password = (currentPassword: string, newPassword: string) =>
  authenticate(async () => {
    await tripRequest('password', 'POST', { currentPassword, newPassword })
  })

function retry() {
  if (needsSession) restore()
  else if (state.user) void flush().catch(() => {})
  else storeGuests()
}

let polling = false
async function poll() {
  const user = state.user
  const previous = state.trips
  if (!user || document.hidden || authenticating || polling || saving || pending.size || needsSession) return
  polling = true
  try {
    const update = await fetchSync(user, syncTag)
    if (!update) return
    if (state.user !== user || previous !== state.trips || authenticating || saving || pending.size) return
    const { trips, invitations, etag } = update
    // A form must submit the revision it actually opened. A concurrent change
    // will be handled by the version check instead of silently replacing fields.
    const editing = document.querySelector(
      'dialog:is(.edit-modal,.stop-modal,.delete-modal,.deleteTrip-modal)[open]',
    )
    // Don't advance the validator for a change deferred by an open editor.
    // The first poll after closing the editor must still see that change.
    const next = editing ? previous : reconcile(trips, previous)
    if (!editing) syncTag = etag
    if (next !== previous || JSON.stringify(invitations) !== JSON.stringify(state.invitations)) {
      patch({ trips: next, invitations }, editing ? '' : etag)
    }
  } catch (error) {
    if (error instanceof ApiError && [401, 409].includes(error.status) && state.user === user) restore()
    // A transient poll failure doesn't turn a successful save into an error.
  } finally {
    polling = false
  }
}

export function useTrips() {
  const data = useSyncExternalStore(subscribe, snapshot)
  useEffect(() => {
    if (!state.ready) restore()
    const online = () => {
      if (state.status === 'error') retry()
      else void poll()
    }
    const timer = window.setInterval(() => void poll(), 6500)
    const visibility = () => void poll()
    window.addEventListener('online', online)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      clearInterval(timer)
      window.removeEventListener('online', online)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [])
  return {
    ...data,
    save,
    remove,
    retry,
    importGuest,
    login,
    logout,
    password,
    refresh,
    ensureSaved,
    dismissNotice,
  }
}
