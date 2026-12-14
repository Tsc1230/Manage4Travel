import { mapStyle } from './map-style'
import type { Place } from './model'
import type { GeoJSONSource } from 'maplibre-gl'

type Pos = Pick<Place, 'lat' | 'lng'>
export type Line = { coords: number[][]; color: string; estimated: boolean }
export type Engine = {
  project: (p: Pos) => { x: number; y: number }
  fit: (p: Pos[], instant?: boolean) => void
  focus: (p: Pos) => void
  zoom: (n: number) => void
  draw: (lines: Line[]) => void
  remove: () => void
  resize: () => void
}
const ll = (p: Pos): [number, number] => [p.lng, p.lat]
// A small Kyoto map is bundled for first launch. All other areas use the current
// OpenFreeMap planet release advertised by its TileJSON, never a pinned URL.
let remote: Promise<string> | undefined
async function tile({ url }: { url: string }, abort: AbortController) {
  const name = url.split('basemap/')[1]
  const [z, x, y] = name.replace('.pbf', '').split('/').map(Number)
  const bundled =
    (z === 14 && x >= 14370 && x <= 14372 && y >= 6488 && y <= 6490) ||
    (z === 13 && x >= 7184 && x <= 7186 && y >= 3244 && y <= 3245)
  if (bundled) {
    const local = await fetch('/kyoto/' + name.replaceAll('/', '-'), { signal: abort.signal })
    if (local.ok) return { data: await local.arrayBuffer() }
  }
  remote ??= fetch('https://tiles.openfreemap.org/planet', { signal: AbortSignal.timeout(8000) })
    .then((r) => r.json())
    .then((json) => String(json.tiles[0]))
    .catch((e) => {
      remote = undefined
      throw e
    })
  const target = (await remote).replace('{z}/{x}/{y}.pbf', name)
  const response = await fetch(target, { signal: abort.signal })
  if (!response.ok) {
    remote = undefined
    throw new Error('地图加载失败')
  }
  return { data: await response.arrayBuffer() }
}
const space = (el: HTMLElement) => {
  const small = el.clientWidth < 550
  const side = small ? 44 : Math.min(180, Math.round(el.clientWidth * 0.18))
  return {
    left: side,
    right: small ? (el.clientHeight < 620 ? 86 : 52) : side + 20,
    top: Math.min(el.clientHeight * 0.29, small ? 139 : 160),
    bottom: Math.min(el.clientHeight * 0.29, small ? 124 : 145),
  }
}
type Hooks = { click: (p: Place) => void; move: () => void; fail: () => void; loaded: () => void }
// Desktop always shows the map. Start fetching its renderer in parallel
// with the session request. Mobile downloads it only on opening the map.
const vectorRenderer = () => Promise.all([import('maplibre-gl'), import('maplibre-gl/dist/maplibre-gl.css')])
const desktopRenderer =
  typeof window !== 'undefined' && window.matchMedia('(min-width: 761px)').matches
    ? vectorRenderer().catch(() => null)
    : null

