import { useRef, useEffect, useState } from 'react'
import { DndContext, closestCenter, useSensor, useSensors, PointerSensor, KeyboardSensor } from '@dnd-kit/core'
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
  sortableKeyboardCoordinates,
  arrayMove,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import {
  Ellipsis,
  GripVertical,
  Clock3,
  Footprints,
  Bike,
  TramFront,
  Car,
  Pencil,
  ChevronUp,
  ChevronDown,
  Trash2,
  Plus,
  MapPin,
  CalendarDays,
  LayoutGrid,
  BookOpenText,
  ChevronRight,
  MapPinPlus,
} from 'lucide-react'
import { type Trip, type Stop, photo, dayLabel, dateRange, timeOf, leg, distanceText, timeText } from './model'
import { palette } from './TripMap'
type Props = {
  trip: Trip
  day: number
  changeDay: (n: number) => void
  save: (t: Trip) => void
  editTrip: () => void
  add: () => void
  edit: (s: Stop, d: number) => void
  select: (s: Stop, d: number) => void
  guideBusy: (s: Stop, d: number) => boolean
  guide: (s: Stop, d: number) => void
  remove: (s: Stop, d: number) => void
  activeId?: string
  hoverId?: string
  onHover: (v?: string) => void
}
function Transit({
  a,
  b,
  onMode,
  viewer,
}: {
  viewer: boolean
  a: Stop
  b: Stop
  onMode: (mode: Stop['mode']) => void
}) {
  const { meters, minutes, estimated } = leg(a, b)
  const Icon = { walk: Footprints, bike: Bike, train: TramFront, car: Car }[b.mode]
  return (
    <div className="transit">
      <label title={estimated ? '直线距离与预计时间，点击更换交通方式' : '点击更换交通方式'}>
        <Icon size={15} />
        {{ walk: '步行', bike: '骑行', car: '驾车', train: '公交' }[b.mode]}
        {estimated ? '约 ' : ' '}
        {timeText(minutes)}
        <span>·</span>
        {estimated ? '直线 ' : ''}
        {distanceText(meters)} <ChevronDown size={12} />
        <select
          disabled={viewer}
          aria-label={'前往' + b.name + '的交通方式'}
          value={b.mode}
          onChange={(e) => onMode(e.target.value as Stop['mode'])}
        >
          <option value="walk">步行</option>
          <option value="bike">骑行</option>
          <option value="car">驾车</option>
          <option value="train">公交 / 地铁</option>
        </select>
      </label>
    </div>
  )
}
function StopCard({
  s,
  n,
  props,
  move,
}: {
  s: Stop
  n: number
  props: Props
  move: (i: number, j: number) => void
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: s.id,
    disabled: props.trip.role === 'viewer',
  })
  const [menu, setMenu] = useState(false)
  const { day, trip, select, activeId, onHover, hoverId, edit, guide, remove, save } = props
  const stops = trip.days[day].stops
  const next = stops[n + 1]
  const wrap = useRef<HTMLDivElement>(null)
  const [up, setUp] = useState(false)
  useEffect(() => {
    if (activeId === s.id) wrap.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [activeId])
  return (
    <div
      ref={setNodeRef}
      className={'stop-wrap' + (isDragging ? ' dragging' : '')}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        zIndex: isDragging ? 5 : menu ? 4 : 1,
      }}
    >
      <div className="stop-number" style={{ backgroundColor: palette[day % palette.length] }}>
        {n + 1}
      </div>
      <div
        ref={wrap}
        className={'stop-card' + (activeId === s.id || hoverId === s.id ? ' marked' : '')}
        onMouseEnter={() => onHover(s.id)}
        onMouseLeave={() => onHover()}
        onClick={() => select(s, day)}
      >
        {s.photo ? (
          <img className="stop-photo" src={photo(s.photo)} alt="" />
        ) : (
          <div className="placeholder stop-photo">
            <MapPin size={25} />
          </div>
        )}
        <div className="stop-body">
          <button className="stop-name" title={s.name}>
            {s.name}
          </button>
          <div className="time">
            <Clock3 size={14} />
            {timeOf(s) || '时间待定'}
          </div>
          {(trip.role !== 'viewer' || s.guide) && (
            <button
              className="guide-link"
              onClick={(e) => {
                e.stopPropagation()
                guide(s, day)
              }}
            >
              <BookOpenText size={14} />
              {props.guideBusy(s, day) ? '正在搜索…' : s.guide ? '查看攻略' : '搜索攻略'}
              <ChevronRight size={12} />
            </button>
          )}
        </div>
        {trip.role !== 'viewer' && (
          <div className="stop-tools" onClick={(e) => e.stopPropagation()}>
            <div
              className="more"
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false)
              }}
            >
              <button
                className="icon"
                aria-label={s.name + '更多操作'}
                onClick={(e) => {
                  e.currentTarget.focus()
                  setUp(e.currentTarget.getBoundingClientRect().bottom > window.innerHeight - 175)
                  setMenu(!menu)
                }}
              >
                <Ellipsis size={19} />
              </button>
              {menu && (
                <div
                  className={'popover stop-menu' + (up ? ' up' : '')}
                  onClick={() => setMenu(false)}
                  onMouseDown={(e) => e.preventDefault()}
                >
                  <button onClick={() => edit(s, day)}>
                    <Pencil />
                    编辑地点
                  </button>
                  {n > 0 && (
                    <button onClick={() => move(n, n - 1)}>
                      <ChevronUp />
                      向上移动
                    </button>
                  )}
                  {next && (
                    <button onClick={() => move(n, n + 1)}>
                      <ChevronDown />
                      向下移动
                    </button>
                  )}
                  <button className="danger" onClick={() => remove(s, day)}>
                    <Trash2 />
                    删除地点
                  </button>
                </div>
              )}
            </div>
            <button
              className="icon handle"
              {...attributes}
              {...listeners}
              title="拖动排序"
              aria-label={'拖动排序 ' + s.name}
            >
              <GripVertical size={17} />
            </button>
          </div>
        )}
      </div>
      {next && (
        <Transit
          viewer={trip.role === 'viewer'}
          a={s}
          b={next}
          onMode={(mode) =>
            save({
              ...trip,
              days: trip.days.map((d, i) =>
                i === day ? { stops: stops.map((t) => (t === next ? { ...t, mode } : t)) } : d,
              ),
            })
          }
        />
      )}
    </div>
  )
}
export function Timeline(props: Props) {
  const { trip, day, changeDay, save, editTrip, add } = props
  const list = useRef<HTMLDivElement>(null)
  const tabs = useRef<HTMLDivElement>(null)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const stops = trip.days[day]?.stops || []
  const reorder = (i: number, j: number) => {
    if (i >= 0 && j >= 0 && i !== j)
      save({ ...trip, days: trip.days.map((d, n) => (n === day ? { stops: arrayMove(stops, i, j) } : d)) })
  }
  useEffect(() => {
    list.current?.scrollTo(0, 0)
    tabs.current?.querySelector('.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [trip.id, day])
  return (
    <aside className="timeline">
      <div
        className="cover"
        style={{
          backgroundImage:
            'linear-gradient(0deg,rgba(18,21,29,.78),rgba(18,21,29,0) 80%),linear-gradient(90deg,rgba(22,22,27,.18),transparent 75%),url(' +
            photo(trip.cover) +
            ')',
        }}
      >
        {trip.shared && (
          <span className="team-tag">
            {trip.role === 'viewer' ? '仅查看' : trip.role === 'editor' ? '共同编辑' : '已共享'} ·{' '}
            {trip.editedBy} 更新
          </span>
        )}
        {trip.role !== 'viewer' && (
          <button className="cover-edit" onClick={editTrip} aria-label="编辑旅行" title="编辑旅行和封面">
            <Pencil size={15} />
          </button>
        )}
        <h1 title={trip.title}>{trip.title}</h1>
        <div className="cover-dates">
          <CalendarDays size={15} />
          {dateRange(trip)} <span /> {trip.days.length} 天
          {trip.days.length > 1 ? ' ' + (trip.days.length - 1) + ' 晚' : ''}
        </div>
      </div>
      <div className="tabs-row">
        <div className="tabs" ref={tabs}>
          <button className={day < 0 ? 'active' : ''} onClick={() => changeDay(-1)}>
            <LayoutGrid size={15} />
            总览
          </button>
          {trip.days.map((_, i) => (
            <button key={i} className={day === i ? 'active' : ''} onClick={() => changeDay(i)}>
              第 {i + 1} 天
            </button>
          ))}
        </div>
        {trip.role !== 'viewer' && trip.days.length < 60 && (
          <button
            title="添加一天"
            aria-label="添加一天"
            className="add-day"
            onClick={() => {
              save({ ...trip, days: [...trip.days, { stops: [] }] })
              changeDay(trip.days.length)
            }}
          >
            <Plus size={18} />
          </button>
        )}
      </div>
      <div className="day-head">
        <h2>{day === -1 ? '行程总览' : dayLabel(trip.start, day)}</h2>
        <span>{day === -1 ? trip.days.length + ' 天' : stops.length + ' 个地点'}</span>
        {trip.role !== 'viewer' && (
          <button className="text-button" onClick={add}>
            <Plus size={17} />
            添加地点
          </button>
        )}
      </div>
      <div ref={list} className="stops">
        {day < 0 ? (
          trip.days.map((d, i) => (
            <button className="overview" key={i} onClick={() => changeDay(i)}>
              <span className="overview-number" style={{ background: palette[i % palette.length] }}>
                D{i + 1}
              </span>
              <div>
                <b>{dayLabel(trip.start, i)}</b>
                <small>{d.stops.map((s) => s.name).join(' → ') || '还未添加地点'}</small>
              </div>
              <ChevronRight size={17} />
            </button>
          ))
        ) : stops.length ? (
          <div className="line-list">
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={({ active, over }) =>
                reorder(
                  stops.findIndex((s) => s.id === active.id),
                  stops.findIndex((s) => s.id === over?.id),
                )
              }
            >
              <SortableContext items={stops} strategy={verticalListSortingStrategy}>
                {stops.map((s, i) => (
                  <StopCard s={s} n={i} move={reorder} key={s.id} props={props} />
                ))}
              </SortableContext>
            </DndContext>
          </div>
        ) : trip.role === 'viewer' ? (
          <div className="empty">这一天尚未安排地点</div>
        ) : (
          <div className="empty">
            <MapPinPlus size={32} />
            <h3>这一天想去哪儿？</h3>
            <p>搜索地点，或直接在地图上选点。</p>
            <button className="btn primary" onClick={add}>
              <Plus size={16} />
              添加第一站
            </button>
          </div>
        )}
      </div>
    </aside>
  )
}
