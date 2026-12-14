import walk from './kyoto-walk.json'

export type Place = { name: string; address: string; lat: number; lng: number; photo?: string }
export type Guide = {
  noteLinks?: { title: string; url: string }[]
  searchedNotes?: boolean
  text: string
  sources: { title: string; url: string }[]
  xiaohongshuUrl: string
  createdAt: number
}
export type Stop = Place & {
  guide?: Guide
  id: string
  start: string
  end: string
  note: string
  mode: 'walk' | 'bike' | 'car' | 'train'
}
export type Day = { stops: Stop[] }
export type Trip = {
  role?: 'owner' | 'editor' | 'viewer'
  shared?: boolean
  version?: number
  ownerName?: string
  editedBy?: string
  id: string
  updatedAt: number
  title: string
  start: string
  cover: string
  destination: Place
  days: Day[]
  checklist: { id: string; text: string; done: boolean }[]
}
export const uid = () => crypto.randomUUID()
// Only a freshly prepared guest/draft cover may contain inline pixels. Saved
// covers resolve through the same authenticated origin as their trip.
export function photo(name: string) {
  if (typeof name !== 'string') return '/photos/spring.jpg'
  if (/^upload_[a-f0-9-]{36}$/.test(name)) return '/api/covers/' + name
  if (/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(name)) return name
  return '/photos/' + (/^[a-zA-Z0-9_-]{1,80}$/.test(name) ? name : 'spring') + '.jpg'
}
export const covers = ['spring', 'kyoto', 'pagoda', 'hangzhou', 'paris', 'tokyo', 'arashiyama', 'inari']
export const pad = (n: number) => String(n).padStart(2, '0')
export function isoDate(d = new Date()) {
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-')
}
export function dateAt(start: string, index = 0) {
  const d = new Date(start + 'T12:00:00')
  d.setDate(d.getDate() + index)
  return d
}
export function dateRange(trip: Trip) {
  const end = isoDate(dateAt(trip.start, trip.days.length - 1))
  const date = trip.start.replaceAll('-', '.')
  return trip.days.length === 1
    ? date
    : date + ' – ' + (trip.start.slice(0, 4) === end.slice(0, 4) ? end.slice(5) : end).replaceAll('-', '.')
}
export function dayLabel(start: string, index: number) {
  const d = dateAt(start, index)
  return d.getMonth() + 1 + '月' + d.getDate() + '日 周' + '日一二三四五六'[d.getDay()]
}
export const checklist = () =>
  ['身份证 / 护照', '机票和酒店订单', '充电器和移动电源', '换洗衣物', '洗漱用品', '雨伞'].map((text, i) => ({
    id: 'list-' + i,
    text,
    done: false,
  }))
