import { createServer } from 'node:http'
import { readPackage, validQuery } from './reader.mjs'

// This is an internal service with no published port, secrets or data mounts.
// Only one short-lived browser runs at a time. Never log URLs or page contents.
export function createReaderServer(read = readPackage) {
  let busy = false
  return createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    const send = (status, value = {}) => {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true })
    if (req.method !== 'POST' || req.url !== '/read') return send(404)
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return send(415)
    const size = Number(req.headers['content-length'])
    if (!Number.isInteger(size) || size < 1 || size > 1024) return send(413)
    let query
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      query = JSON.parse(Buffer.concat(chunks).toString())
      if (!validQuery(query)) return send(400)
    } catch {
      return send(400)
    }
    if (busy) return send(429)
    busy = true
    const abort = new AbortController()
    res.once('close', () => abort.abort())
    try {
      const result = await read(query, AbortSignal.any([abort.signal, AbortSignal.timeout(28000)]))
      send(200, result)
    } catch {
      send(502)
    } finally {
      busy = false
    }
  })
}
if (import.meta.main) createReaderServer().listen(3300, '0.0.0.0')
