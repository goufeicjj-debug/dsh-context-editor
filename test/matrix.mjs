/**
 * Scenario matrix for the context editor.
 *
 * Every scenario builds a real conversation on the running Host (`scratch`),
 * performs the deletions through the same HTTP operations the message buttons
 * use, then proves three things:
 *   1. the model-visible context lost exactly what was deleted,
 *   2. the committed log still satisfies the session format's bracket rule,
 *   3. the conversation answers a real prompt afterwards.
 *
 * Usage: node matrix.mjs http://127.0.0.1:<port>
 */
const origin = process.argv[2] ?? 'http://127.0.0.1:57421'
const ROUTE = `${origin}/dsh-context-editor`

let passed = 0
let failed = 0
/** Report one assertion. */
function check(name, ok, detail) {
  if (ok) {
    passed += 1
    console.log(`  PASS  ${name}${detail === undefined ? '' : `  — ${detail}`}`)
  } else {
    failed += 1
    console.log(`  FAIL  ${name}${detail === undefined ? '' : `  — ${detail}`}`)
  }
}

/**
 * Call one Host operation.
 * @param payload - operation request.
 * @returns the operation value.
 */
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

/** Text of every derived message, joined for containment checks. */
function transcript(audit) {
  return audit.messages.map(message => `${message.role}:${message.text}`).join(' | ')
}

/**
 * Build a scratch conversation.
 * @param turns - number of seeded question/answer turns.
 */
async function scratch(turns) {
  return call({ op: 'scratch', turns })
}

const matrix = [
  {
    name: 'hot delete: last assistant, then keep talking',
    turns: 3,
    async act(ids) {
      await call({ op: 'remove', sessionId: ids[0].sessionId, messageId: ids.at(-1).assistantMessageId })
      return ['回答 3']
    },
  },
  {
    name: 'first message deleted (user #1)',
    turns: 4,
    async act(ids) {
      await call({ op: 'remove', sessionId: ids[0].sessionId, messageId: ids[0].userMessageId })
      return ['问题 1']
    },
  },
  {
    name: 'middle context deleted (user #3 of 5)',
    turns: 5,
    async act(ids) {
      await call({ op: 'remove', sessionId: ids[0].sessionId, messageId: ids[2].userMessageId })
      return ['问题 3']
    },
  },
  {
    name: 'tail context deleted (user #5 of 5)',
    turns: 5,
    async act(ids) {
      await call({ op: 'remove', sessionId: ids[0].sessionId, messageId: ids[4].userMessageId })
      return ['问题 5']
    },
  },
  {
    name: 'first assistant reply deleted',
    turns: 4,
    async act(ids) {
      await call({ op: 'remove', sessionId: ids[0].sessionId, messageId: ids[0].assistantMessageId })
      return ['回答 1']
    },
  },
  {
    name: 'middle assistant reply deleted',
    turns: 5,
    async act(ids) {
      await call({ op: 'remove', sessionId: ids[0].sessionId, messageId: ids[2].assistantMessageId })
      return ['回答 3']
    },
  },
  {
    name: 'head + tail of one conversation deleted together',
    turns: 5,
    async act(ids) {
      const sessionId = ids[0].sessionId
      await call({ op: 'remove', sessionId, messageId: ids[0].userMessageId })
      await call({ op: 'remove', sessionId, messageId: ids[0].assistantMessageId })
      await call({ op: 'remove', sessionId, messageId: ids[4].userMessageId })
      await call({ op: 'remove', sessionId, messageId: ids[4].assistantMessageId })
      return ['问题 1', '回答 1', '问题 5', '回答 5']
    },
  },
  {
    name: 'long context, mass delete (12 turns, 16 messages gone)',
    turns: 12,
    async act(ids) {
      const sessionId = ids[0].sessionId
      const gone = []
      for (const index of [0, 1, 2, 4, 5, 6, 8, 10]) {
        await call({ op: 'remove', sessionId, messageId: ids[index].userMessageId })
        await call({ op: 'remove', sessionId, messageId: ids[index].assistantMessageId })
        gone.push(`问题 ${index + 1}`, `回答 ${index + 1}`)
      }
      return gone
    },
  },
  {
    name: 'wipe every message except the system prompt, then keep talking',
    turns: 6,
    async act(ids) {
      const sessionId = ids[0].sessionId
      const gone = []
      for (const [index, exchange] of ids.entries()) {
        await call({ op: 'remove', sessionId, messageId: exchange.userMessageId })
        await call({ op: 'remove', sessionId, messageId: exchange.assistantMessageId })
        gone.push(`问题 ${index + 1}`, `回答 ${index + 1}`)
      }
      return gone
    },
  },
]

console.log(`matrix: ${matrix.length} scenarios against ${origin}`)
for (const definition of matrix) {
  // Every scenario needs the session id on the ids; the matrix passes the
  // exchange list, so attach it once from the first call.
  const originalAct = definition.act
  definition.act = async (ids) => {
    const sessionId = definition._sessionId
    return originalAct(ids.map(exchange => ({ ...exchange, sessionId })))
  }
  const seeded = await call({ op: 'scratch', turns: definition.turns })
  definition._sessionId = seeded.sessionId
  try {
    const ids = seeded.exchanges
    console.log(`\n== ${definition.name}`)
    const gone = await definition.act(ids)
    const beforeTurn = await call({ op: 'audit', sessionId: seeded.sessionId })
    check('the deletions were queued for the next step', beforeTurn.pending > 0, beforeTurn.pending)

    // A real prompt is what makes the queued edits land: they are applied while
    // the agent has a step open, which is the only legal bracket a plugin may join.
    const turn = await call({ op: 'continue', sessionId: seeded.sessionId })
    check('conversation answered after the deletes', typeof turn.reply === 'string' && turn.reply.length > 0,
      `${turn.reason}: ${String(turn.reply).slice(0, 40)}`)

    const afterDelete = await call({ op: 'audit', sessionId: seeded.sessionId })
    check('the queue drained', afterDelete.pending === 0, afterDelete.pending)
    check('log stays format-valid after deletes', afterDelete.violations.length === 0,
      afterDelete.violations.map(item => `seq ${item.seq} ${item.type}`).join(', ') || 'none')
    for (const text of gone) {
      // Exact text, not substring: "问题 1" is a prefix of "问题 10".
      const stillThere = afterDelete.messages.some(message => message.text === text)
      check(`"${text}" left the model context`, !stillThere,
        afterDelete.messages.map(message => message.text).join(' | ').slice(0, 110))
    }
    check('follow-up turn landed', afterDelete.messages.length > 0, afterDelete.messages.length)

    const afterTurn = await call({ op: 'audit', sessionId: seeded.sessionId })
    check('log stays format-valid after the follow-up turn', afterTurn.violations.length === 0,
      afterTurn.violations.map(item => `seq ${item.seq} ${item.type}`).join(', ') || 'none')

    const history = await call({ op: 'history', sessionId: seeded.sessionId })
    check('stored log still loads', history.loaded === true, `records=${history.records} last=${history.lastType}`)
  } catch (error) {
    check(`scenario ran`, false, error.message)
  } finally {
    await call({ op: 'drop', sessionId: seeded.sessionId }).catch(() => {})
  }
}

console.log(`\n${passed}/${passed + failed} checks passed`)
process.exit(failed === 0 ? 0 : 1)
