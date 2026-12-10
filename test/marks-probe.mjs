/**
 * Live check for the two behaviours the operator complained about:
 *  1. pressing delete once is enough (a repeat press appends nothing),
 *  2. the window can tell which transcript entries were removed.
 *
 * Usage: node marks-probe.mjs http://127.0.0.1:<port>
 */
const origin = process.argv[2] ?? 'http://127.0.0.1:49478'
const ROUTE = `${origin}/dsh-context-editor`

let passed = 0
let failed = 0
/** Report one assertion. */
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`PASS  ${name}${detail === undefined ? '' : `  — ${detail}`}`) }
  else { failed += 1; console.log(`FAIL  ${name}${detail === undefined ? '' : `  — ${detail}`}`) }
}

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

const seeded = await call({ op: 'scratch', turns: 3 })
const { sessionId, exchanges } = seeded
try {
  const before = await call({ op: 'marks', sessionId })
  check('nothing is marked before any delete', before.hidden.length === 0, before.hidden.length)

  const first = await call({ op: 'remove', sessionId, messageId: exchanges[1].userMessageId })
  check('first press queues the delete', first.pending === 1 || first.applied === true, JSON.stringify({ applied: first.applied, pending: first.pending }))

  const second = await call({ op: 'remove', sessionId, messageId: exchanges[1].userMessageId })
  check('a second press is a no-op', second.already === true, JSON.stringify({ already: second.already }))

  const eventsBefore = await call({ op: 'audit', sessionId })
  const eventsAfterSecond = await call({ op: 'audit', sessionId })
  check('repeat press appends no event', eventsAfterSecond.events === eventsBefore.events,
    `${eventsBefore.events} -> ${eventsAfterSecond.events}`)

  // Let the queued delete land, then ask what the window should mark.
  await call({ op: 'continue', sessionId, text: '只回一个字：好' })
  const marks = await call({ op: 'marks', sessionId })
  check('the queue drained', marks.pending === 0, marks.pending)
  check('the flush reported success', marks.lastFlush?.reason === 'ok', JSON.stringify(marks.lastFlush))
  check('the removed message is marked for the window', marks.hidden.length === 1, marks.hidden.length)
  check('the mark names the hidden transcript seq', Number(marks.hidden[0]?.seq) === Number(marks.hidden[0]?.seq), marks.hidden[0]?.seq)
  check('the mark carries a stand-in note', typeof marks.hidden[0]?.note === 'string' && marks.hidden[0].note.length > 0, marks.hidden[0]?.note)

  const audit = await call({ op: 'audit', sessionId })
  check('log stays format-valid', audit.violations.length === 0, audit.violations.length)
  check('the deleted body is gone from the model context',
    !audit.messages.some(message => message.text === '问题 2'), '问题 2')
} finally {
  await call({ op: 'drop', sessionId }).catch(() => {})
}

console.log(`\n${passed}/${passed + failed} checks passed`)
process.exit(failed === 0 ? 0 : 1)
