import { useEffect, useLayoutEffect, useState, useRef, useMemo } from 'react'
import {
  Footprints,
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
import { type Place, type Trip, type Stop, leg, photo, distanceText, timeText } from './model'
import { createMap, type Engine, type Line } from './map-engine'
import { Search } from './Search'

export const palette = ['#009b83', '#d7803e', '#7566ce', '#367cc6', '#c25780']
export type Focus = { place: Place; day?: number; id?: string }
type Props = {
  trip: Trip
  day: number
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
    const w = pins.current.clientWidth
    if (!w) return
    const bounds: { x: number; y: number; width: number; height: number }[] = []
    // A map move fires once per frame. Finish every size read before any style
    // write to avoid forcing a separate browser layout for each label.
    const nodes = Array.from(pins.current.children) as HTMLElement[]
    const anchors = nodes.map((node) => {
      const { x, y } = m.project({ lat: Number(node.dataset.lat), lng: Number(node.dataset.lng) })
      const label = node.querySelector<HTMLElement>('.pin-label')
      bounds.push({ x, y: y - 25, width: 41, height: 51 })
      return { node, x, y: y - 25, label, lw: label?.offsetWidth ?? 0 }
    })
    for (const { node, x, y, label, lw } of anchors) {
      node.style.transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y + 25) + 'px,0)'
      if (!label) continue
      const dx = lw / 2 + 24
      const side = node.dataset.side === 'left' ? -1 : 1
      const choices = [
        [dx * side, 0],
        [-dx * side, 0],
        [0, -40],
        [0, 45],
      ]
      const pos = choices.find(
        ([a, b]) =>
          x + a > lw / 2 + 5 &&
          x + a < w - lw / 2 - 5 &&
          !bounds.some(
            (r) =>
              Math.abs(r.x - x - a) < (r.width + lw) / 2 + 2 && Math.abs(r.y - y - b) < (r.height + 29) / 2 + 1,
          ),
      )
      label.style.visibility = pos ? 'visible' : 'hidden'
      if (pos) {
        label.style.left = pos[0] + 'px'
        label.style.top = pos[1] - 25 + 'px'
        bounds.push({ x: x + pos[0], y: y + pos[1], width: lw, height: 29 })
      }
    }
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
  }, [visible, engine, names, stops, selected])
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
            data-side={s.photo === 'gion' || s.photo === 'nishiki' ? 'left' : 'right'}
            className={'pin ' + (hoverId === s.id || focus?.id === s.id ? 'hot' : '')}
            aria-label={'查看' + s.name}
            onMouseEnter={() => onHover(s.id)}
            onMouseLeave={() => onHover()}
            onClick={() => onSelect({ day: d, id: s.id, place: s })}
          >
            <span className="drop" style={{ background: palette[d % palette.length] }}>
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
              <button onClick={() => setNames(!names)}>地点名称 {names && <Check size={16} />}</button>
              <button onClick={() => setRoute(!route)}>显示路线 {route && <Check size={16} />}</button>
              <hr />
              <button onClick={() => setRaster(!raster)}>{raster ? '切换至简洁地图' : '切换至标准地图'}</button>
            </div>
          )}
        </div>
      </div>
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
