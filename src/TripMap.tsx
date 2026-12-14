import { useEffect, useLayoutEffect, useState, useRef, useMemo, type CSSProperties } from 'react'
import {
  Footprints,
  ChevronLeft,
  ChevronRight,
  Plus,
  Minus,
  MapPinPlus,
  Layers,
  Scan,
  X,
  Pencil,
  Route,
  MapPin,
  Check,
  Navigation,
  Clock3,
  BookOpenText,
} from 'lucide-react'
import { type Place, type Trip, type Stop, leg, photo, distanceText, timeText, dayLabel } from './model'
import { createMap, type Engine, type Line } from './map-engine'
import { Search } from './Search'

export const palette = ['#db5036', '#346db8', '#8251a2', '#a36a19', '#196d79', '#b33e71']
export type Focus = { place: Place; day?: number; id?: string }
type Props = {
  trip: Trip
  day: number
  changeDay: (day: number) => void
  focus: Focus | null
  pick: boolean
  onPick: (b: boolean) => void
  onSelect: (s: Focus | null) => void
  onEdit: (place: Place, d: number, id?: string) => void
  onGuide: (s: Stop, day: number) => void
  visible: boolean
  hoverId?: string
  onHover: (id?: string) => void
}
export function TripMap(props: Props) {
  // The phone starts with the itinerary alone. Avoid loading a renderer,
  // tiles and fonts until the first map view, then keep it across tab changes.
  const [opened, setOpened] = useState(props.visible)
  useEffect(() => {
    if (props.visible) setOpened(true)
  }, [props.visible])
  return opened || props.visible ? <ActiveMap {...props} /> : null
}

