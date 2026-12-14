import { useState, useRef, useEffect, useMemo } from 'react'
import { MapPin, Search as SearchIcon, X, LoaderCircle, MapPinPlus } from 'lucide-react'
import { localSearch } from '../places.mjs'
import { sampleStops, meters, type Place } from './model'

type SearchProps = {
  center?: Place
  select: (p: Place) => void
  initial?: string
  onInput?: (v: string) => void
  placeholder?: string
  onPick?: () => void
  autoFocus?: boolean
  known?: Place[]
}
export function Search({
  center,
  select,
  initial = '',
  onInput,
  placeholder = '搜索城市、景点、餐厅…',
  onPick,
  autoFocus,
  known = [],
}: SearchProps) {
  const [value, setValue] = useState(initial)
  const [open, setOpen] = useState(false)
  const [remote, setRemote] = useState<{ key: string; results: Place[] }>()
  const [composing, setComposing] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [index, setIndex] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  const query = value.trim().replace(/\s+/g, ' ')
  // Use the same small alias index as the server. Common searches are
  // immediately available even before a network connection is established.
  const local = useMemo(() => (open && query ? localSearch(query) : undefined), [open, query])
  const key = useMemo(() => {
    if (!local || local.exact || query.length < 2 || composing) return ''
    const params = new URLSearchParams({ q: query })
    if (center) {
      // Match the server's coarse search bias. Precise stop coordinates stay local.
      params.set('lat', center.lat.toFixed(2))
      params.set('lng', center.lng.toFixed(2))
    }
    return params.toString()
  }, [query, local, composing, center?.lat, center?.lng])
  const results = useMemo(() => {
    if (!open) return []
    const found: Place[] = []
    const q = query.toLowerCase()
    function add(p: Place) {
      if (!found.some((m) => m.name === p.name && meters(m, p) < 200)) found.push(p)
    }
    for (const places of [known, sampleStops]) {
      for (const p of places) {
        if (q ? p.name.toLowerCase().includes(q) : center && meters(p, center) < 40000) add(p)
        if (found.length === 8) return found
      }
    }
    for (const p of (remote?.key === key ? remote.results : local?.matches) ?? []) {
      add(p)
      if (found.length === 8) break
    }
    return found
  }, [open, query, known, center?.lat, center?.lng, remote, local, key])
  useEffect(() => {
    if (!key || key === remote?.key) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const data = await fetch('/api/search?' + key, { signal: controller.signal }).then((r) => r.json())
        if (data.error) throw new Error(data.error)
        if (!controller.signal.aborted) setRemote({ key, results: data.results })
      } catch (e) {
        if (!controller.signal.aborted)
          setError(e instanceof TypeError ? '网络不可用，请重试或在地图上选点' : (e as Error).message)
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }, 350)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [key, remote?.key])
  function change(v: string) {
    setIndex(-1)
    setError('')
    setValue(v)
    onInput?.(v)
    setOpen(true)
  }
  function choose(place: Place) {
    setOpen(false)
    setValue(onInput ? place.name : '')
    setIndex(-1)
    input.current?.blur()
    select(place)
  }
  return (
    <div
      className={'search-box' + (open ? ' searching' : '')}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false)
      }}
    >
      <div className="search-field">
        <SearchIcon size={19} />
        <input
          ref={input}
          type="text"
          placeholder={placeholder}
          aria-label={placeholder}
          autoComplete="off"
          value={value}
          autoFocus={autoFocus}
          maxLength={100}
          onFocus={() => setOpen(true)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Escape') {
              e.stopPropagation()
              setOpen(false)
              input.current?.blur()
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              setIndex(Math.max(0, Math.min(results.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1))))
            }
            if (e.key === 'Enter' && open) {
              e.preventDefault()
              if (results.length) choose(results[Math.max(0, index)] || results[0])
            }
          }}
        />
        {loading ? (
          <LoaderCircle className="spin" size={17} />
        ) : value ? (
          <button
            type="button"
            className="icon tiny"
            aria-label="清空搜索"
            onClick={() => {
              change('')
              input.current?.focus()
            }}
          >
            <X size={15} />
          </button>
        ) : null}
      </div>
      {open && (query || onPick || results.length > 0) && (
        <div className="results popover" onMouseDown={(e) => e.preventDefault()}>
          {!query && results.length > 0 && <h4>附近地点</h4>}
          {results.map((p, i) => (
            <button
              className={'result' + (index === i ? ' highlight' : '')}
              type="button"
              key={i}
              onClick={() => choose(p)}
            >
              <MapPin size={17} />
              <span>
                <b>{p.name}</b>
                <small>{p.address}</small>
              </span>
            </button>
          ))}
          {!results.length && query && (
            <p>{loading ? '正在搜索…' : error || '没有匹配地点，试试当地语言或英文名称'}</p>
          )}
          {onPick && (
            <button
              className="text-button pick-result"
              type="button"
              onClick={() => {
                setOpen(false)
                onPick()
              }}
            >
              <MapPinPlus size={17} />
              在地图上选点
            </button>
          )}
        </div>
      )}
    </div>
  )
}
