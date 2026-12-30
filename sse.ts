/**
 * 把一次流式回答聚合成一个 JSON 响应。
 *
 * 连接引擎只会以流式（SSE）回答，而 Alma 在生成标题、写摘要这类内部步骤里会发
 * 非流式请求，等的是一个普通 JSON。所以发请求时一律要求流式，收到后再在这里把
 * 所有分片合成一个 `chat.completion` 对象。
 */

interface ToolCallSlot {
  id: string
  type: string
  function: { name: string, arguments: string }
}

/** Read one SSE stream to its end and return the equivalent non-streaming response. */
export async function aggregateChatSse(response: Response): Promise<Response> {
  if (!response.body) throw new Error('连接引擎返回了空的响应体')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let pendingData: string[] = []

  let id = ''
  let created = 0
  let model = ''
  let content = ''
  let reasoning = ''
  let finishReason = 'stop'
  let usage: Record<string, unknown> | undefined
  const toolCalls: ToolCallSlot[] = []

  const handleEvent = (data: string): void => {
    if (data === '[DONE]') return
    let chunk: any
    try {
      chunk = JSON.parse(data)
    } catch {
      return
    }
    if (id === '' && typeof chunk?.id === 'string') id = chunk.id
    if (created === 0 && typeof chunk?.created === 'number') created = chunk.created
    if (model === '' && typeof chunk?.model === 'string') model = chunk.model
    if (chunk?.usage && typeof chunk.usage === 'object') usage = chunk.usage

    const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : undefined
    if (!choice) return
    const delta = choice.delta
    if (delta && typeof delta === 'object') {
      if (typeof delta.content === 'string') content += delta.content
      for (const key of ['reasoning_content', 'reasoning']) {
        if (typeof delta[key] === 'string') reasoning += delta[key]
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const index = Number.isInteger(call?.index) ? call.index : toolCalls.length
          const slot = toolCalls[index] ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
          if (typeof call?.id === 'string' && call.id !== '') slot.id = call.id
          if (typeof call?.type === 'string' && call.type !== '') slot.type = call.type
          if (typeof call?.function?.name === 'string') slot.function.name += call.function.name
          if (typeof call?.function?.arguments === 'string') slot.function.arguments += call.function.arguments
          toolCalls[index] = slot
        }
      }
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') finishReason = choice.finish_reason
  }

  const handleLine = (line: string): void => {
    if (line === '') {
      if (pendingData.length > 0) {
        handleEvent(pendingData.join('\n'))
        pendingData = []
      }
      return
    }
    if (line.startsWith('data:')) pendingData.push(line.slice(5).replace(/^ /, ''))
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        handleLine(line)
        newline = buffer.indexOf('\n')
      }
    }
    if (buffer !== '') handleLine(buffer.replace(/\r$/, ''))
    if (pendingData.length > 0) handleEvent(pendingData.join('\n'))
  } finally {
    reader.releaseLock()
  }

  const message: Record<string, unknown> = { role: 'assistant', content }
  if (reasoning !== '') message.reasoning_content = reasoning
  const complete = toolCalls.filter((call) => call.function.name !== '' || call.function.arguments !== '')
  if (complete.length > 0) message.tool_calls = complete

  const body = {
    id: id === '' ? 'chatcmpl-workbuddy' : id,
    object: 'chat.completion',
    created: created === 0 ? Math.trunc(Date.now() / 1000) : created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    ...(usage === undefined ? {} : { usage }),
  }
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}
