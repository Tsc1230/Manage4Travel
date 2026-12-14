// The browser rasterizes all supported input formats into JPEG. Never fetch a URL
// supplied by a client or pass an arbitrary MIME type on to the model or browser.
export class ImageError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const prefix = 'data:image/jpeg;base64,'
const invalid = () => {
  throw new ImageError(400, '图片格式无效或文件不完整，请重新选择图片')
}

// Inspect JPEG markers without allocating a decoded bitmap on the server.
function checkJpeg(bytes, edge) {
  if (bytes.length < 12 || bytes.readUInt16BE(0) !== 0xffd8) invalid()
  let i = 2,
    frame = false,
    scan = false,
    quantization = false
  while (i + 1 < bytes.length) {
    if (bytes[i++] !== 0xff) invalid()
    while (bytes[i] === 0xff) i++
    const marker = bytes[i++]
    if (marker === 0xd9 && scan && i === bytes.length) return
    if (i + 2 > bytes.length) invalid()
    const length = bytes.readUInt16BE(i)
    const end = i + length
    if (length < 2 || end > bytes.length) invalid()
    if (marker === 0xc0 || marker === 0xc2) {
      if (frame || length < 11 || bytes[i + 2] !== 8 || length !== 8 + 3 * bytes[i + 7]) invalid()
      const height = bytes.readUInt16BE(i + 3),
        width = bytes.readUInt16BE(i + 5)
      if (!height || !width) invalid()
      if (Math.max(width, height) > edge) throw new ImageError(413, '图片尺寸过大，请缩小后重试')
      frame = true
    } else if (marker === 0xdb) {
      if (length < 67) invalid()
      quantization = true
    } else if (marker === 0xda) {
      if (!frame || !quantization || length < 8 || length !== 6 + 2 * bytes[i + 2]) invalid()
      scan = true
      i = end
      // Escaped 0xff and restart markers belong to the entropy-coded scan.
      while (i < bytes.length) {
        i = bytes.indexOf(0xff, i)
        if (i < 0) invalid()
        const next = bytes[i + 1]
        if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break
        i += 2
      }
      if (i === end) invalid()
      continue
    } else if (!(marker >= 0xe0 && marker <= 0xef) && ![0xfe, 0xc4, 0xdd].includes(marker)) invalid()
    i = end
  }
  invalid()
}

function readJpeg(value, maxBytes, edge) {
  if (typeof value !== 'string' || !value.startsWith(prefix)) invalid()
  const data = value.slice(prefix.length)
  if (data.length > Math.ceil(maxBytes / 3) * 4) throw new ImageError(413, '图片文件过大，请压缩后重试')
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > maxBytes || bytes.toString('base64') !== data) invalid()
  checkJpeg(bytes, edge)
  return bytes
}

export const coverImage = (value) => readJpeg(value, 320 * 1024, 1440)

export function chatImages(images = []) {
  if (!Array.isArray(images)) invalid()
  if (images.length > 4) throw new ImageError(400, '一次最多上传 4 张图片')
  for (const value of images) readJpeg(value, 1024 * 1024, 2560)
  return images
}
