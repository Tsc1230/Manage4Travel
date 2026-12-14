// The chat can supply a product number and package label only. The sidecar
// address is an operator setting. No browser session, cookies or API secrets
// accompany the lookup. The returned label and text remain untrusted data.
export async function readPublicTripPage({ id, packageName = '', signal }) {
  const origin = URL.parse(process.env.FLIGGY_READER_URL || '')
  if (
    !origin ||
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash
  )
    throw new Error('本站未启用飞猪公开行程读取。')
  if (
    typeof id !== 'string' ||
    !/^\d{1,24}$/.test(id) ||
    typeof packageName !== 'string' ||
    packageName.length > 120 ||
    /[\x00-\x1f\x7f]/u.test(packageName)
  )
    throw new Error('请提供飞猪商品编号和要查看的套餐名称。')
  const stopped = AbortSignal.timeout(33000)
  const timeout = signal ? AbortSignal.any([signal, stopped]) : stopped
  let result
  try {
    const response = await fetch(new URL('/read', origin), {
      method: 'POST',
      redirect: 'error',
      signal: timeout,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, packageName: packageName.trim() }),
    })
    if (response.status === 429) {
      await response.body?.cancel()
      throw new Error('busy')
    }
    if (!response.ok || Number(response.headers.get('content-length')) > 32768 || !response.body) {
      await response.body?.cancel()
      throw new Error('unavailable')
    }
    const chunks = []
    let length = 0
    for await (const chunk of response.body) {
      length += chunk.length
      if (length > 32768) throw new Error('oversize')
      chunks.push(chunk)
    }
    result = JSON.parse(Buffer.concat(chunks).toString())
  } catch (error) {
    signal?.throwIfAborted()
    if (error.message === 'busy') throw new Error('飞猪行程读取繁忙，请稍后再试。')
    throw new Error('未能读取飞猪公开行程。请优先使用已有资料，缺少明细时可补充套餐截图。')
  }
  if (
    result?.id !== id ||
    typeof result.verified !== 'boolean' ||
    typeof result.title !== 'string' ||
    !result.title.trim() ||
    result.title.length > 220 ||
    typeof result.text !== 'string' ||
    !result.text.trim() ||
    result.text.length > 6000 ||
    typeof result.packageName !== 'string' ||
    result.packageName.length > 150 ||
    (result.verified && !result.packageName.trim())
  )
    throw new Error('飞猪套餐资料不完整，请核对选中的套餐。')
  return {
    title: result.title,
    text: result.text,
    packageName: result.packageName,
    verified: result.verified,
    url: 'https://h5.m.fliggy.hk/app/trip/rx-travel-detail/pages/index?id=' + id,
  }
}