function ActiveMap({
  trip,
  day,
  changeDay,
  focus,
  pick,
  onPick,
  onSelect,
  onEdit,
  onGuide,
  visible,
  hoverId,
  onHover,
}: Props) {
  const [engine, setEngine] = useState<Engine>()
  const [raster, setRaster] = useState(false)
  const [failed, setFailed] = useState(false)
  const [layers, setLayers] = useState(false)
  const [route, setRoute] = useState(true)
  const [names, setNames] = useState(true)
  const [unavailable, setUnavailable] = useState(new Set<string>())
  const [photos, setPhotos] = useState(() => {
    try {
      return localStorage.getItem('mantu.map.pins') !== 'numbers'
    } catch {
      return true
    }
  })
  function togglePhotos() {
    setPhotos(!photos)
    try {
      localStorage.setItem('mantu.map.pins', photos ? 'numbers' : 'photos')
    } catch {
      /* private browsing */
    }
  }
  const container = useRef<HTMLDivElement>(null)
  const pins = useRef<HTMLDivElement>(null)
  const active = useRef<Engine>(undefined)
  const current = useRef({ onSelect })
  current.current = { onSelect }
  const known = useMemo(() => trip.days.flatMap((d) => d.stops), [trip.days])
  const { stops, points, pointsKey, paths, total, duration, estimate, walking } = useMemo(() => {
    const days = trip.days.map((d, i) => ({ ...d, i })).filter((d) => day === -1 || d.i === day)
    const stops = days.flatMap((d) => d.stops.map((s, i) => ({ s, i, d: d.i })))
    const points = stops.length ? stops.map((a) => a.s) : [trip.destination]
    const pointsKey = JSON.stringify([trip.id, day, ...points.map((p) => [p.lng, p.lat])])
    const paths = days.flatMap((d) =>
      d.stops
        .slice(1)
        .map((s, i) => ({ ...leg(d.stops[i], s), color: palette[d.i % palette.length], mode: s.mode })),
    )
    return {
      stops,
      points,
      pointsKey,
      paths,
      total: paths.reduce((n, p) => n + p.meters, 0),
      duration: paths.reduce((n, p) => n + p.minutes, 0),
      estimate: paths.some((l) => l.estimated),
      walking: paths.every((l) => l.mode === 'walk'),
    }
  }, [trip.id, trip.days, trip.destination, day])
  const selected = focus?.place
  const edit = () => {
    if (focus) onEdit(focus.place, focus.day ?? Math.max(0, day), focus.id)
  }
  const all = () => {
    onSelect(null)
    onPick(false)
    engine?.fit(points)
  }
  function position() {
    const m = active.current
    if (!pins.current || !m) return
    const { clientWidth: w, clientHeight: h } = pins.current
    if (!w || !h) return
    const mobile = w < 550
    // Measure before writing styles. Use actual projected coordinates for
    // both map renderers, including when the phone is rotated.
    const nodes = Array.from(pins.current.children) as HTMLElement[]
    const anchors = nodes.map((node) => {
      const { x, y } = m.project({ lat: Number(node.dataset.lat), lng: Number(node.dataset.lng) })
      const label = node.querySelector<HTMLElement>('.pin-label')
      return { node, x, y, label, lw: label?.offsetWidth ?? 0, lh: label?.offsetHeight ?? 0 }
    })
    const controls = pins.current.parentElement!.querySelectorAll<HTMLElement>(
      '.map-tools,.map-days,.zoom-tools,.route-summary,.place-info,.credits',
    )
    const reserved = Array.from(controls, (control) => ({
      x: control.offsetLeft + control.offsetWidth / 2,
      y: control.offsetTop + control.offsetHeight / 2,
      width: control.offsetWidth + 8,
      height: control.offsetHeight + 8,
    })).filter((r) => r.width > 8)
    const diameter = mobile ? 42 : 50
    const spacing = diameter + 9
    const bounds = anchors.map(({ node, x, y }, i) => {
      const compact =
        node.dataset.photo &&
        anchors.some(
          (p, j) => i !== j && Math.abs(p.x - x) < spacing && (p.x - x) ** 2 + (p.y - y) ** 2 < spacing ** 2,
        )
      node.classList.toggle('dense', !!compact)
      const size = node.dataset.photo && !compact ? diameter + 4 : mobile ? 30 : 34
      return { x, y, width: size, height: size }
    })
    bounds.push(...reserved)
    anchors.forEach(({ node, x, y, label, lw, lh }, i) => {
      node.style.transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)'
      if (!label) return
      const radius = bounds[i].width / 2
      const dx = radius + lw / 2 + 5,
        dy = radius + lh / 2 + 6
      // Favor the side away from adjacent stops so labels don't cover the route.
      const neighbors = [anchors[i - 1], anchors[i + 1]].filter(
        (p) => p && p.node.dataset.day === node.dataset.day,
      )
      const bias = neighbors.reduce((v, p) => v + (x - p.x) / Math.max(1, (x - p.x) ** 2 + (y - p.y) ** 2), 0)
      const side = bias < 0 ? -1 : 1
      const choices = [
        [dx * side, 0],
        [-dx * side, 0],
        [0, -dy],
        [0, dy],
      ]
      const pos = choices.find(
        ([a, b]) =>
          x + a > lw / 2 + 6 &&
          x + a < w - lw / 2 - 6 &&
          y + b > lh / 2 + 8 &&
          y + b < h - lh / 2 - 18 &&
          !bounds.some(
            (r) =>
              Math.abs(r.x - x - a) < (r.width + lw) / 2 + 3 && Math.abs(r.y - y - b) < (r.height + lh) / 2 + 3,
          ),
      )
      label.style.visibility = pos ? 'visible' : 'hidden'
      if (pos) {
        label.style.left = pos[0] + 'px'
        label.style.top = pos[1] + 'px'
        bounds.push({ x: x + pos[0], y: y + pos[1], width: lw, height: lh })
      }
    })
  }
  useEffect(() => {
    let disposed = false,
      loaded = false,
      errors = 0
    const host = document.createElement('div')
    host.className = 'basemap'
    // MapLibre's lazily loaded CSS sets its container to position: relative.
    host.style.position = 'absolute'
    container.current!.appendChild(host)
    function fallback() {
      if (disposed || loaded) return
      if (!raster) setRaster(true)
      else setFailed(true)
    }
    const expire = window.setTimeout(fallback, 13000)
    createMap(host, raster, {
      move: position,
      click: (p) => current.current.onSelect({ place: p }),
      loaded: () => {
        if (!disposed) {
          loaded = true
          setFailed(false)
        }
      },
      fail: () => {
        if (++errors >= 5) fallback()
      },
    })
      .then((m) => {
        if (disposed) {
          m.remove()
          return
        }
        active.current = m
        setEngine(m)
      })
      .catch(fallback)
    return () => {
      disposed = true
      clearTimeout(expire)
      active.current?.remove()
      active.current = undefined
      setEngine(undefined)
      host.remove()
    }
  }, [raster])
  const fitKey = useRef('')
  useLayoutEffect(() => {
    if (!engine || !visible) return
    engine.resize()
    engine.fit(points, !fitKey.current || fitKey.current === pointsKey)
    fitKey.current = pointsKey
    const watch = new ResizeObserver(() => {
      engine.resize()
      position()
    })
    watch.observe(container.current!)
    return () => watch.disconnect()
  }, [engine, pointsKey, visible])
  useEffect(() => {
    engine?.draw(route ? (paths as Line[]) : [])
  }, [route, paths, engine])
  useEffect(() => {
    if (visible && selected) engine?.focus(selected)
  }, [engine, focus, visible])
  useLayoutEffect(() => {
    if (visible && engine) position()
  }, [visible, engine, names, photos, unavailable, stops, selected, pick])
  return (
    <section
      className={'map' + (pick ? ' picking' : '')}
      aria-label="行程地图"
      onClick={() => setLayers(false)}
    >
      <div className="map-container" ref={container} />
      <div className="pins" ref={pins} style={{ visibility: engine ? 'visible' : 'hidden' }}>
        {stops.map(({ s, i, d }) => (
          <button
            type="button"
            key={s.id}
            data-lat={s.lat}
            data-lng={s.lng}
            data-day={d}
            data-photo={(photos && s.photo && !unavailable.has(s.photo) && s.photo) || undefined}
            style={{ '--route': palette[d % palette.length] } as CSSProperties}
            aria-pressed={focus?.id === s.id}
            title={s.name}
            className={'pin ' + (hoverId === s.id || focus?.id === s.id ? 'hot' : '')}
            aria-label={'查看' + s.name}
            onMouseEnter={() => onHover(s.id)}
            onMouseLeave={() => onHover()}
            onClick={() => onSelect({ day: d, id: s.id, place: s })}
          >
            <span className="drop">
              {photos && s.photo && !unavailable.has(s.photo) && (
                <img
                  src={photo(s.photo)}
                  alt=""
                  draggable={false}
                  onError={() => setUnavailable((prev) => new Set(prev).add(s.photo!))}
                />
              )}
              <strong>{i + 1}</strong>
            </span>
            {names && <span className="pin-label">{s.name}</span>}
          </button>
        ))}
        {selected && !focus?.id && (
          <div data-lat={selected.lat} data-lng={selected.lng} className="pin hot">
            <span className="drop candidate">
              <strong>
                <Plus size={20} />
              </strong>
            </span>
          </div>
        )}
      </div>
      <div className="map-tools">
        <Search
          key={trip.id}
          center={points[0]}
          known={known}
          select={(p) => onSelect({ place: p })}
          onPick={() => {
            onSelect(null)
            onPick(true)
          }}
        />
        <button
          className={'map-btn place-btn' + (pick ? ' active' : '')}
          title="地图选点"
          onClick={() => {
            onSelect(null)
            onPick(!pick)
          }}
        >
          <MapPinPlus size={18} />
          <span>地图选点</span>
        </button>
        <div className="layers">
          <button
            aria-label="地图图层"
            title="地图图层"
            className="map-btn"
            onClick={(e) => {
              e.stopPropagation()
              setLayers(!layers)
            }}
          >
            <Layers size={19} />
            <span>图层</span>
          </button>
          {layers && (
            <div className="popover layer-menu" onClick={(e) => e.stopPropagation()}>
              <button aria-pressed={photos} onClick={togglePhotos}>
                照片标记 {photos && <Check size={16} />}
              </button>
              <button aria-pressed={names} onClick={() => setNames(!names)}>
                地点名称 {names && <Check size={16} />}
              </button>
              <button aria-pressed={route} onClick={() => setRoute(!route)}>
                显示路线 {route && <Check size={16} />}
              </button>
              <hr />
              <button onClick={() => setRaster(!raster)}>{raster ? '切换至简洁地图' : '切换至标准地图'}</button>
            </div>
          )}
        </div>
      </div>
      {!pick && !selected && trip.days.length > 1 && (
        <div className="map-days">
          <button
            aria-label={day === 0 ? '行程总览' : '前一天'}
            disabled={day < 0}
            onClick={() => changeDay(day - 1)}
          >
            <ChevronLeft size={17} />
          </button>
          <span aria-live="polite">
            {day < 0 ? (
              '行程总览'
            ) : (
              <>
                第 {day + 1} 天 <i /> {dayLabel(trip.start, day).split(' ')[0]}
              </>
            )}
          </span>
          <button aria-label="后一天" disabled={day >= trip.days.length - 1} onClick={() => changeDay(day + 1)}>
            <ChevronRight size={17} />
          </button>
        </div>
      )}
      {pick && (
        <button className="pick-prompt" onClick={() => onPick(false)}>
          点击地图选择地点 <X size={16} />
        </button>
      )}
      {failed && (
        <button
          className="map-error"
          onClick={() => {
            setFailed(false)
            setRaster(false)
          }}
        >
          地图加载失败，点击重试
        </button>
      )}
      <div className="zoom-tools">
        <button title="查看完整行程" aria-label="查看完整行程" className="map-btn" onClick={all}>
          <Scan size={20} />
        </button>
        <div className="zoom">
          <button title="放大" aria-label="放大" onClick={() => engine?.zoom(1)}>
            <Plus size={21} />
          </button>
          <button title="缩小" aria-label="缩小" onClick={() => engine?.zoom(-1)}>
            <Minus size={21} />
          </button>
        </div>
      </div>
      {!selected && paths.length > 0 && !pick && (
        <div
          className="route-summary"
          title={
            estimate
              ? '虚线是两点连线，距离为直线距离，时间按出行方式估算'
              : '步行路线来自 OpenStreetMap，实际时间可能不同'
          }
        >
          <span>
            <MapPin />
            {stops.length} 个地点
          </span>
          <span>
            <Route />
            {estimate ? '直线约 ' : '共 '}
            {distanceText(total)}
          </span>
          <span>
            {walking ? <Footprints /> : <Clock3 />}
            {walking ? '步行' : '交通'}约 {timeText(duration)}
          </span>
        </div>
      )}
      {selected && (
        <div className="place-info">
          {selected.photo ? (
            <img src={photo(selected.photo)} alt="" />
          ) : (
            <div className="placeholder">
              <MapPin size={25} />
            </div>
          )}
          <div className="info-body">
            <b>{selected.name || '地图选点'}</b>
            <small>{selected.address || selected.lat.toFixed(5) + ', ' + selected.lng.toFixed(5)}</small>
            <div className="info-actions">
              {trip.role !== 'viewer' && (
                <button className="text-button" onClick={edit}>
                  {focus?.id ? (
                    <>
                      <Pencil size={14} />
                      编辑地点
                    </>
                  ) : (
                    <>
                      <Plus size={16} />
                      加入行程
                    </>
                  )}
                </button>
              )}
              {focus?.id && (trip.role !== 'viewer' || (selected as Stop).guide) && (
                <button
                  className="text-button"
                  onClick={() => {
                    const s = trip.days[focus.day!]?.stops.find((stop) => stop.id === focus.id)
                    if (s) onGuide(s, focus.day!)
                  }}
                >
                  <BookOpenText size={14} />
                  攻略
                </button>
              )}
              <a
                href={'https://www.google.com/maps/dir/?api=1&destination=' + selected.lat + ',' + selected.lng}
                target="_blank"
                rel="noreferrer"
              >
                <Navigation size={14} />
                导航
              </a>
            </div>
          </div>
          <button className="icon" title="关闭" onClick={() => onSelect(null)}>
            <X size={17} />
          </button>
        </div>
      )}
      <div className="credits">
        {!raster && (
          <>
            <a href="https://openfreemap.org/" target="_blank" rel="noreferrer">
              OpenFreeMap
            </a>{' '}
            ·{' '}
            <a href="https://openmaptiles.org/" target="_blank" rel="noreferrer">
              © OpenMapTiles
            </a>{' '}
            ·{' '}
          </>
        )}
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
          © OpenStreetMap
        </a>{' '}
        ·{' '}
        <a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noreferrer">
          纠错
        </a>{' '}
        ·{' '}
        <a href="/notices.txt" target="_blank" rel="noreferrer">
          许可
        </a>
      </div>
    </section>
  )
}
