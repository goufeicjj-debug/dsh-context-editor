/**
 * Measure what a delete costs in model-visible content.
 *
 * Builds a scratch conversation, reads the derived messages the provider would
 * receive, deletes at the head / middle / tail, and prints the delta in
 * characters and message count, plus how many log events each delete added.
 *
 * Usage: node token-cost.mjs http://127.0.0.1:<port>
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

/** Model-visible size of one audit: characters and message count. */
function size(audit) {
  return {
    chars: audit.messages.reduce((sum, message) => sum + message.text.length, 0),
    messages: audit.messages.length,
    events: audit.events,
  }
}

const seeded = await call({ op: 'scratch', turns: 8 })
const { sessionId, exchanges } = seeded
const rows = []
try {
  rows.push({ step: 'base: 8 turns', ...size(await call({ op: 'audit', sessionId })) })

  await call({ op: 'remove', sessionId, messageId: exchanges[0].userMessageId })
  rows.push({ step: 'delete head user msg', ...size(await call({ op: 'audit', sessionId })) })

  await call({ op: 'remove', sessionId, messageId: exchanges[4].userMessageId })
  rows.push({ step: 'delete middle user msg', ...size(await call({ op: 'audit', sessionId })) })

  await call({ op: 'remove', sessionId, messageId: exchanges[7].assistantMessageId })
  rows.push({ step: 'delete tail assistant msg', ...size(await call({ op: 'audit', sessionId })) })

  await call({ op: 'inject', sessionId, text: 'extra constraint note for measuring the append cost.' })
  rows.push({ step: 'inject a context note', ...size(await call({ op: 'audit', sessionId })) })

  const meterDiag = (await call({ op: 'audit', sessionId })).meterDiagnostic
  console.log('step                        chars      Δ      messages   log events')
  let previous = null
  for (const row of rows) {
    const delta = previous === null ? '' : `${row.chars - previous.chars >= 0 ? '+' : ''}${row.chars - previous.chars}`
    console.log(`${row.step.padEnd(26)} ${String(row.chars).padStart(7)} ${delta.padStart(7)} ${String(row.messages).padStart(9)} ${String(row.events).padStart(12)}`)
    previous = row
  }
  console.log(`\nmeter: ${meterDiag ?? 'n/a'}`)
} finally {
  await call({ op: 'drop', sessionId }).catch(() => {})
}