export async function createMap(el: HTMLElement, raster: boolean, hooks: Hooks): Promise<Engine> {
  if (raster) {
    const [L] = await Promise.all([import('leaflet'), import('leaflet/dist/leaflet.css')])
    const map = L.map(el, {
      zoomControl: false,
      attributionControl: false,
      zoomSnap: 0.1,
      worldCopyJump: true,
    }).setView([35, 135.77], 14)
    const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 })
    tiles.on('tileload', hooks.loaded).on('tileerror', hooks.fail).addTo(map)
    const group = L.layerGroup().addTo(map)
    map
      .on('click', (e) => hooks.click({ ...e.latlng.wrap(), name: '', address: '' }))
      .on('move zoom', hooks.move)
    return {
      project: (p) => map.latLngToContainerPoint(p),
      fit: (p, instant) => {
        const { left, top, right, bottom } = space(el)
        map.fitBounds(L.latLngBounds(p), {
          paddingTopLeft: [left, top],
          paddingBottomRight: [right, bottom],
          maxZoom: p.length === 1 ? 14 : 17,
          animate: !instant,
        })
      },
      focus: (p) => map.setView(p, Math.max(15, map.getZoom())),
      zoom: (n) => map.setZoom(map.getZoom() + n),
      draw: (lines) => {
        group.clearLayers()
        for (const l of lines) {
          const path = l.coords.map(([lng, lat]): [number, number] => [lat, lng])
          L.polyline(path, { interactive: false, color: 'white', opacity: 0.95, weight: 7.5 }).addTo(group)
          L.polyline(path, {
            interactive: false,
            color: l.color,
            weight: 4.5,
            dashArray: l.estimated ? '6 9' : undefined,
          }).addTo(group)
        }
      },
      remove: () => map.remove(),
      resize: () => map.invalidateSize(),
    }
  }
  const [gl] = (await desktopRenderer) ?? (await vectorRenderer())
  gl.addProtocol('mantu', tile)
  const map = new gl.Map({
    container: el,
    style: mapStyle(),
    zoom: 13,
    center: [135.775, 35],
    attributionControl: false,
    localIdeographFontFamily: 'PingFang SC, Hiragino Sans, Microsoft YaHei, sans-serif',
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    maxPitch: 0,
    renderWorldCopies: true,
    fadeDuration: 100,
  })
  map.touchZoomRotate.disableRotation()
  map.on('error', (e) => {
    console.warn('地图资源', e.error?.message)
    hooks.fail()
  })
  map.on('sourcedata', (e) => {
    if (e.sourceId === 'osm' && e.sourceDataType === 'content') hooks.loaded()
  })
  map.on('move', hooks.move)
  map.on('click', (e) => {
    const { lat, lng } = e.lngLat.wrap()
    const hit = map.isStyleLoaded()
      ? map.queryRenderedFeatures(e.point, { layers: ['sights', 'poi', 'districts', 'cities', 'town'] })[0]
      : null
    const attr = hit?.properties
    hooks.click({ lat, lng, name: attr?.['name:zh'] || attr?.name || '', address: '' })
  })
  let current: Line[] = []
  function draw(lines: Line[]) {
    current = lines
    const src = map.getSource<GeoJSONSource>('routes')
    src?.setData({
      type: 'FeatureCollection',
      features: lines.map((l) => ({
        type: 'Feature' as const,
        properties: { color: l.color, estimated: l.estimated },
        geometry: { type: 'LineString' as const, coordinates: l.coords },
      })),
    })
  }
  map.once('style.load', () => {
    map.addSource('routes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
    for (const id of ['outline', 'plan', 'estimate']) {
      map.addLayer({
        id,
        source: 'routes',
        type: 'line',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        ...(id === 'outline' ? {} : { filter: ['==', ['get', 'estimated'], id === 'estimate'] as const }),
        paint: {
          'line-color': id === 'outline' ? '#ffffff' : ['get', 'color'],
          'line-width': id === 'outline' ? 7.5 : 4.5,
          'line-opacity': 0.98,
          ...(id === 'estimate' ? { 'line-dasharray': [1, 2] } : {}),
        },
      })
    }
    draw(current)
    hooks.move()
  })
  return {
    project: (p) => map.project(ll(p)),
    fit: (p, instant) => {
      const b = new gl.LngLatBounds()
      p.forEach((s) => b.extend(ll(s)))
      map.fitBounds(b, {
        padding: space(el),
        duration: instant ? 0 : 560,
        maxZoom: p.length === 1 ? 12.8 : 16,
        linear: true,
      })
    },
    focus: (p) =>
      map.easeTo({ center: ll(p), zoom: Math.max(map.getZoom(), 14.5), offset: [0, -40], duration: 460 }),
    zoom: (n) => map.zoomTo(map.getZoom() + n, { duration: 300 }),
    draw,
    remove: () => map.remove(),
    resize: () => map.resize(),
  }
}
