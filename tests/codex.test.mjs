import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { createAgent } from '../agent.mjs'

// Real app-server and loopback transport. All provider, reader and travel
// requests stay in-memory, including those from a misbehaving model.
const installed = spawnSync('codex', ['--version'], { stdio: 'ignore' }).error?.code !== 'ENOENT'
const trip = {
  id: 'PRIVATE-trip',
  role: 'editor',
  title: '海边旅行',
  start: '2027-04-10',
  destination: { name: '济州岛' },
  cover: 'PRIVATE-cover',
  checklist: [{ id: 'item', text: 'PRIVATE-item', done: false }],
  days: [
    { stops: [{ id: 'a', name: '机场', lat: 33.51, lng: 126.49, note: 'https://old.example.org/a' }] },
    { stops: [] },
    { stops: [{ id: 'c', name: '酒店', lat: 33.5, lng: 126.5 }] },
  ],
}
const chat = {
  kind: 'chat',
  day: 0,
  message: '只调整第3天的行程',
  history: [{ role: 'user', content: '旧消息 https://old.example.org/b' }],
  trip,
}
const url = 'https://h5.m.fliggy.hk/app/trip/rx-travel-detail/pages/index?id=9876543210000'
const visit = { ...chat, message: url + '&shareId=PRIVATE-share&_projVer=2.0.1第3天改成这里的西南线B' }
const add = { op: 'add', day: 3, name: '挟才海水浴场', lat: 33.394, lng: 126.239, address: '' }
const call = (name, call_id, args) => ({
  type: 'function_call',
  name,
  call_id,
  arguments: JSON.stringify(args),
})
const preview = (id, ...changes) => call('preview_changes', id, { changes })
const answer = (text = '请确认草稿。') => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text }],
})
const feedback = (request, id) =>
  JSON.parse(request.input.find((x) => x.type === 'function_call_output' && x.call_id === id).output)

function mock(rounds) {
  const requests = [],
    reads = [],
    lookups = []
  const ask = createAgent({
    baseUrl: 'https://example.org/v1',
    apiKey: 'demo',
    model: 'demo',
    codexBin: 'codex',
    request: async (url, init) => {
      const body = JSON.parse(init.body)
      requests.push({ url, auth: init.headers.Authorization, body })
      const output = typeof rounds === 'function' ? rounds(body) : rounds[requests.length - 1]
      return output ? Response.json({ status: 'completed', output }) : new Response(null, { status: 500 })
    },
    readPackage: async ({ id, packageName, signal }) => {
      reads.push({ id, packageName, signal })
      return {
        text: packageName ? '途经挟才海水浴场' : '套餐1 西线\n套餐2 西南线B',
        packageName,
        verified: !!packageName,
      }
    },
    executeTool: async (name, args, { userId }) => {
      lookups.push({ name, args, userId })
      return { data: { result: '位置已确认' } }
    },
  })
  return {
    requests,
    reads,
    lookups,
    send: (body = chat, selected = {}, id = 7) =>
      ask(id, body, AbortSignal.timeout(15000), { protocol: 'responses', ...selected }),
  }
}

