// Run only on the host. Match the expected ID as well as the exact account name.
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
const [name, id] = process.argv.slice(2)
if (!name || !/^[1-9]\d*$/.test(id)) throw Error('请指定用户名和账号 ID')
const db = new DatabaseSync(join(process.env.DATA_DIR || join(import.meta.dirname, 'data'), 'roam.sqlite'))
db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
try {
  const result = db
    .prepare('UPDATE users SET admin=1 WHERE username=? AND id=? AND disabled=0')
    .run(name, Number(id))
  if (!result.changes) throw Error('未匹配到可用账号')
  db.exec('COMMIT')
  console.log('管理员权限已设置')
} finally {
  db.close()
}