const spot = (
  name: string,
  lat: number,
  lng: number,
  address: string,
  photo: string,
  start: string,
  end: string,
  note: string,
  mode: Stop['mode'] = 'walk',
): Stop => ({
  id: photo || name,
  photo,
  name,
  lat,
  lng,
  address: '日本 · 京都市 · ' + address,
  start,
  end,
  note,
  mode,
})
const east = [
  spot(
    '清水寺',
    34.994741,
    135.784871,
    '东山区清水 1-294',
    'kiyomizu',
    '08:30',
    '10:00',
    '趁早去清水舞台看京都全景',
  ),
  spot(
    '二年坂·三年坂',
    34.998528,
    135.780835,
    '东山区桝屋町',
    'ninenzaka',
    '10:15',
    '11:30',
    '逛石板小路，尝一份抹茶甜点',
  ),
  spot(
    '八坂神社',
    35.003555,
    135.778468,
    '东山区祇园町北侧 625',
    'yasaka',
    '11:45',
    '12:30',
    '参拜神社，打卡朱红色西楼门',
  ),
  spot(
    '祇园花见小路',
    35.002233,
    135.774773,
    '东山区祇园町南侧',
    'gion',
    '12:45',
    '14:00',
    '找一家町家料理店吃午餐',
  ),
  spot('锦市场', 35.00502, 135.76497, '中京区锦小路通', 'nishiki', '14:20', '16:00', '尝尝玉子烧和新鲜海味'),
]
export const sample: Trip = {
  id: 'kyoto-sample',
  updatedAt: 0,
  title: '京都春日漫游',
  start: '2027-04-03',
  cover: 'spring',
  destination: { name: '京都', address: '日本 · 京都府', lat: 35.0116, lng: 135.7681 },
  days: [
    { stops: east },
    {
      stops: [
        spot(
          '岚山竹林',
          35.017,
          135.6716,
          '右京区嵯峨野',
          'arashiyama',
          '08:00',
          '09:30',
          '清晨沿竹林小径散步',
        ),
        spot('渡月桥', 35.0129, 135.6778, '右京区岚山', '', '10:00', '11:30', '沿桂川散步，欣赏岚山风景'),
        spot(
          '金阁寺',
          35.0394,
          135.7292,
          '北区金阁寺町 1',
          'kinkakuji',
          '13:30',
          '15:00',
          '看金阁映在镜湖池上',
          'car',
        ),
      ],
    },
    {
      stops: [
        spot(
          '伏见稻荷大社',
          34.9671,
          135.7727,
          '伏见区深草薮之内町 68',
          'inari',
          '08:00',
          '10:30',
          '穿过千本鸟居',
        ),
        spot(
          '京都站',
          34.9858,
          135.7588,
          '下京区东盐小路町',
          '',
          '11:30',
          '13:00',
          '午餐，购买伴手礼',
          'train',
        ),
        spot('京都塔', 34.9875, 135.7593, '下京区乌丸通七条下', '', '13:15', '14:30', '登塔俯瞰城市'),
      ],
    },
  ],
  checklist: checklist(),
}
export const sampleStops = sample.days.flatMap((d) => d.stops)
export function meters(a: Place, b: Place) {
  const rad = Math.PI / 180
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2
  return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)))
}
export function leg(a: Stop, b: Stop) {
  const k = east.findIndex((p, i) => i < east.length - 1 && meters(p, a) < 1 && meters(east[i + 1], b) < 1)
  if (k >= 0 && b.mode === 'walk') return { ...walk[k], estimated: false }
  const dist = meters(a, b)
  const speed = { walk: 4.5, bike: 14, car: 32, train: 45 }[b.mode]
  return {
    coords: [
      [a.lng, a.lat],
      [b.lng, b.lat],
    ],
    meters: dist,
    minutes: Math.max(1, Math.round((dist * 1.25 * 0.06) / speed)),
    estimated: true,
  }
}
export const distanceText = (m: number) => (m < 1000 ? Math.round(m) + ' 米' : (m / 1000).toFixed(1) + ' 公里')
export const timeText = (m: number) =>
  (m >= 60 ? Math.floor(m / 60) + ' 小时 ' : '') + (m % 60 || !m ? (m % 60) + ' 分钟' : '')
export const timeOf = (s: Stop) => [s.start, s.end].filter(Boolean).join(' – ')
export const countStops = (t: Trip) => t.days.reduce((a, d) => a + d.stops.length, 0)
export function asPlace(p: Place): Place {
  const { name, address, lat, lng, photo } = p
  return { name, address, lat, lng, photo }
}
export function tripText(t: Trip) {
  return [
    t.title,
    dateRange(t),
    ...t.days.flatMap((day, i) => [
      '\n第 ' + (i + 1) + ' 天 · ' + dayLabel(t.start, i),
      ...day.stops.map((s, n) =>
        [
          n + 1 + '. ' + timeOf(s) + '  ' + s.name,
          s.address,
          s.note,
          'https://www.google.com/maps/search/?api=1&query=' + s.lat + ',' + s.lng,
        ]
          .filter(Boolean)
          .join('\n'),
      ),
    ]),
    '\n出行清单',
    ...t.checklist.map((c) => (c.done ? '☑ ' : '☐ ') + c.text),
  ].join('\n')
}
