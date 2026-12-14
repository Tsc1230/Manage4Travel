// Re-encode locally so neither the original file nor its EXIF location is uploaded.
// Chat keeps finer detail for small text. Covers are viewed in a much smaller frame.
export const acceptImages = 'image/jpeg,image/png,image/webp'
export const maxChatImages = 4
const invalidFormat = '请选择 JPG、PNG 或 WebP 图片'
const unreadable = '图片读取失败，请换一张图片或重新截图'
const signatures = [
  [0xff, 0xd8, 0xff],
  [137, 80, 78, 71, 13, 10, 26, 10],
  [82, 73, 70, 70, -1, -1, -1, -1, 87, 69, 66, 80],
]

async function loadImage(file: File) {
  if (file.size > 20 * 1024 * 1024) throw new Error('单张图片不能超过 20 MB')
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  if (!signatures.some((bytes) => bytes.every((byte, i) => byte < 0 || byte === header[i])))
    throw new Error(invalidFormat)
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    return image
  } catch {
    throw new Error(unreadable)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function encode(canvas: HTMLCanvasElement, quality: number) {
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (blob) => {
        if (blob?.type === 'image/jpeg') resolve(blob)
        else reject(new Error(unreadable))
      },
      'image/jpeg',
      quality,
    ),
  )
}

export async function prepareImage(file: File, purpose: 'chat' | 'cover'): Promise<string> {
  const image = await loadImage(file)
  const width = image.naturalWidth,
    height = image.naturalHeight
  if (!width || !height) throw new Error(unreadable)
  const chat = purpose === 'chat'
  const maxBytes = (chat ? 1024 : 320) * 1024
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { alpha: false })
  if (!context) throw new Error(unreadable)
  let scale = Math.min(1, (chat ? 2560 : 1440) / Math.max(width, height))
  try {
    for (const quality of [chat ? 0.92 : 0.86, 0.8, 0.76, 0.72, 0.68]) {
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      context.fillStyle = 'white'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.imageSmoothingQuality = 'high'
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      const blob = await encode(canvas, quality)
      if (blob.size <= maxBytes) {
        return new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result))
          reader.onerror = () => reject(new Error(unreadable))
          reader.readAsDataURL(blob)
        })
      }
      if (quality <= 0.8) scale *= 0.78
    }
    throw new Error('图片过大，请裁剪后重试')
  } finally {
    canvas.width = canvas.height = 0
  }
}
