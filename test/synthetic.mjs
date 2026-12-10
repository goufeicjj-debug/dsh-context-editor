/**
 * Isolated verification for the context editor's surface rewrites.
 *
 * Imports the REAL `@deepseek-ai/dsh-session` from the running installation,
 * builds a standalone (never stored, never announced) Session, and exercises
 * exactly the payload shapes the plugin appends. Nothing here can touch a live
 * conversation: the Session object exists only in this process.
 */
// DSH_INSTALL_DIR points at the CLI package (.../node_modules/@deepseek-ai/dsh);
// the packages this test imports live beside it in the same node_modules.
const installDir = process.env.DSH_INSTALL_DIR?.replace(/\\/g, '/')
const modulesRoot = installDir === undefined
  ? 'D:/DeepSeekHARNESS/resources/app.asar/dsh/node_modules'
  : installDir.replace(/\/@deepseek-ai\/dsh$/, '')
const ASAR = `file:///${modulesRoot}`
const PLUGIN = new URL('../index.js', import.meta.url).href

const results = []
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail })
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`)
}

const sessionModule = await import(`${ASAR}/@deepseek-ai/dsh-session/lib/index.js`)
const { Session } = sessionModule
const plugin = await import(PLUGIN)
const { __test } = plugin

if (typeof __test !== 'object') {
  console.error('plugin did not expose __test; aborting')
  process.exit(2)
}

const id = (suffix) => `t-${suffix}`
const session = Session.create('session-synthetic-test')

// --- build a synthetic conversation -------------------------------------
session.append('turn/start', { turn: 1 })
session.append('step/start', { turn: 1, step: 1 })
session.append('system/message', {
  turn: 1, step: 1,
  message: { id: id('sys'), role: 'system', content: [{ type: 'text', text: 'SYSTEM PROMPT' }], source: { kind: 'system-prompt' } },
}, { surfaceOp: 'append' })
session.append('user/message', {
  id: id('u1'), role: 'user', content: [{ type: 'text', text: '第一个问题' }], source: { kind: 'user' },
}, { surfaceOp: 'append' })
session.append('assistant/message', {
  turn: 1, step: 1,
  message: {
    id: id('a1'), role: 'assistant',
    content: [
      { type: 'text', text: '我先查一下' },
      { type: 'tool-call', id: 'call-1', name: 'grep', arguments: '{"q":"x"}' },
    ],
    source: { kind: 'model', provider: 'test', model: 'test' },
  },
  stream: [],
}, { surfaceOp: 'append' })
session.append('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'grep', arguments: '{"q":"x"}' })
session.append('tool/result', {
  turn: 1, step: 1,
  message: {
    id: id('r1'), role: 'tool',
    content: [{ type: 'text', text: 'TOOL OUTPUT' }],
    source: { kind: 'tool', callId: 'call-1' },
    toolCallId: 'call-1',
  },
}, { surfaceOp: 'append', sourceEventSeqs: [4] })
session.append('step/end', { turn: 1, step: 1 })
session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

const before = session.surface.nodes.map(Number)
const beforeMessages = session.deriveMessages()
const seqOf = (index) => Number(session.surface.nodes[index])

console.log(`surface: [${before.join(', ')}]  messages=${beforeMessages.length}\n`)

// The plugin never opens a turn — that is the agent's job. The tests join one,
// exactly where the agent would be mid-turn.
const bracketTurn = 90
session.append('turn/start', { turn: bracketTurn })
session.append('step/start', { turn: bracketTurn, step: 1 })

// --- A. rewrite a user message ------------------------------------------
{
  const seq = seqOf(1)
  const plan = __test.planFor(session, seq)
  check('A1 user node is editable', plan.editable)
  __test.commit(session, plan, '改写后的问题')
  const after = session.deriveMessages()
  const userText = after.find(m => m.role === 'user')?.content.map(b => b.text).join('')
  check('A2 surface length unchanged', session.surface.nodes.length === before.length, `${before.length} -> ${session.surface.nodes.length}`)
  check('A3 user text rewritten', userText === '改写后的问题', JSON.stringify(userText))
  check('A4 user role preserved', after.find(m => m.role === 'user') !== undefined)
  check('A5 message count unchanged', after.length === beforeMessages.length, `${beforeMessages.length} -> ${after.length}`)
}

// --- B. drop a user message (placeholder mode, then tombstone mode) ------
{
  const index = session.surface.nodes.findIndex(seq => Number(seq) === seqOf(1) || session.eventAt(seq)?.surfaceOp !== 'append')
  const target = Number(session.surface.nodes[index])
  const plan = __test.planFor(session, target)
  const beforeDrop = session.deriveMessages().length
  __test.commitRemoval(session, plan)
  const after = session.deriveMessages()
  const standIn = session.eventAt(session.surface.nodes[index])
  check('B1 placeholder mode keeps the slot', standIn?.type === 'developer/message', standIn?.type)
  check('B2 placeholder carries sources', Array.isArray(standIn?.sourceEventSeqs) && standIn.sourceEventSeqs.length === 1, JSON.stringify(standIn?.sourceEventSeqs))
  check('B3 placeholder derives a message', session.deriveEventMessage(standIn) !== null)
  check('B4 surface length unchanged', session.surface.nodes.length === before.length, `${before.length} -> ${session.surface.nodes.length}`)
  check('B5 message count unchanged in placeholder mode', after.length === beforeDrop, `${beforeDrop} -> ${after.length}`)
  const wireText = JSON.stringify(after)
  check('B6 the deleted text is gone from the wire', !wireText.includes('第一个问题') && !wireText.includes('改写后的问题'))

  // Tombstone mode: no placeholder, no attachments kept, message really gone.
  const settings = __test.settings
  const saved = { placeholder: settings.placeholder, keepAttachments: settings.keepAttachments }
  settings.placeholder = false
  settings.keepAttachments = false
  const target2 = Number(session.surface.nodes[index])
  const beforeTombstone = session.deriveMessages().length
  __test.commitRemoval(session, __test.planFor(session, target2))
  const tomb = session.eventAt(session.surface.nodes[index])
  check('B7 tombstone mode emits system/message', tomb?.type === 'system/message', tomb?.type)
  check('B8 tombstone derives no message', session.deriveEventMessage(tomb) === null)
  check('B9 tombstone drops one wire message', session.deriveMessages().length === beforeTombstone - 1,
    `${beforeTombstone} -> ${session.deriveMessages().length}`)
  settings.placeholder = saved.placeholder
  settings.keepAttachments = saved.keepAttachments
}

// --- C. a closed tool result refuses a content rewrite -------------------
{
  const index = session.surface.nodes.findIndex(seq => session.deriveEventMessage(session.eventAt(seq))?.role === 'tool')
  const target = Number(session.surface.nodes[index])
  const plan = __test.planFor(session, target)
  check('C1 closed-step tool result is not editable', plan.editable === false, plan.reason)
  check('C2 closed-step tool result is not removable', plan.removable === false, plan.reason)
  let refused
  try { __test.commit(session, plan, '工具输出已清空') } catch (error) { refused = error }
  check('C3 the write is refused, not silently mangled', refused?.code === 'tool-closed', refused?.code ?? 'no error')
  const message = session.deriveEventMessage(session.eventAt(session.surface.nodes[index]))
  check('C4 tool output is untouched', message?.content.map(b => b.text).join('') === 'TOOL OUTPUT')
  const call = session.deriveMessages().find(m => m.role === 'assistant')?.content.find(b => b.type === 'tool-call')
  check('C5 tool call still paired', call?.id === 'call-1')
}

// --- D. drop an assistant reply together with its tool results ----------
{
  const index = session.surface.nodes.findIndex(seq => session.deriveEventMessage(session.eventAt(seq))?.role === 'assistant')
  const target = Number(session.surface.nodes[index])
  const plan = __test.planFor(session, target)
  check('D1 tool-call assistant is not editable', plan.editable === false, plan.reason)
  check('D2 tool-call assistant is removable', plan.removable)
  const shadowed = __test.removalRange(session, plan).shadowed
  check('D3 range covers the paired tool result', shadowed.length === 2, JSON.stringify(shadowed))
  __test.commitRemoval(session, plan)
  const messages = session.deriveMessages()
  check('D4 assistant gone from the wire', messages.every(m => m.role !== 'assistant'))
  check('D5 tool result gone too', messages.every(m => m.role !== 'tool'))
  check('D6 system head still first', messages[0]?.role === 'system', messages[0]?.role)
}

// --- F. rewrite an assistant reply that carries no tool call ------------
{
  session.append('assistant/message', {
    turn: 1, step: 2,
    message: {
      id: id('a2'), role: 'assistant', content: [{ type: 'text', text: '原始回复' }],
      source: { kind: 'model', provider: 'test', model: 'test' },
    },
    stream: [],
  }, { surfaceOp: 'append' })
  const index = session.surface.nodes.length - 1
  const target = Number(session.surface.nodes[index])
  const plan = __test.planFor(session, target)
  check('F1 plain assistant is editable', plan.editable)
  const countBefore = session.deriveMessages().length
  __test.commit(session, plan, '改写后的回复')
  const message = session.deriveEventMessage(session.eventAt(session.surface.nodes[index]))
  check('F2 rewrite lands as developer context', message?.role === 'developer', message?.role)
  check('F3 rewritten text is what the model reads', message?.content.map(b => b.text).join('') === '改写后的回复')
  check('F4 wire message count unchanged', session.deriveMessages().length === countBefore, `${countBefore} -> ${session.deriveMessages().length}`)
  const rewriteSeq = Number(session.surface.nodes[index])
  const rewritePlan = __test.planFor(session, rewriteSeq)
  check('F5 rewritten node is restorable', rewritePlan.restorable && rewritePlan.role === 'developer', rewritePlan.role)
  __test.commit(session, rewritePlan, '原始回复')
  const restored = session.deriveEventMessage(session.eventAt(session.surface.nodes[index]))
  check('F6 restore keeps the context role', restored?.role === 'developer', restored?.role)
  check('F7 restore brings the original text back', restored?.content.map(b => b.text).join('') === '原始回复')
}

// --- G. the session keeps talking after all of that --------------------
{
  const countBefore = session.deriveMessages().length
  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append('user/message', {
    id: id('u2'), role: 'user', content: [{ type: 'text', text: '新的问题' }], source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 2, step: 1,
    message: {
      id: id('a3'), role: 'assistant', content: [{ type: 'text', text: '新的回答' }],
      source: { kind: 'model', provider: 'test', model: 'test' },
    },
    stream: [],
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 2, step: 1 })
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const messages = session.deriveMessages()
  const tail = messages.slice(-2)
  check('G1 new turn appended', messages.length === countBefore + 2, `${countBefore} -> ${messages.length}`)
  check('G2 new user prompt last-but-one', tail[0]?.role === 'user' && tail[0]?.content.map(b => b.text).join('') === '新的问题')
  check('G3 new assistant reply last', tail[1]?.role === 'assistant' && tail[1]?.content.map(b => b.text).join('') === '新的回答')
  check('G4 system prompt still at the head', messages[0]?.role === 'system')
}

// --- I. durable message ids survive repeated rewrites -------------------
// Case G closed its own turn, so join a fresh bracket for the writes below.
session.append('turn/start', { turn: bracketTurn + 1 })
session.append('step/start', { turn: bracketTurn + 1, step: 1 })
{
  const userId = id('u9')
  session.append('user/message', {
    id: userId, role: 'user', content: [{ type: 'text', text: '原始' }], source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  const userSeq = Number(session.surface.nodes.at(-1))
  check('I1 id resolves to its own node', __test.resolveTarget(session, { messageId: userId }) === userSeq, userSeq)
  __test.commit(session, __test.planFor(session, userSeq), '第一轮改写')
  const firstSeq = __test.resolveTarget(session, { messageId: userId })
  check('I2 id resolves to the replacement node', firstSeq !== userSeq, `${userSeq} -> ${firstSeq}`)
  __test.commit(session, __test.planFor(session, firstSeq), '第二轮改写')
  const secondSeq = __test.resolveTarget(session, { messageId: userId })
  check('I3 id still resolves after a second rewrite', secondSeq !== firstSeq, `${firstSeq} -> ${secondSeq}`)
  const text = session.deriveMessages().filter(m => m.role === 'user').at(-1)?.content.map(b => b.text).join('')
  check('I4 second rewrite is what the model reads', text === '第二轮改写', JSON.stringify(text))
  let unknownThrew
  try { __test.resolveTarget(session, { messageId: 'no-such-message' }) } catch (error) { unknownThrew = error }
  check('I5 unknown id is refused', unknownThrew !== undefined, unknownThrew?.message)
}

// --- J. inject a new context note at the tail ---------------------------
{
  const stub = { sessions: { flush: async () => true } }
  const before = session.deriveMessages().length
  await __test.injectNote(stub, session, { text: '补写进来的一段上下文' })
  const messages = session.deriveMessages()
  check('J1 one more message appended', messages.length === before + 1, `${before} -> ${messages.length}`)
  check('J2 note is last and marked as context', messages.at(-1)?.role === 'user'
    && messages.at(-1)?.content.map(b => b.text).join('') === '补写进来的一段上下文'
    && messages.at(-1)?.source?.kind === 'context-edit', messages.at(-1)?.source?.kind)
  let emptyThrew
  try { await __test.injectNote(stub, session, { text: '   ' }) } catch (error) { emptyThrew = error }
  check('J3 blank note is refused', emptyThrew !== undefined, emptyThrew?.message)
}

// --- H. guards and the framework rule that caused the original bug ------
{
  const headPlan = __test.planFor(session, seqOf(0))
  check('E1 system head is not removable', headPlan.removable === false, headPlan.reason)
  check('E2 system head is editable', headPlan.editable)

  let threw
  try {
    // The original (buggy) tombstone shape: an assistant/message that cites
    // the nodes it shadows. The framework refuses it.
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: id('bad'), role: 'assistant', content: [],
        source: { kind: 'model', provider: 'x', model: 'x' },
      },
      stream: [],
    }, { surfaceOp: { op: 'replace', startSeq: seqOf(0), endSeq: seqOf(0) }, sourceEventSeqs: [seqOf(0)] })
  } catch (error) {
    threw = error
  }
  check('E3 assistant/message cannot cite shadowed events', threw !== undefined, threw?.message)
}

// --- K. a compaction checkpoint refuses per-message writes --------------
{
  // Exactly what dsh-compaction appends: one user/message whose source is a
  // checkpoint and which shadows a whole region.
  const nodes = Array.from(session.surface.nodes)
  const start = Number(nodes[1])
  const end = Number(nodes.at(-1))
  const shadowed = nodes.slice(1).map(Number)
  session.append('user/message', {
    id: id('checkpoint'),
    role: 'user',
    content: [{ type: 'text', text: 'SUMMARY OF EVERYTHING' }],
    source: { kind: 'compact-checkpoint' },
  }, { surfaceOp: { op: 'replace', startSeq: start, endSeq: end }, sourceEventSeqs: shadowed })

  const seq = Number(session.surface.nodes[1])
  const plan = __test.planFor(session, seq)
  check('K1 checkpoint is recognized', plan.checkpoint === true, plan.reason)
  check('K2 checkpoint is not editable', plan.editable === false)
  check('K3 checkpoint is not removable', plan.removable === false)
  check('K4 checkpoint is not restorable', plan.restorable === false)
  check('K5 the summary is what the model reads',
    session.deriveMessages().some(message => message.content.some(block => block.text === 'SUMMARY OF EVERYTHING')))
  let writeRefused
  try { __test.commit(session, plan, 'overwrite the summary') } catch (error) { writeRefused = error }
  check('K6 per-message write is refused', writeRefused?.code === 'compacted', writeRefused?.code ?? 'no error')
  let removeRefused
  try { __test.commitRemoval(session, plan) } catch (error) { removeRefused = error }
  check('K7 per-message delete is refused', removeRefused?.code === 'compacted', removeRefused?.code ?? 'no error')
}

// --- L. attachments and links survive a delete -------------------------
{
  const imageRef = { attachmentId: 'att-image-1', mediaType: 'image/png', bytes: 128, width: 8, height: 8 }
  const fileRef = { attachmentId: 'att-file-1', name: 'report.md', bytes: 42 }
  session.append('user/message', {
    id: id('rich'),
    role: 'user',
    content: [
      { type: 'text', text: '看下这张图 https://example.com/a.png 和这份文件 D:\\AIdown\\note.md' },
      { type: 'image', attachment: imageRef },
      { type: 'file', attachment: fileRef },
    ],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })

  const richSeq = Number(session.surface.nodes.at(-1))
  const plan = __test.planFor(session, richSeq)
  __test.commitRemoval(session, plan)

  const afterSeq = __test.resolveTarget(session, { messageId: id('rich') })
  const message = session.deriveEventMessage(session.eventAt(afterSeq))
  const text = message?.content.filter(block => block.type === 'text').map(block => block.text).join(' ') ?? ''
  const images = message?.content.filter(block => block.type === 'image') ?? []
  const files = message?.content.filter(block => block.type === 'file') ?? []

  check('L1 the deleted body text is gone', !text.includes('看下这张图 https://example.com/a.png 和这份文件'), text)
  check('L2 the placeholder names the removal', text.includes('该上下文已被删除'), text.slice(0, 40))
  check('L3 the URL survives in the note', text.includes('https://example.com/a.png'), text)
  check('L4 the file path survives in the note', text.includes('AIdown/note.md') || text.includes('D:\\AIdown\\note.md'), text)
  check('L5 the image attachment survives', images.length === 1 && images[0].attachment.attachmentId === 'att-image-1', images.length)
  check('L6 the file attachment survives', files.length === 1 && files[0].attachment.name === 'report.md', files.length)
  check('L7 the stand-in is a user message so images are legal', message?.role === 'user', message?.role)
  check('L8 the note reports the attachment count', text.includes('附件 2'), text)

  await __test.restoreNode({ sessions: { flush: async () => true } }, session, { seq: afterSeq })
  const restoredSeq = __test.resolveTarget(session, { messageId: id('rich') })
  const restored = session.deriveEventMessage(session.eventAt(restoredSeq))
  check('L9 restore brings back the original body', restored?.content.some(block => block.type === 'text' && block.text.includes('看下这张图')) === true)
  check('L10 restore brings back both attachments', restored?.content.filter(block => block.type === 'image' || block.type === 'file').length === 2,
    restored?.content.map(block => block.type).join(','))
  const extracted = __test.extractLinks('https://example.com/a.png 和 D:\\AIdown\\note.md')
  check('L11 URL extraction does not duplicate a suffix as a path', extracted.length === 2 && !extracted.includes('/example.com/a.png'), extracted.join(' | '))
}

// --- M. batch removal keeps tool calls paired ---------------------------
{
  const batch = Session.create('session-batch-tool-test')
  batch.append('turn/start', { turn: 1 })
  batch.append('step/start', { turn: 1, step: 1 })
  batch.append('user/message', {
    id: id('batch-user'), role: 'user', content: [{ type: 'text', text: 'BATCH USER BODY' }], source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  batch.append('assistant/message', {
    turn: 1, step: 1,
    message: {
      id: id('batch-assistant'), role: 'assistant',
      content: [{ type: 'tool-call', id: 'batch-call', name: 'grep', arguments: '{"q":"x"}' }],
      source: { kind: 'model', provider: 'test', model: 'test' },
    },
    stream: [],
  }, { surfaceOp: 'append' })
  batch.append('tool/call', { turn: 1, step: 1, callId: 'batch-call', name: 'grep', arguments: '{"q":"x"}' })
  batch.append('tool/result', {
    turn: 1, step: 1,
    message: {
      id: id('batch-tool'), role: 'tool', content: [{ type: 'text', text: 'BATCH TOOL BODY' }],
      source: { kind: 'tool', callId: 'batch-call' }, toolCallId: 'batch-call',
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [3] })

  const userPlan = __test.planFor(batch, __test.resolveTarget(batch, { messageId: id('batch-user') }))
  const toolPlan = __test.planFor(batch, __test.resolveTarget(batch, { messageId: id('batch-tool') }))
  let writeError
  try { __test.commitRemovals(batch, [userPlan, toolPlan]) } catch (error) { writeError = error }
  check('M1 mixed batch removal is accepted', writeError === undefined, writeError?.message)
  const messages = batch.deriveMessages()
  const toolMessage = messages.find(message => message.role === 'tool')
  check('M2 batch removal keeps the tool result paired', toolMessage?.toolCallId === 'batch-call', toolMessage?.role)
  check('M3 batch removal clears the tool body', !JSON.stringify(messages).includes('BATCH TOOL BODY'))
  check('M4 batch removal drops the user body', !JSON.stringify(messages).includes('BATCH USER BODY'))
}

const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
