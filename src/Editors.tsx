import { useRef, useState, type FormEvent } from 'react'
import { Check, ImagePlus, LoaderCircle, MapPin, Trash2 } from 'lucide-react'
import { acceptImages, prepareImage } from './images'
import {
  asPlace,
  checklist,
  covers,
  dateAt,
  dayLabel,
  isoDate,
  photo,
  uid,
  type Place,
  type Stop,
  type Trip,
} from './model'
import { Search } from './Search'
import './editors.css'

type TripEditorProps = {
  initial?: Trip
  onSave: (trip: Trip) => void
  close: () => void
}

const coverNames: Record<string, string> = {
  spring: '春日樱花',
  kyoto: '京都暮色',
  pagoda: '八坂夜灯',
  hangzhou: '西湖亭桥',
  paris: '巴黎铁塔',
  tokyo: '东京夜景',
  arashiyama: '岚山竹林',
  inari: '千本鸟居',
}

function suggestedCover(place: Place) {
  const text = place.name + ' ' + place.address
  if (/杭州|西湖|hangzhou/i.test(text)) return 'hangzhou'
  if (/东京|東京|tokyo/i.test(text)) return 'tokyo'
  if (/巴黎|paris/i.test(text)) return 'paris'
  return 'spring'
}

export function TripEditor({ initial, onSave, close }: TripEditorProps) {
  const [title, setTitle] = useState(initial?.title ?? '')
  const [destination, setDestination] = useState(initial?.destination)
  const [cover, setCover] = useState(initial?.cover)
  const coverInput = useRef<HTMLInputElement>(null)
  const [preparingCover, setPreparingCover] = useState(false)
  const [coverError, setCoverError] = useState('')
  const [start, setStart] = useState(() => initial?.start ?? isoDate())
  const [end, setEnd] = useState(() => isoDate(dateAt(start, (initial?.days.length ?? 3) - 1)))
  const [submitted, setSubmitted] = useState(false)
  const selected = cover ?? (destination ? suggestedCover(destination) : covers[0])
  const customCover = selected.startsWith('data:image/jpeg;base64,') || selected.startsWith('upload_')
  // ISO date-only strings are parsed as UTC, so crossing a DST change keeps the same day count.
  const duration = 1 + (Date.parse(end) - Date.parse(start)) / 86_400_000
  const dateError =
    !Number.isInteger(duration) ||
    start.length !== 10 ||
    end.length !== 10 ||
    start < '1000-01-01' ||
    end < '1000-01-01'
      ? '请选择有效的出发和结束日期'
      : duration < 1
        ? '结束日期不能早于出发日期'
        : duration > 60
          ? '每次旅行最多安排 60 天'
          : ''
  const overflow = dateError ? [] : (initial?.days.slice(duration).flatMap((day) => day.stops) ?? [])

  function changeStart(value: string) {
    setStart(value)
    if (!dateError && value && value.length === 10) setEnd(isoDate(dateAt(value, duration - 1)))
  }

  function chooseCover(value?: string) {
    setCover(value)
    setCoverError('')
  }

  async function uploadCover(input: HTMLInputElement) {
    const file = input.files?.[0]
    input.value = ''
    if (!file || preparingCover) return
    setCoverError('')
    setPreparingCover(true)
    try {
      chooseCover(await prepareImage(file, 'cover'))
    } catch (error) {
      setCoverError(error instanceof Error ? error.message : '图片处理失败，请重新选择')
    } finally {
      setPreparingCover(false)
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (preparingCover) return
    setSubmitted(true)
    if (!destination || !title.trim() || dateError) return
    const days = Array.from({ length: duration }, (_, i) => initial?.days[i] ?? { stops: [] })
    if (overflow.length) {
      const last = days[days.length - 1]
      days[days.length - 1] = { ...last, stops: [...last.stops, ...overflow] }
    }
    onSave({
      ...(initial ?? { id: uid(), checklist: checklist() }),
      title: title.trim(),
      destination: asPlace(destination),
      start,
      days,
      cover: selected,
      updatedAt: Date.now(),
    })
  }

  return (
    <form className="form trip-editor" onSubmit={submit} noValidate>
      <label className="field">
        旅行名称
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="例如，杭州周末游"
          maxLength={80}
          required
          autoFocus
        />
        {submitted && !title.trim() && (
          <span className="error-text" role="alert">
            请输入旅行名称
          </span>
        )}
      </label>
      <div className="editor-search">
        <span>目的地</span>
        <Search
          initial={initial?.destination.name}
          placeholder="搜索城市或景点"
          onInput={() => setDestination(undefined)}
          select={setDestination}
        />
        {destination?.address && (
          <small className="editor-address" title={destination.address}>
            {destination.address}
          </small>
        )}
        {submitted && !destination && (
          <span className="error-text" role="alert">
            请从搜索结果中选择目的地
          </span>
        )}
      </div>
      <div className="pair">
        <label className="field">
          出发日期
          <input
            type="date"
            value={start}
            onChange={(e) => changeStart(e.target.value)}
            min="1000-01-01"
            max="9999-12-31"
            required
          />
        </label>
        <label className="field">
          <span className="editor-end">结束日期{!dateError && <small>共 {duration} 天</small>}</span>
          <input
            type="date"
            value={end}
            onChange={(e) => setEnd(e.target.value)}
            min={start}
            max="9999-12-31"
            required
          />
        </label>
      </div>
      {dateError && (
        <span className="error-text" role="alert">
          {dateError}
        </span>
      )}
      {overflow.length > 0 && (
        <div className="editor-notice" role="status">
          缩短行程后，超出的 {overflow.length} 个地点将按顺序移到第 {duration} 天末尾。
        </div>
      )}
      <div className="field cover-picker" role="group" aria-label="旅行封面" aria-busy={preparingCover}>
        <div className="cover-heading">
          <span>旅行封面</span>
          <input
            ref={coverInput}
            type="file"
            accept={acceptImages}
            hidden
            aria-label="选择封面图片"
            disabled={preparingCover}
            onChange={(event) => void uploadCover(event.currentTarget)}
          />
          {customCover && (
            <button
              type="button"
              className="cover-reset"
              disabled={preparingCover}
              onClick={() => chooseCover()}
            >
              恢复默认
            </button>
          )}
          <button
            type="button"
            className="cover-upload"
            disabled={preparingCover}
            onClick={() => coverInput.current?.click()}
          >
            {preparingCover ? <LoaderCircle size={16} className="spin" /> : <ImagePlus size={16} />}
            {preparingCover ? '处理中…' : customCover ? '更换封面' : '上传封面'}
          </button>
        </div>
        {customCover ? (
          <div className="cover-sample">
            <img src={photo(selected)} alt="自定义封面预览" className="cover-preview" />
            <span>{title.trim() || destination?.name || '我的旅行'}</span>
          </div>
        ) : (
          <div className="editor-covers">
            {covers.map((key) => (
              <button
                key={key}
                type="button"
                aria-label={coverNames[key]}
                title={coverNames[key]}
                aria-pressed={key === selected}
                disabled={preparingCover}
                onClick={() => chooseCover(key)}
              >
                <img src={photo(key)} alt="" />
                {key === selected && <Check size={17} strokeWidth={3} />}
              </button>
            ))}
          </div>
        )}
        {customCover && initial?.shared && <small className="editor-address">共享成员也能看到这张封面</small>}
        {coverError && (
          <span className="error-text" role="alert">
            {coverError}
          </span>
        )}
      </div>
      <div className="form-actions">
        <button type="button" className="btn" onClick={close}>
          取消
        </button>
        <button type="submit" className="btn primary" disabled={preparingCover}>
          {initial ? '保存修改' : '创建旅行'}
        </button>
      </div>
    </form>
  )
}

type StopEditorProps = {
  trip: Trip
  day: number
  place: Place
  id?: string
  onSave: (trip: Trip, day: number) => void
  close: () => void
  onDelete: () => void
}

export function StopEditor({ trip, day, place, id, onSave, close, onDelete }: StopEditorProps) {
  const source = id ? trip.days.findIndex((d) => d.stops.some((s) => s.id === id)) : day
  const original = id ? trip.days[source]?.stops.find((s) => s.id === id) : undefined
  const [point, setPoint] = useState<Place>(original ?? place)
  const [name, setName] = useState(point.name)
  const [target, setTarget] = useState(trip.days[source] ? source : 0)
  const [start, setStart] = useState(original?.start ?? '')
  const [end, setEnd] = useState(original?.end ?? '')
  const [mode, setMode] = useState<Stop['mode']>(original?.mode ?? 'walk')
  const [note, setNote] = useState(original?.note ?? '')
  const [searching, setSearching] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const timeError = start && end && end <= start
  const overlap =
    start &&
    end &&
    !timeError &&
    trip.days[target]?.stops.find((s) => s.id !== id && s.start && s.end && start < s.end && end > s.start)
  const address = point.address || [point.lat, point.lng].map((n) => n.toFixed(5)).join(', ')

  function choose(next: Place) {
    setPoint(next)
    setName(next.name)
    setSearching(false)
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    setSubmitted(true)
    if (timeError || !name.trim() || searching) return
    const samePoint = original && point.lat === original.lat && point.lng === original.lng
    const stop: Stop = {
      ...(samePoint ? original : asPlace(point)),
      id: original?.id ?? uid(),
      name: name.trim(),
      start,
      end,
      mode,
      note: note.trim(),
    }
    const days = trip.days.map((d, i) => {
      if (i === source && original) {
        const stops =
          i === target ? d.stops.map((s) => (s.id === id ? stop : s)) : d.stops.filter((s) => s.id !== id)
        return { ...d, stops }
      }
      return i === target ? { ...d, stops: [...d.stops, stop] } : d
    })
    onSave({ ...trip, days, updatedAt: Date.now() }, target)
  }

  return (
    <form className="form stop-editor" onSubmit={submit} noValidate>
      <div className="editor-search">
        <label className="field">
          地点名称
          <input
            value={name}
            placeholder="为这个地点起个名字"
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            required
            autoFocus={!name}
          />
        </label>
        <div className="editor-location">
          <MapPin size={15} />
          <span className="editor-address" title={address}>
            {address}
          </span>
          <button type="button" className="text-button" onClick={() => setSearching(!searching)}>
            {searching ? '取消更换' : '更换位置'}
          </button>
        </div>
        {searching && <Search center={point} placeholder="搜索新的位置" autoFocus select={choose} />}
        {submitted && !name.trim() && (
          <span className="error-text" role="alert">
            请输入地点名称
          </span>
        )}
      </div>
      <div className="pair">
        <label className="field">
          行程日期
          <select value={target} onChange={(e) => setTarget(Number(e.target.value))}>
            {trip.days.map((_, i) => (
              <option value={i} key={i}>
                第 {i + 1} 天 · {dayLabel(trip.start, i).split(' ')[0]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          到达方式
          <select value={mode} onChange={(e) => setMode(e.target.value as Stop['mode'])}>
            <option value="walk">步行</option>
            <option value="bike">骑行</option>
            <option value="car">驾车</option>
            <option value="train">公交 / 地铁</option>
          </select>
        </label>
      </div>
      <div className="pair">
        <label className="field">
          到达时间
          <input type="time" value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label className="field">
          离开时间
          <input type="time" value={end} onChange={(e) => setEnd(e.target.value)} />
        </label>
      </div>
      {timeError && (
        <span className="error-text" role="alert">
          离开时间需要晚于到达时间
        </span>
      )}
      {overlap && (
        <div className="editor-notice" role="status">
          与「{overlap.name}」的时间重叠，请核对安排。
        </div>
      )}
      <label className="field">
        备注
        <textarea
          value={note}
          rows={2}
          maxLength={1000}
          onChange={(e) => setNote(e.target.value)}
          placeholder="写下想做的事、预约信息或门票价格"
        />
      </label>
      <div className="form-actions">
        {original && (
          <button type="button" className="text-button danger editor-delete" onClick={onDelete}>
            <Trash2 size={15} />
            删除
          </button>
        )}
        <button type="button" className="btn" onClick={close}>
          取消
        </button>
        <button type="submit" className="btn primary" disabled={searching}>
          {original ? '保存修改' : '添加地点'}
        </button>
      </div>
    </form>
  )
}
