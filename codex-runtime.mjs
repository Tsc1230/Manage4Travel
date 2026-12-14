// One ephemeral app-server per user turn. No CLI login, persistent rollouts,
// project directory, server secrets or client-controlled provider connection.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

let busy = 0
const maxProcesses = 2
const maxRounds = 8
const maxCalls = 16

export async function runCodex(options) {
  if (busy >= maxProcesses) throw options.error(429, '旅行助手正在处理其他任务，请稍后重试')
  busy++
  try {
    return await session(options)
  } finally {
    busy--
  }
}

async function session({ bin, model, instructions, prompt, tools, respond, execute, signal, error }) {
  signal.throwIfAborted()
  const home = await mkdtemp(join(tmpdir(), 'mantu-turn-'))
  const cwd = join(home, 'trip')
  const secret = randomUUID()
  const toolNames = new Set(tools.map((t) => t.name))
  const calls = new Map()
  let child,
    round = 0,
    closed = false,
    waiting = false,
    finish,
    fail
  const done = new Promise((resolve, reject) => {
    finish = resolve
    fail = reject
  })
  const broken = () => error(502, 'Codex 会话中断，请重试。')
  const abort = () => fail(signal.reason)
  const check = () => {
    if (closed) throw broken()
    signal.throwIfAborted()
  }

  // The local endpoint translates the provider's Responses JSON or SSE to
  // app-server events. Never forward the CLI's built-in tools or host context.
  // Whitelist returned items before app-server sees them, not just at approval.
  const gateway = createServer({ requestTimeout: 15000 }, async (req, res) => {
    if (
      req.method !== 'POST' ||
      req.url !== '/v1/responses' ||
      req.headers.authorization !== 'Bearer ' + secret ||
      waiting
    ) {
      req.resume()
      res.writeHead(404).end()
      return
    }
    waiting = true
    try {
      check()
      if (++round > maxRounds) throw error(502, '这次调整涉及较多步骤，请分天处理。')
      const chunks = []
      let bytes = 0
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 5 * 1024 * 1024) throw broken()
        chunks.push(chunk)
      }
      const { input } = JSON.parse(Buffer.concat(chunks).toString())
      const start = input.findIndex(
        (item) =>
          item.role === 'user' && item.content?.some((c) => c.type === 'input_text' && c.text === prompt),
      )
      if (start < 0) throw broken()
      const history = input
        .slice(start + 1)
        .filter(
          (item) =>
            ((item.type === 'function_call' || item.type === 'function_call_output') &&
              calls.has(item.call_id)) ||
            item.type === 'reasoning' ||
            (item.type === 'message' && item.role === 'assistant'),
        )
      check()
      const items = await respond(history, round)
      check()
      const output = []
      for (const item of items) {
        if (item.type === 'function_call') {
          if (
            !toolNames.has(item.name) ||
            item.namespace ||
            typeof item.call_id !== 'string' ||
            !item.call_id ||
            item.call_id.length > 180 ||
            calls.has(item.call_id) ||
            typeof item.arguments !== 'string' ||
            item.arguments.length > 64000
          )
            throw error(502, '助手请求了不可用的操作，请重试。')
          if (calls.size >= maxCalls) throw error(502, '查询次数较多，请缩小本次行程范围。')
          const args = JSON.parse(item.arguments)
          calls.set(item.call_id, { name: item.name, args })
          output.push({
            type: 'function_call',
            name: item.name,
            call_id: item.call_id,
            arguments: item.arguments,
            id: 'fc_' + randomUUID(),
            status: 'completed',
          })
        } else if (item.type === 'message' && item.role === 'assistant') {
          const content = (item.content || [])
            .filter((c) => c.type === 'output_text' && typeof c.text === 'string')
            .map((c) => ({ type: 'output_text', text: c.text, annotations: [] }))
          if (content.length)
            output.push({
              type: 'message',
              id: 'msg_' + randomUUID(),
              role: 'assistant',
              status: 'completed',
              content,
              ...(item.phase === 'commentary' ? { phase: 'commentary' } : {}),
            })
        } else if (item.type === 'reasoning' && typeof item.encrypted_content === 'string') {
          output.push({ type: 'reasoning', summary: [], encrypted_content: item.encrypted_content })
        } else if (item.type !== 'reasoning' && item.type !== 'web_search_call') throw broken()
      }
      if (!output.some((item) => item.type === 'function_call' || item.type === 'message')) throw broken()
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      const response = { id: 'resp_' + randomUUID(), object: 'response' }
      function emit(type, data) {
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
      }
      emit('response.created', { response: { ...response, status: 'in_progress', output: [] } })
      output.forEach((item, output_index) => emit('response.output_item.done', { output_index, item }))
      emit('response.completed', { response: { ...response, status: 'completed', output } })
      res.end()
    } catch (e) {
      fail(e)
      if (!res.headersSent) res.writeHead(502)
      res.end()
    } finally {
      waiting = false
    }
  })

  async function start() {
    const send = (message) => {
      check()
      child.stdin.write(JSON.stringify(message) + '\n')
    }
    const pending = new Map()
    let number = 0,
      threadId
    function request(method, params) {
      return new Promise((resolve) => {
        const id = ++number
        pending.set(id, resolve)
        send({ method, params, id })
      })
    }
    child = spawn(bin, ['app-server', '--listen', 'stdio://'], {
      cwd,
      env: {
        HOME: home,
        CODEX_HOME: home,
        TMPDIR: home,
        PATH: process.env.PATH,
        LANG: 'C.UTF-8',
        MANTU_TURN_TOKEN: secret,
        RAYON_NUM_THREADS: '1',
        TOKIO_WORKER_THREADS: '2',
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    child.once('error', () => fail(error(503, 'Codex 未能启动，请管理员检查安装。')))
    child.once('exit', () => fail(broken()))
    child.stdin.on('error', () => fail(broken()))
    const lines = createInterface({ input: child.stdout })
    lines.on('line', async (line) => {
      try {
        check()
        const msg = JSON.parse(line)
        if (msg.error) throw broken()
        if (!msg.method) {
          pending.get(msg.id)?.(msg.result)
          pending.delete(msg.id)
        } else if (msg.method === 'item/tool/call') {
          const { tool, callId, threadId: thread } = msg.params
          const call = calls.get(callId)
          if (!threadId || thread !== threadId || !call || call.used || call.name !== tool) throw broken()
          call.used = true
          const result = await execute(tool, call.args)
          send({
            id: msg.id,
            result: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] },
          })
        } else if (msg.id !== undefined) {
          // Includes file, shell, permission and elicitation requests.
          throw broken()
        } else if (msg.method === 'turn/completed') {
          if (msg.params.threadId !== threadId || msg.params.turn?.status !== 'completed') throw broken()
          finish()
        } else if (msg.method === 'error' && !msg.params?.willRetry) throw broken()
      } catch (e) {
        fail(e)
      }
    })
    await request('initialize', {
      clientInfo: { name: 'mantu', title: 'Manage4Travel', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    })
    send({ method: 'initialized' })
    const result = await request('thread/start', {
      cwd,
      model,
      modelProvider: 'mantu',
      sandbox: 'read-only',
      approvalPolicy: 'never',
      ephemeral: true,
      baseInstructions: instructions,
      dynamicTools: tools,
    })
    threadId = result.thread.id
    await request('turn/start', { threadId, input: [{ type: 'text', text: prompt }] })
  }
  try {
    await mkdir(cwd, { mode: 0o700 })
    gateway.listen(0, '127.0.0.1')
    await once(gateway, 'listening')
    await writeFile(
      join(home, 'config.toml'),
      [
        'model_provider = "mantu"',
        'web_search = "live"',
        'check_for_update_on_startup = false',
        'cli_auth_credentials_store = "file"',
        '[model_providers.mantu]',
        'name = "Mantu"',
        'base_url = "http://127.0.0.1:' + gateway.address().port + '/v1"',
        'env_key = "MANTU_TURN_TOKEN"',
        'wire_api = "responses"',
        'request_max_retries = 0',
        'stream_max_retries = 0',
      ].join('\n'),
      { mode: 0o600 },
    )
    check()
    signal.addEventListener('abort', abort, { once: true })
    void start().catch(fail)
    await done
  } finally {
    closed = true
    signal.removeEventListener('abort', abort)
    gateway.close()
    gateway.closeAllConnections()
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit').catch(() => {})
      child.stdin.end()
      child.kill('SIGTERM')
      const force = setTimeout(() => child.kill('SIGKILL'), 1000).unref()
      await exit
      clearTimeout(force)
    }
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
}
