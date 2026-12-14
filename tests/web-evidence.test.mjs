import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  cleanCitations,
  collectEvidence,
  extractLinks,
  safeUrl,
  retainedUrl,
  prepareChatMessage,
} from '../web-evidence.mjs'

const a = 'https://visit.example.org/kyoto'
const b = 'https://park.example.org/?id=20'
const message = (text, annotations) => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text, annotations }],
})
const search = (type, url, status = 'completed') => ({
  type: 'web_search_call',
  status,
  action: { type, url, sources: [{ url: b }] },
})
const cite = (url, start_index, end_index) => ({ type: 'url_citation', url, start_index, end_index })

test('可引用的链接仅允许公开网页，剔除推广参数，保留业务 ID', () => {
  assert.equal(safeUrl(b + '&utm_source=ad&spm=x'), b)
  assert.equal(safeUrl(a + '?lang=zh#map'), a + '?lang=zh#map')
  for (const value of [
    null,
    'data:text/html,hi',
    'javascript:alert(1)',
    'https://internal',
    'https://localhost.',
    'http://db.local',
    'http://db.localhost',
    'http://metadata.google.internal/',
    'http://127.0.0.1',
    'http://0x7f000001',
    'http://[::1]/',
    'http://169.254.169.254/',
    'https://user:pass@visit.example.org',
    a + '?q=' + 'a'.repeat(2048),
  ])
    assert.equal(safeUrl(value), undefined)
})

test('网页读取不按参数名拒绝网址，长期保存单独处理', () => {
  for (const value of [
    a + '?access_token=abc',
    a + '?API_KEY=abc',
    a + '?%74oken=abc',
    a + '#auth=abc',
    a + '?url=https%3A%2F%2Fexample.org%2F%3Fsignature%3Dabc',
    a + '?X-Amz-Signature=abc',
    a + '?code=demo&__password=test&key=demo&session=1',
  ]) {
    assert.equal(safeUrl(value), value)
    assert.equal(retainedUrl(value), undefined)
  }
})

test('飞猪行程分享只保留商品与套餐编号，兼容转义、重复链接和紧跟中文的说明', () => {
  const host = 'https://h5.m.fliggy.hk'
  const path = '/app/trip/rx-travel-detail/pages/index'
  const base = host + path + '?id=1234567890123'
  const share =
    base +
    '&_fli_online=true&shareId=mock&__password=' +
    encodeURIComponent('示例！ 口令') +
    '&_projVer=2.24.35'
  const note = '第3天安排套餐B，其他天不动'
  assert.equal(safeUrl(share), base)
  assert.equal(retainedUrl(share), base)
  assert.equal(prepareChatMessage(share + note), base + note)
  assert.equal(prepareChatMessage(share.replaceAll('&', '\\&') + note), base + note)
  assert.equal(prepareChatMessage(share.replaceAll('_', '\\_') + note), base + note)
  assert.equal(
    prepareChatMessage('[' + share + '](' + share + ') ' + note),
    '[' + base + '](' + base + ') ' + note,
  )
  assert.equal(prepareChatMessage(base + ' ' + share + note), base + ' ' + base + note)
  assert.equal(safeUrl(share + '&skuId=123&packageId=45'), base + '&skuId=123&packageId=45')
  assert.equal(safeUrl(share.replace(host, host + '.example.org')), share.replace(host, host + '.example.org'))
  assert.equal(safeUrl(share.replace(path, '/other')), share.replace(path, '/other'))
  assert.equal(safeUrl(share.replace(host, 'http://localhost')), undefined)
  assert.equal(safeUrl(share.replace(host, 'https://user:pass@h5.m.fliggy.hk')), undefined)
  assert.equal(prepareChatMessage(a + '?id=1&q=$&foo=bar'), a + '?id=1&q=$&foo=bar')
})

test('识别紧贴中文语句、全角标点和 Markdown 的原始网址', () => {
  assert.deepEqual(extractLinks('读一下' + a + '帮我规划，参考（' + b + '）。[' + '官网](' + a + ')'), [
    a,
    b,
    a,
  ])
  assert.deepEqual(extractLinks('参考 ' + a + '/京都?name=寺庙；' + b + '?token=abc'), [
    a + '/京都?name=寺庙',
    b + '?token=abc',
  ])
  assert.deepEqual(extractLinks(null), [])
})

test('网页候选、未完成的打开操作都不能算作已读', () => {
  const hits = collectEvidence({
    output: [
      search('search'),
      search('open_page', b, 'failed'),
      search('open_page', a, 'in_progress'),
      search('find_in_page', b),
    ],
  })
  assert.deepEqual(hits, { sources: [], opened: [], cited: [], searched: true })
  const response = {
    output: [
      search('open_page', b),
      search('open_page', b),
      search('search', null, 'failed'),
      message('交通', [{ ...cite(a + '?utm_source=ad'), title: '交通' }, cite(a), cite('javascript:void')]),
    ],
  }
  const evidence = collectEvidence(response)
  assert.deepEqual(evidence, {
    sources: [
      { url: a, title: '交通' },
      { url: b, title: 'park.example.org' },
    ],
    opened: [b],
    cited: [a],
    searched: false,
  })
  const many = collectEvidence({
    output: [
      message(
        '景点',
        Array.from({ length: 20 }, (_, i) => cite(a + '/' + i)),
      ),
    ],
  })
  assert.equal(many.sources.length, 10)
})

test('同位置原生引用、多轮来源编号、伪造的链接与越界序号', () => {
  const tag = '\ue200cite\ue202source1\ue202source2\ue201'
  const text = '京都' + tag + '。'
  const response = { output: [message(text, [cite(a, 2, 2 + tag.length), cite(b, 2, 2 + tag.length)])] }
  const { sources } = collectEvidence(response)
  assert.equal(cleanCitations(text, sources), '京都[1][2]。')
  assert.equal(cleanCitations(text, [...sources].reverse(), response), '京都[2][1]。')
  assert.equal(
    cleanCitations('京都（[官网](' + a + '?utm_campaign=demo)）和' + b + '。', sources),
    '京都（[1]）和[2]。',
  )
  assert.equal(
    cleanCitations('京都[1][1][22]。https://bad.example.org/ [1](https://not-approved.example.org/)', sources),
    '京都[1]。',
  )
  assert.equal(cleanCitations('未确认' + tag + '[1]。', []), '未确认。')
  const annotated = collectEvidence({ output: [message('访问官网。', [cite(a, 0, 4)])] })
  assert.equal(cleanCitations('访问官网。', annotated.sources), '访问官网[1]。')
})
