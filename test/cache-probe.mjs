/**
 * Measure what a deletion costs in provider prompt cache.
 *
 * Seeds a deliberately large conversation, then reads the provider's own
 * `cacheReadTokens` for four consecutive turns:
 *   1. cold start,
 *   2. identical repeat (proves the cache works at all),
 *   3. after deleting the TAIL assistant reply,
 *   4. after deleting the HEAD user message.
 *
 * That separates the two cases the operator cares about: a tail edit keeps the
 * whole surviving prefix cached, while a head edit invalidates everything after
 * the deletion point.
 *
 * Usage: node cache-probe.mjs http://127.0.0.1:<port>
 */
const origin = process.argv[2] ?? 'http://127.0.0.1:57421'
const ROUTE = `${origin}/dsh-context-editor`

/** Call one Host operation. */
async function call(payload) {
  const response = await fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-context-editor': '1' },
    body: JSON.stringify(payload),
  })
  const body = await response.json()
  if (body.ok !== true) throw new Error(`${payload.op}: ${body.error?.code} ${body.error?.message}`)
  return body.value
}

const seeded = await call({ op: 'scratch', turns: 10, pad: 600 })
const { sessionId, exchanges } = seeded
const rows = []
try {
  const before = await call({ op: 'audit', sessionId })
  console.log(`seeded: ${before.messages.length} messages, ${before.messages.reduce((sum, m) => sum + m.text.length, 0)} chars (${before.pressureTokens ?? 'n/a'} tokens)`)

  /** Run one turn and record its provider usage. */
  const turn = async (label) => {
    const result = await call({ op: 'continue', sessionId })
    rows.push({ label, usage: result.usage, reply: result.reply.slice(0, 12) })
    return result
  }

  await turn('1 cold start')
  await turn('2 identical repeat')
  await call({ op: 'remove', sessionId, messageId: exchanges.at(-1).assistantMessageId })
  await turn('3 after deleting TAIL assistant')
  await call({ op: 'remove', sessionId, messageId: exchanges[0].userMessageId })
  await turn('4 after deleting HEAD user message')

  console.log('\nstep                              fresh input   cacheRead   cached %   output')
  let previous = { input: 0, cacheRead: 0, output: 0 }
  for (const row of rows) {
    const usage = row.usage ?? {}
    // The session's usage is cumulative; the delta is this turn's own request.
    const input = (usage.input ?? 0) - previous.input
    const cached = (usage.cacheRead ?? 0) - previous.cacheRead
    const output = (usage.output ?? 0) - previous.output
    const share = input + cached === 0 ? 0 : Math.round((cached / (input + cached)) * 100)
    console.log(`${row.label.padEnd(32)} ${String(input).padStart(11)} ${String(cached).padStart(11)} ${String(share).padStart(9)}% ${String(output).padStart(8)}`)
    rows[rows.indexOf(row)].delta = { input, cached, output, share }
    previous = { input: usage.input ?? 0, cacheRead: usage.cacheRead ?? 0, output: usage.output ?? 0 }
  }
  const tail = rows[2]?.delta ?? {}
  const head = rows[3]?.delta ?? {}
  console.log(`\nverdict: tail delete re-billed ${tail.input ?? '?'} fresh tokens (${tail.share ?? '?'}% cached); head delete re-billed ${head.input ?? '?'} (${head.share ?? '?'}% cached)`)
} finally {
  await call({ op: 'drop', sessionId }).catch(() => {})
}
