import type { StyleSpecification, LayerSpecification } from 'maplibre-gl'

// A deliberately light basemap so that the itinerary is the strongest line.
export function mapStyle(): StyleSpecification {
  const layers: LayerSpecification[] = [
    { id: 'paper', type: 'background', paint: { 'background-color': '#f4f2ee' } },
  ]
  const add = (sourceLayer: string, spec: Record<string, unknown>) => {
    layers.push({ source: 'osm', 'source-layer': sourceLayer, ...spec } as LayerSpecification)
  }
  const zoom = (...values: number[]) => ['interpolate', ['exponential', 1.6], ['zoom'], ...values]
  const is = (...classes: string[]) => ['match', ['get', 'class'], classes, true, false]
  const fill = (id: string, sourceLayer: string, color: string, filter?: unknown, minzoom = 0, opacity = 1) => {
    add(sourceLayer, {
      id,
      type: 'fill',
      minzoom,
      ...(filter ? { filter } : {}),
      paint: { 'fill-color': color, 'fill-opacity': opacity },
    })
  }
  const line = (
    id: string,
    sourceLayer: string,
    filter: unknown,
    color: string,
    stops: number[],
    minzoom = 0,
    other = {},
  ) => {
    add(sourceLayer, {
      id,
      type: 'line',
      filter,
      minzoom,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': color, 'line-width': zoom(...stops), ...other },
    })
  }
  fill('city', 'landuse', '#eeede9', is('residential', 'commercial', 'retail'))
  fill('facility', 'landuse', '#ece7e1', is('school', 'college', 'university', 'hospital', 'industrial'))
  fill('religion', 'landuse', '#f1e4d4', is('religious'))
  fill('parks', 'park', '#cfe9c5', ['==', ['geometry-type'], 'Polygon'], 9, 0.6)
  fill(
    'garden',
    'landuse',
    '#c5e5ba',
    is('garden', 'park', 'grass', 'recreation_ground', 'cemetery', 'village_green'),
  )
  fill('field', 'landcover', '#c9e8bf', is('grass', 'farmland', 'wetland', 'meadow'))
  fill('forest', 'landcover', '#b6ddb0', is('wood', 'forest', 'scrub'))
  fill('beach', 'landcover', '#f8e7c6', is('sand'))
  fill('water', 'water', '#a4d8f4')
  line('stream', 'waterway', is('river', 'canal', 'stream'), '#9fd5f1', [9, 0.6, 14, 2.4, 18, 8], 8)
  fill('buildings', 'building', '#dfded9', undefined, 14, 0.65)
  line('border', 'boundary', ['<=', ['get', 'admin_level'], 4], '#bbb5c6', [2, 0.5, 8, 1.4, 14, 1.5], 0, {
    'line-dasharray': [4, 4],
  })
  const roads: [string, string[], number[], string, string, number][] = [
    ['path', ['track', 'path'], [14, 0.9, 17, 3.4, 19, 7], '#fffdfa', '#e6e4df', 13],
    [
      'road',
      ['minor', 'service', 'unclassified', 'residential', 'living_street'],
      [10, 0.25, 13, 1.7, 15, 5, 18, 17],
      '#fff',
      '#e3e1dc',
      10,
    ],
    ['avenue', ['tertiary', 'secondary'], [9, 0.6, 12, 2, 14, 5.5, 16, 13, 18, 30], '#fff', '#dfddd6', 8],
    [
      'highway',
      ['primary', 'trunk', 'motorway'],
      [5, 0.5, 10, 1.8, 13, 5, 15, 11.5, 18, 36],
      '#ffe6a7',
      '#ecd29a',
      5,
    ],
  ]
  for (const outline of [true, false])
    for (const [id, classes, width, color, edge, min] of roads) {
      const cased = width.map((s, i) => (i % 2 === 0 ? s : s + (width[i - 1] < 13 ? 0.45 : 1.6)))
      line(
        id + (outline ? '-edge' : ''),
        'transportation',
        is(...classes),
        outline ? edge : color,
        outline ? cased : width,
        min,
      )
    }
  line('rail', 'transportation', is('rail', 'transit'), '#c3c7cb', [10, 0.6, 14, 2.5, 18, 6], 10)
  line('rail-inner', 'transportation', is('rail', 'transit'), '#fff', [10, 0.3, 14, 1.2, 18, 4], 11, {
    'line-dasharray': [3, 4],
  })
  const label = (
    id: string,
    sourceLayer: string,
    minzoom: number,
    color: unknown,
    size: unknown,
    filter: unknown,
    layout = {},
    maxzoom = 24,
  ) => {
    add(sourceLayer, {
      id,
      minzoom,
      maxzoom,
      type: 'symbol',
      filter,
      layout: {
        'text-field': [
          'coalesce',
          ['get', 'name:zh'],
          ['get', 'name:zh-Hans'],
          ['get', 'name'],
          ['get', 'name:en'],
        ],
        'text-font': ['Noto Sans Regular'],
        'text-size': size,
        'text-padding': 5,
        'text-max-width': 9,
        ...layout,
      },
      paint: { 'text-color': color, 'text-halo-color': 'rgba(255,255,255,.96)', 'text-halo-width': 1.8 },
    })
  }
  label(
    'streets',
    'transportation_name',
    12,
    '#83888c',
    11,
    is('trunk', 'primary', 'secondary', 'tertiary', 'motorway'),
    { 'symbol-placement': 'line', 'symbol-spacing': 360 },
  )
  label('water-label', 'waterway', 11, '#4086ab', 13, is('canal', 'river'), {
    'symbol-placement': 'line',
    'text-letter-spacing': 0.2,
  })
  label('districts', 'place', 11, '#7c8586', 13, is('neighbourhood', 'quarter', 'suburb', 'village'), {
    'text-letter-spacing': 0.1,
    'text-padding': 16,
  })
  label('poi', 'poi', 14.8, '#697782', 11.5, ['all', ['has', 'name'], ['<', ['get', 'rank'], 14]], {
    'text-padding': 24,
  })
  const sights = is(
    'park',
    'garden',
    'attraction',
    'museum',
    'monument',
    'place_of_worship',
    'stadium',
    'railway',
    'bus',
    'viewpoint',
    'castle',
    'station',
  )
  const sightColor = [
    'match',
    ['get', 'class'],
    ['park', 'garden'],
    '#538558',
    ['railway', 'bus', 'station'],
    '#437ab0',
    '#95704d',
  ]
  label('sights', 'poi', 12.7, sightColor, 12.5, ['all', ['has', 'name'], sights], { 'text-padding': 13 })
  label('town', 'place', 7, '#535e66', 15, is('town', 'village'), {}, 13)
  label('cities', 'place', 4, '#45515b', zoom(4, 12, 10, 17, 14, 23), is('city'), {}, 14)
  label('countries', 'place', 1, '#52636a', 15, is('country'), {}, 8)
  return {
    version: 8,
    sources: { osm: { type: 'vector', tiles: ['mantu://basemap/{z}/{x}/{y}.pbf'], maxzoom: 14 } },
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    layers,
  }
}
