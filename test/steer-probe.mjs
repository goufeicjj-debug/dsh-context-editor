/**
 * Live smoke test for mid-turn steering (the WorkBuddy-shaped behaviour).
 *
 * 1. start a long answer on a fresh conversation,
 * 2. confirm the turn is running,
 * 3. steer with `interrupt: true`,
 * 4. confirm the turn was cut and the note took over the next turn.
 *
 * Usage: node steer-probe.mjs http://127.0.0.1:<port>
 */
const origin = process.argv[2] ?? 'http://127.0.0.1:57421'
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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const seeded = await call({ op: 'scratch', turns: 1 })
const { sessionId } = seeded
try {
  const idle = await call({ op: 'state', sessionId })
  check('idle session is not running', idle.running === false, JSON.stringify({ running: idle.running }))

  // Start a deliberately long turn.
  await call({
    op: 'steer',
    sessionId,
    text: '请写一篇 900 字左右的散文，分十段，每段不少于 80 字，不要省略。',
    interrupt: false,
  })
  await sleep(1500)
  const running = await call({ op: 'state', sessionId })
  check('the long turn is running', running.running === true, JSON.stringify({ running: running.running }))

  // Steer with interruption, exactly like WorkBuddy's "interrupt and send".
  const steer = await call({ op: 'steer', sessionId, text: '停，只回一个字：好', interrupt: true })
  check('steer reported the interrupt', steer.interrupted === true, JSON.stringify(steer))

  await sleep(800)
  const after = await call({ op: 'state', sessionId })
  check('the interrupted turn is no longer running', after.running === false, JSON.stringify({ running: after.running }))

  const finish = await call({ op: 'continue', sessionId, text: '只回一个字：好' })
  check('the conversation still answers', typeof finish.reply === 'string' && finish.reply.length > 0, finish.reply.slice(0, 30))

  const audit = await call({ op: 'audit', sessionId })
  const transcript = audit.messages.map(message => message.text).join(' | ')
  check('the steer note reached the model context', transcript.includes('停，只回一个字：好'), transcript.slice(-120))
  check('log stayed format-valid', audit.violations.length === 0, audit.violations.length)
} finally {
  await call({ op: 'drop', sessionId }).catch(() => {})
}

console.log(`\n${passed}/${passed + failed} checks passed`)
process.exit(failed === 0 ? 0 : 1)
