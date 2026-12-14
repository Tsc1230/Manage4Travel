// Bundle dependency license texts only for installed production packages.
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
const read = (path) => readFileSync(path, 'utf8')
const files = Object.entries(JSON.parse(read('package-lock.json')).packages)
const output = [
  '漫途 · 资料来源及开源许可证',
  read('THIRD_PARTY.md'),
  read('PHOTO_CREDITS.md'),
]
for (const [path, entry] of files) {
  if (!path || entry.dev || !existsSync(path)) continue
  const name = readdirSync(path).find((p) => /^licen[cs]e(?:\.md|\.txt)?$/i.test(p))
  output.push([path.replace('node_modules/', ''), entry.version, entry.license].join(' '))
  if (name) output.push(read(path + '/' + name))
  else if (path.endsWith('/murmurhash-js')) {
    const markdown = read(path + '/README.md')
    const start = markdown.indexOf('## License (MIT)')
    if (start < 0) throw new Error('Missing murmurhash-js license')
    output.push(markdown.slice(start))
  }
}
writeFileSync('dist/notices.txt', output.join('\n\n'))