describe('Codex app-server', { skip: !installed && '未安装 Codex CLI' }, () => {
  test('按用户指定的日期纠错并返回可执行预览，每一轮使用受信任的模型、强度与工具', async () => {
    const before = structuredClone(trip)
    const { send, requests } = mock([
      [preview('wrong', { ...add, day: 1 })],
      [preview('right', add)],
      [answer()],
    ])
    const result = await send(
      { ...chat, model: 'PRIVATE-model', apiKey: 'PRIVATE-key' },
      {
        model: 'chosen-model',
        effort: 'high',
      },
    )
    assert.equal(result.engine, 'codex')
    assert.deepEqual(result.changes, [add])
    assert.deepEqual(trip, before)
    assert.equal(requests.length, 3)
    for (const { url, auth, body } of requests) {
      assert.equal(url, 'https://example.org/v1/responses')
      assert.equal(auth, 'Bearer demo')
      assert.equal(body.model, 'chosen-model')
      assert.equal(body.reasoning.effort, 'high')
      assert.equal(body.store, false)
      assert.doesNotMatch(JSON.stringify(body), /PRIVATE|old\.example|mantu-turn-|CODEX_HOME/)
      assert.deepEqual(body.tools.map((t) => t.name || t.type).sort(), [
        'calculate_route',
        'get_weather',
        'preview_changes',
        'search_places',
        'web_search',
      ])
    }
    assert.match(feedback(requests[1].body, 'wrong').error, /第 3 天/)
    const ok = feedback(requests[2].body, 'right')
    assert.deepEqual(ok.days, [3])
    assert.equal(ok.saved, false)
  })

  test('仅允许读取本轮商品编号，核实套餐前禁止预览，读取后可继续', async () => {
    const pkg = (id, link) => call('read_package', id, { link, packageName: '西南线B' })
    const { send, requests, reads } = mock([
      [preview('early', add), pkg('invalid', 2)],
      [pkg('read', 1)],
      [preview('ready', add)],
      [answer('已按套餐整理 [1]。')],
    ])
    const result = await send(visit)
    assert.equal(reads.length, 1)
    assert.equal(reads[0].id, '9876543210000')
    assert.equal(reads[0].packageName, '西南线B')
    assert.ok(reads[0].signal instanceof AbortSignal)
    assert.doesNotMatch(JSON.stringify(requests), /PRIVATE-share/)
    assert.equal(feedback(requests[1].body, 'early').ok, false)
    assert.ok(feedback(requests[1].body, 'invalid').error)
    assert.match(feedback(requests[2].body, 'read').text, /挟才海水浴场/)
    assert.deepEqual(
      result.sources.map((s) => s.url),
      [url],
    )
    assert.deepEqual(result.changes, [add])
  })

  test('无套餐证据时保留追问，用户补图后可按照片补记和调整已有站点', async () => {
    const change = { op: 'update', id: 'c', note: '集合' }
    const first = mock([[preview('a', change)], [answer()]])
    const missing = await first.send(visit)
    assert.deepEqual(missing.changes, [])
    assert.match(missing.reply, /截图/)
    const image =
      'data:image/jpeg;base64,' +
      readFileSync(new URL('../public/photos/inari.jpg', import.meta.url)).toString('base64')
    const { send, requests } = mock([[preview('b', change, add)], [answer()]])
    const result = await send({ ...visit, images: [image], imageMode: 'memory' })
    const [prompt, photo] = requests[0].body.input[0].content
    assert.equal(JSON.parse(prompt.text).imageMode, 'memory')
    assert.deepEqual(photo, { type: 'input_image', image_url: image, detail: 'high' })
    assert.match(result.notice, /截图/)
    assert.deepEqual(result.changes, [change, add])
  })

  test('仅打开商品首页不能验证套餐，对话中可回答套餐名称，接着调整未保存的草稿', async () => {
    const browse = (packageName) => call('read_package', 'read', { link: 1, packageName })
    const list = mock([
      [browse('')],
      [
        { type: 'web_search_call', status: 'completed', action: { type: 'open_page', url } },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '商品', annotations: [{ type: 'url_citation', url }] }],
        },
        preview('early', add),
      ],
      [answer()],
    ])
    const first = await list.send({ ...chat, message: url + '第3天用这里的套餐' })
    assert.match(first.reply, /套餐2 西南线B/)
    assert.deepEqual(first.changes, [])
    assert.equal(feedback(list.requests.at(-1).body, 'early').ok, false)
    const next = mock([[browse('西南线B')], [preview('ready', add)], [answer('### **第 3 天**')]])
    const result = await next.send({
      ...chat,
      message: '西南线B',
      history: [
        { role: 'user', content: url + '&shareId=PRIVATE-share第3天用这里的套餐' },
        { role: 'assistant', content: first.reply },
      ],
    })
    assert.deepEqual(result.changes, [add])
    assert.equal(result.reply, '第 3 天')
    assert.equal(next.reads[0].id, '9876543210000')
    assert.doesNotMatch(JSON.stringify(next.requests), /PRIVATE-share/)
    const updated = { ...add, start: '11:00' }
    const revise = mock([[preview('revised', updated)], [answer()]])
    const final = await revise.send({
      ...chat,
      message: '刚才那站改到上午十一点',
      pendingPreview: result.changes,
    })
    assert.deepEqual(JSON.parse(revise.requests[0].body.input[0].content).pendingPreview, [add])
    assert.deepEqual(final.changes, [updated])
  })

  test('无效参数整批拒绝，最终预览失败时不会沿用早先的草稿', async () => {
    const { send, requests } = mock([
      [preview('valid', add)],
      [call('preview_changes', 'override', { changes: [add], tripId: 'other-trip' })],
      [preview('invalid', add, { op: 'remove', id: 'missing' })],
      [answer()],
    ])
    const result = await send()
    assert.equal(feedback(requests[2].body, 'override').ok, false)
    assert.equal(feedback(requests[3].body, 'invalid').ok, false)
    assert.deepEqual(result.changes, [])
    assert.match(result.notice, /校验/)
  })

  test('只读用户没有预览权限，模型伪造调用也会被拒绝', async () => {
    const { send, requests } = mock([[preview('edit', add)]])
    await assert.rejects(send({ ...chat, trip: { ...trip, role: 'viewer' } }), { status: 502 })
    const body = requests[0].body
    assert.equal(JSON.parse(body.input[0].content).readOnly, true)
    assert.ok(!body.tools.some((t) => t.name === 'preview_changes'))
  })

  test('拒绝未授权工具、伪造命名空间、重复调用编号与超长参数，整轮不执行', async () => {
    const lookup = call('search_places', 'lookup', { query: '济州岛', lat: null, lng: null })
    for (const invalid of [
      call('exec_command', 'other', {}),
      { ...lookup, call_id: 'other', namespace: 'external' },
      lookup,
      call('search_places', 'other', { query: 'a'.repeat(64001) }),
    ]) {
      const { send, lookups } = mock([[lookup, invalid]])
      await assert.rejects(send(), { status: 502, message: /不可用的操作/ })
      assert.deepEqual(lookups, [])
    }
  })

  test('并行会话可以使用相同调用编号，个人 API、对话、工具和预览彼此隔离', async () => {
    const { send, requests, lookups } = mock(({ input, model }) =>
      input.length === 1
        ? [
            call('search_places', 'place', { query: model, lat: null, lng: null }),
            preview('draft', { op: 'pack', name: model }),
          ]
        : [answer(model)],
    )
    const ids = ['alice', 'bob']
    const results = await Promise.all(
      ids.map((id) =>
        send(
          { ...chat, message: '准备旅行', history: [{ role: 'user', content: 'history-' + id }] },
          { personal: true, baseUrl: 'https://' + id + '.example.org/v1', apiKey: 'demo-' + id, model: id },
          id,
        ),
      ),
    )
    assert.equal(requests.length, 4)
    assert.equal(lookups.length, 2)
    for (const [index, id] of ids.entries()) {
      assert.deepEqual(results[index].changes, [{ op: 'pack', name: id }])
      assert.equal(lookups.find((l) => l.userId === id).args.query, id)
      for (const { url, auth, body } of requests.filter((r) => r.body.model === id)) {
        assert.equal(url, 'https://' + id + '.example.org/v1/responses')
        assert.equal(auth, 'Bearer demo-' + id)
        assert.equal(JSON.parse(body.input[0].content).history[0].content, 'history-' + id)
        assert.ok(!JSON.stringify(body).includes(ids[1 - index]))
      }
    }
  })
})
