import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chatImages, coverImage } from '../images.mjs'

const data = (bytes) => 'data:image/jpeg;base64,' + bytes.toString('base64')
const original = readFileSync(new URL('../public/photos/inari.jpg', import.meta.url))

test('单次对话只接受有界的 JPEG 图片，拒绝远程地址、损坏数据和尺寸伪造', () => {
  assert.deepEqual(chatImages(), [])
  const picture = data(original)
  const images = [picture, picture, picture, picture]
  assert.deepEqual(chatImages(images), images)
  assert.ok(coverImage(picture).equals(original))
  const invalid = [
    null,
    'https://example.org/photo.jpg',
    'data:image/png;base64,AA==',
    picture + '!',
    data(original.subarray(0, -2)),
    data(Buffer.concat([original, Buffer.from('trailing')])),
    data(Buffer.from([255, 216, 255, 218, 0, 8, 1, 0, 0, 0, 255, 217])),
  ]
  for (const value of invalid) {
    assert.throws(() => chatImages([value]), { status: 400 })
    assert.throws(() => coverImage(value), { status: 400 })
  }
  const wide = Buffer.from(original)
  const frame = Math.max(wide.indexOf(Buffer.from([255, 192])), wide.indexOf(Buffer.from([255, 194])))
  assert.ok(frame > 0)
  wide.writeUInt16BE(2000, frame + 7)
  assert.equal(chatImages([data(wide)]).length, 1)
  assert.throws(() => coverImage(data(wide)), { status: 413 })
  wide.writeUInt16BE(3000, frame + 7)
  assert.throws(() => chatImages([data(wide)]), { status: 413 })
  assert.throws(() => chatImages([data(Buffer.alloc(1024 * 1024 + 5))]), { status: 413 })
  assert.throws(() => coverImage(data(Buffer.alloc(320 * 1024 + 5))), { status: 413 })
})
