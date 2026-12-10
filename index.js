/**
 * Host half of the DSH context editor.
 *
 * Every operation appends ONE canonical surface replacement to the session log:
 *
 *   session.append(type, data, {
 *     surfaceOp: { op: 'replace', startSeq, endSeq },
 *     sourceEventSeqs: [every shadowed surface node],
 *   })
 *
 * That is the same durable mechanism compaction uses, so the model-visible
 * history changes immediately while the append-only log keeps every original
 * event: the session stays resumable, forkable and able to keep talking.
 *
 * Framework invariants this file respects (see @deepseek-ai/dsh-session):
 *  - an `assistant/message` may NOT carry `sourceEventSeqs`, so an assistant
 *    reply can never replace a surface range. Assistant rewrites therefore land
 *    as a `developer/message` context note, and deletes land as an empty
 *    `system/message` — the framework's own null node, which derives no wire
 *    message.
 *  - `tool/result` may only change its `content`, and exactly one node.
 *  - surface node 0 holding the system prompt may only be rewritten by a
 *    `system/message` over exactly that node, and may never be deleted.
 *  - the human transcript reads append-origin events only, so nothing here
 *    erases what the user already saw.
 */

/** Exact path the Web UI posts to; same origin as the page. */
const ROUTE_PATH = '/dsh-context-editor'
/** Custom header a cross-site form or fetch cannot send without a preflight. */
const REQUEST_HEADER = 'x-dsh-context-editor'
/** Largest request body accepted, in bytes. */
const MAX_BODY_BYTES = 256 * 1024
/** Longest replacement text accepted, in characters. */
const MAX_TEXT_CHARS = 100_000

/**
 * Live settings, resolved once from the bundle row's `config`.
 *
 * `placeholder` is on by default: a deleted message leaves a short note in the
 * model context instead of vanishing, so the model knows something was removed
 * there rather than silently seeing a conversation that skips. The note is the
 * ONLY way a deletion adds tokens, and it stays inside `placeholderMaxChars`.
 */
const settings = {
  placeholder: true,
  placeholderText: '［该上下文已被删除］',
  placeholderMaxChars: 160,
  /** Keep image/file attachments alive in the model context after a delete. */
  keepAttachments: true,
  /** Lift URLs and file paths out of the deleted text and keep them in the note. */
  keepLinks: true,
  /** Most links one note may carry. */
  keepLinksMax: 5,
}

/** Services the plugin cannot work without. */
export const inject = ['sessions']

/**
 * Register the plugin. `sessionController` and `webServer` stay optional so a
 * headless profile still loads the Host half without a Web UI transport.
 * @param ctx - plugin context.
 * @param config - the bundle row's config (placeholder settings).
 */
export function apply(ctx, config) {
  if (config !== null && typeof config === 'object') {
    if (typeof config.placeholder === 'boolean') settings.placeholder = config.placeholder
    if (typeof config.placeholderText === 'string' && config.placeholderText.trim() !== '') {
      settings.placeholderText = config.placeholderText.trim()
    }
    if (Number.isSafeInteger(config.placeholderMaxChars) && config.placeholderMaxChars > 0) {
      settings.placeholderMaxChars = config.placeholderMaxChars
    }
    if (typeof config.keepAttachments === 'boolean') settings.keepAttachments = config.keepAttachments
    if (typeof config.keepLinks === 'boolean') settings.keepLinks = config.keepLinks
    if (Number.isSafeInteger(config.keepLinksMax) && config.keepLinksMax >= 0) settings.keepLinksMax = config.keepLinksMax
  }
  // Apply queued changes at the exact moment the agent opens a step: that step
  // is the bracket the write is allowed to join, and its request is built after
  // this waterfall settles.
  // Queued changes land as soon as the agent opens a step. `agent/pre-step` is
  // dispatched per agent, so this listener is only a best-effort extra; the
  // session event is the reliable one. Both paths are idempotent: the queue is
  // drained by whichever runs first.
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'step/start') return
    if (pendingCount(session) === 0) return
    // Appending inside publication is forbidden, so hop off the dispatch frame.
    queueMicrotask(() => {
      try {
        flushPending(ctx, session.id)
      } catch (error) {
        ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error)))
      }
    })
  })
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      const flushed = flushPending(ctx, payload.agent.id)
      if (flushed.hidden.length > 0 && decision?.kind === 'enter') {
        // The step's messages were assembled before this flush, so drop the
        // replaced text here too: the model must not read a message the
        // operator already deleted.
        const messages = decision.messages.filter(message => !flushed.hidden.includes(blocksText(message.content).trim()))
        return { ...decision, messages }
      }
    } catch (error) {
      ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error)))
    }
    return decision
  })

  ctx.inject(['webServer'], (web) => {
    const webServer = web.webServer
    web.effect(() => webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler: (req, res) => { void serve(ctx, req, res) },
    }), 'context-editor.route')
  })
}

// ---------------------------------------------------------------- transport

/**
 * Answer one HTTP exchange from the Context Editor panel.
 * @param ctx - plugin context.
 * @param req - Node request.
 * @param res - Node response.
 */
async function serve(ctx, req, res) {
  try {
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
    if (req.headers[REQUEST_HEADER] === undefined) {
      return send(res, 403, { ok: false, error: { code: 'forbidden', message: 'missing editor header' } })
    }
    if (!sameOrigin(req)) {
      return send(res, 403, { ok: false, error: { code: 'forbidden', message: 'cross-origin request refused' } })
    }
    const raw = await readBody(req)
    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      return send(res, 400, { ok: false, error: { code: 'body', message: 'body is not JSON' } })
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return send(res, 400, { ok: false, error: { code: 'body', message: 'body must be a JSON object' } })
    }
    let value
    try {
      value = await dispatch(ctx, payload)
    } catch (error) {
      const reason = asFailure(error)
      return send(res, 200, { ok: false, error: reason })
    }
    return send(res, 200, { ok: true, value })
  } catch (error) {
    ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error)))
    if (!res.headersSent) send(res, 500, { ok: false, error: { code: 'internal', message: String(error) } })
  }
}

/**
 * Refuse a request whose Origin names another authority.
 * @param req - Node request.
 * @returns whether the request may proceed.
 */
function sameOrigin(req) {
  const origin = req.headers.origin
  if (origin === undefined) return true
  const host = req.headers.host
  if (host === undefined) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * Read and bound one request body.
 * @param req - Node request.
 * @returns the decoded UTF-8 body.
 */
async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new EditorFailure('body', 'request body is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Write one JSON response.
 * @param res - Node response.
 * @param status - HTTP status.
 * @param payload - JSON body.
 */
function send(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(body)),
  })
  res.end(body)
}

// ----------------------------------------------------------------- errors

/** A reported business failure; the message reaches the panel verbatim. */
class EditorFailure extends Error {
  /**
   * @param code - stable failure code.
   * @param message - operator-facing reason.
   */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/**
 * Normalize one thrown value for the response envelope.
 * @param error - thrown value.
 * @returns a stable failure record.
 */
function asFailure(error) {
  if (error instanceof EditorFailure) return { code: error.code, message: error.message }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) }
}

// ---------------------------------------------------------------- dispatch

/**
 * Run one editor operation.
 * @param ctx - plugin context.
 * @param payload - decoded request body.
 * @returns the operation value.
 */
async function dispatch(ctx, payload) {
  const op = String(payload.op ?? '')
  if (op === 'ping') return { route: ROUTE_PATH, live: ctx.sessions.list().length, placeholder: settings.placeholder }
  // The smoke test creates its own conversation, so it needs no target session.
  if (op === 'selftest') return selftest(ctx, payload)
  // Test primitives for the scenario matrix: build, audit, continue, dispose.
  if (op === 'scratch') return scratch(ctx, payload)
  // Cold-safe history read: the format's own verdict on one stored log.
  if (op === 'history') return readHistory(ctx, payload)
  const sessionId = payload.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new EditorFailure('session', 'sessionId is required')
  const session = await resolveSession(ctx, sessionId)
  if (session === undefined) throw new EditorFailure('session-not-live', `会话 ${sessionId} 当前没有活动 Agent，无法改写上下文；请先在界面中打开该会话`)
  switch (op) {
    case 'list': return listSurface(ctx, session)
    case 'edit': return editNode(ctx, session, payload)
    case 'remove': {
      const batch = Array.isArray(payload.messageIds) ? payload.messageIds.filter(id => typeof id === 'string') : []
      if (batch.length > 0) return removeMany(ctx, session, batch)
      return removeNode(ctx, session, payload)
    }
    case 'restore': return restoreNode(ctx, session, payload)
    case 'inject': return injectNote(ctx, session, payload)
    case 'continue': return continueOnce(ctx, session, typeof payload.text === 'string' ? payload.text : undefined)
    case 'state': return sessionState(ctx, session)
    case 'steer': return steerSession(ctx, session, payload)
    case 'audit': return auditSession(ctx, session)
    case 'marks': return marksOf(ctx, session)
    case 'drop': {
      const registry = ctx.get('workspaceRegistry')
      try {
        await registry?.archiveSession?.(session.id, { stopActivity: true })
      } catch {
        // A failed archive leaves a scratch conversation the operator can delete.
      }
      return { archived: true, sessionId: session.id }
    }
    case 'resolve': {
      const seq = resolveTarget(session, payload)
      const plan = planFor(session, seq)
      return {
        seq,
        text: blocksText(plan.message?.content ?? []),
        role: plan.role,
        editable: plan.editable,
        removable: plan.removable,
        restorable: plan.restorable,
        replacement: plan.replacement,
        shadowed: plan.shadowed,
        note: plan.reason ?? null,
      }
    }
    case 'selftest': return selftest(ctx, payload)
    default: throw new EditorFailure('op', `unknown op "${op}"`)
  }
}

/**
 * Read one Session's stored history through the cold-safe path. This is the
 * format's own verdict on a log: a corrupt artifact throws here instead of
 * opening, which is what the Web UI reports as a history load failure.
 * @param ctx - plugin context.
 * @param payload - request body carrying `sessionId`.
 * @returns a short summary of the read page.
 */
async function readHistory(ctx, payload) {
  const sessionId = payload.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new EditorFailure('session', 'sessionId is required')
  const controller = ctx.get('sessionController')
  if (controller === undefined || typeof controller.events !== 'function') {
    throw new EditorFailure('history', 'sessionController 不可用')
  }
  try {
    const page = await controller.events({
      address: { kind: 'session', sessionId },
      maxMessages: 5,
    }, new AbortController().signal)
    const last = page.records.at(-1)
    return {
      loaded: true,
      records: page.records.length,
      hasMore: page.hasMore,
      lastType: last?.event?.type ?? null,
      lastSeq: last?.event?.seq ?? null,
    }
  } catch (error) {
    throw new EditorFailure('corrupt', `历史读取失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Resolve the live session for one id, resuming a cold one when the profile can.
 * @param ctx - plugin context.
 * @param sessionId - target session.
 * @returns the session, or undefined when no agent can be resolved.
 */
async function resolveSession(ctx, sessionId) {
  const live = ctx.sessions.get(sessionId)
  if (live !== undefined) return live
  const controller = ctx.get('sessionController')
  if (controller === undefined || typeof controller.resolveAgent !== 'function') return undefined
  try {
    const result = await controller.resolveAgent(sessionId)
    if (result?.error !== undefined) return undefined
    return ctx.sessions.get(result.agent.id)
  } catch {
    return undefined
  }
}

// --------------------------------------------------------------- surface IO

/**
 * Build the panel's row model from the current model-visible surface.
 * @param ctx - plugin context.
 * @param session - live session.
 * @returns rows plus the derived wire transcript for verification.
 */
function listSurface(ctx, session) {
  const nodes = Array.from(session.surface.nodes)
  const slot = openSlot(session)
  const rows = nodes.map((seq, index) => describeNode(session, seq, index, nodes.length, slot))
  return {
    sessionId: session.id,
    rows,
    pending: pendingCount(session),
    stats: {
      nodes: rows.length,
      replacements: rows.filter(row => row.replacement).length,
      tombstones: rows.filter(row => row.role === null).length,
      messages: session.deriveMessages().length,
    },
    transcript: session.deriveMessages().slice(-8).map(message => `${message.role}: ${blocksText(message.content).slice(0, 120)}`),
  }
}

/**
 * Describe one surface node for the panel.
 * @param session - live session.
 * @param seq - surface node sequence.
 * @param index - position in the surface.
 * @param total - surface length.
 * @returns one row model.
 */
function describeNode(session, seq, index, total, slot) {
  const event = session.eventAt(seq)
  const message = event === undefined ? null : session.deriveEventMessage(event)
  const content = message?.content ?? []
  const text = blocksText(content)
  const role = message?.role ?? null
  const sourceKind = readSourceKind(event)
  const callIds = content.filter(block => block?.type === 'tool-call').map(block => String(block.id))
  const replacement = event !== undefined && event.surfaceOp !== 'append'
  const shadowed = Array.isArray(event?.sourceEventSeqs) ? event.sourceEventSeqs.map(Number) : []
  const checkpoint = event?.type === 'user/message' && replacement && event.data?.source?.kind === 'compact-checkpoint'
  const kind = checkpoint ? 'compaction' : classify(role, event?.type, sourceKind)
  // A tool result may change only its content, which binds it to the very
  // turn/step that produced it: outside that open step the write would be refused.
  const toolOpen = role !== 'tool' || (slot !== null && slot !== undefined
    && slot.turn === event?.data?.turn && slot.step === event?.data?.step)
  return {
    seq: Number(seq),
    index,
    position: total - index,
    messageId: message === null ? null : String(message.id),
    eventType: event?.type ?? 'unknown',
    role,
    kind,
    sourceKind,
    text,
    preview: text.length > 300 ? `${text.slice(0, 300)}…` : text,
    chars: text.length,
    toolCalls: callIds.length,
    replacement,
    shadowed,
    editable: !checkpoint && toolOpen && editableOf(event, role, index, callIds),
    removable: !checkpoint && toolOpen && removableOf(event, role, index),
    restorable: !checkpoint && replacement && shadowed.length === 1,
    checkpoint,
    note: checkpoint
      ? '这一条是压缩摘要，覆盖了整段历史：不能按条改写或还原'
      : (toolOpen
        ? noteOf(event, role, index, callIds, replacement, shadowed)
        : '工具输出只能在它所属的那一轮还在进行时改写'),
  }
}

/**
 * Read the durable source kind of a message event.
 * @param event - session event.
 * @returns the source kind string, or undefined.
 */
function readSourceKind(event) {
  const data = event?.data
  const source = data?.message?.source ?? data?.source
  return typeof source?.kind === 'string' ? source.kind : undefined
}

/**
 * Classify one node for the row badge.
 * @param role - derived message role.
 * @param eventType - event type.
 * @param sourceKind - durable source kind.
 * @returns a stable kind key.
 */
function classify(role, eventType, sourceKind) {
  if (role === null) return 'tombstone'
  if (role === 'system') return 'system'
  if (role === 'tool') return 'tool'
  if (role === 'developer') return 'context'
  if (role === 'user') return sourceKind === 'user' || sourceKind === undefined ? 'user' : 'context'
  if (role === 'assistant') return 'assistant'
  return eventType ?? 'unknown'
}

/**
 * Whether the panel may rewrite this node in place.
 * @param event - session event.
 * @param role - derived message role.
 * @param index - surface position.
 * @param callIds - tool-call ids carried by the message.
 * @returns whether editing is offered.
 */
function editableOf(event, role, index, callIds) {
  if (event === undefined) return false
  if (role === null) return false
  if (role === 'assistant' && callIds.length > 0) return false
  if (role === 'system') return index === 0
  return true
}

/**
 * Whether the panel may drop this node from the model context.
 * @param event - session event.
 * @param role - derived message role.
 * @param index - surface position.
 * @returns whether removal is offered.
 */
function removableOf(event, role, index) {
  if (event === undefined || role === null) return false
  if (role === 'system') return index !== 0
  return true
}

/**
 * Short operator-facing explanation shown beside the row.
 * @param event - session event.
 * @param role - derived message role.
 * @param index - surface position.
 * @param callIds - tool-call ids.
 * @param replacement - whether this node is a replacement copy.
 * @param shadowed - seqs this node replaced.
 * @returns the note, or null.
 */
function noteOf(event, role, index, callIds, replacement, shadowed) {
  if (event === undefined) return null
  if (role === 'system' && index === 0) return '系统提示词：可改写，不可删除'
  if (role === 'assistant' && callIds.length > 0) return '该回复带工具调用：可整体删除，只能整体删除以免留下孤立的工具结果'
  if (role === 'tool') return '工具结果：删除时清空其内容，保留调用配对'
  if (replacement && shadowed.length > 1) return `已是改写副本，覆盖 ${shadowed.length} 条原文`
  if (replacement) return '已是改写副本，可恢复原文'
  return null
}

// ------------------------------------------------------------------ edits

/**
 * Read the target one request addresses.
 * @param payload - request body with `seq` or `messageId`.
 * @returns the target descriptor.
 */
function targetOf(payload) {
  if (payload.seq !== undefined) return { seq: readSeq(payload, 'seq') }
  const messageId = payload.messageId
  if (typeof messageId !== 'string' || messageId.length === 0) {
    throw new EditorFailure('target', 'seq 或 messageId 必须提供其一')
  }
  return { messageId }
}

/**
 * Rewrite one surface node's model-visible content.
 * @param ctx - plugin context.
 * @param session - live session.
 * @param payload - request body.
 * @returns the refreshed surface and whether the write landed now or is queued.
 */
async function editNode(ctx, session, payload) {
  return submitOp(ctx, session, { kind: 'edit', target: targetOf(payload), text: readText(payload) })
}

/**
 * Drop one surface node (and its paired tool results) from the model context.
 * @param ctx - plugin context.
 * @param session - live session.
 * @param payload - request body.
 * @returns the refreshed surface and whether the write landed now or is queued.
 */
async function removeNode(ctx, session, payload) {
  return submitOp(ctx, session, { kind: 'remove', target: targetOf(payload) })
}

/**
 * Remove several messages in one append: one flush, one cache divergence for the
 * whole edit instead of one per message.
 * @param ctx - plugin context.
 * @param session - live session.
 * @param messageIds - durable message ids to drop.
 * @returns how many were queued or applied, and the refreshed surface.
 */
async function removeMany(ctx, session, messageIds) {
  return submitOp(ctx, session, {
    kind: 'removeMany',
    targets: messageIds.map(id => ({ messageId: String(id) })),
  })
}

/**
 * Put one replacement copy back to the content of the single node it shadowed.
 * @param ctx - plugin context.
 * @param session - live session.
 * @param payload - request body.
 * @returns the refreshed surface and whether the write landed now or is queued.
 */
async function restoreNode(ctx, session, payload) {
  return submitOp(ctx, session, { kind: 'restore', target: targetOf(payload) })
}

/**
 * Append one extra context note to the end of the model context.
 * @param ctx - plugin context.
 * @param session - live session.
 * @param payload - request body carrying `text`.
 * @returns the refreshed surface and whether the write landed now or is queued.
 */
async function injectNote(ctx, session, payload) {
  const text = readText(payload)
  if (text.trim().length === 0) throw new EditorFailure('text', '补写内容不能为空')
  return submitOp(ctx, session, { kind: 'inject', text })
}

/**
 * Validate one requested change against the CURRENT surface, so a refusal is
 * immediate and precise instead of surfacing later during a flush.
 * @param session - live session.
 * @param op - the requested change.
 */
function validateOp(session, op) {
  if (op.kind === 'inject') return
  const targets = op.kind === 'removeMany' ? op.targets : [op.target]
  for (const target of targets) {
    const plan = planFor(session, resolveTarget(session, target))
    if (plan.checkpoint) throw new EditorFailure('compacted', '这一条是压缩摘要，不能按条改写或删除')
    if (op.kind === 'edit' && !plan.editable) throw new EditorFailure('not-editable', plan.reason ?? '该节点不可改写')
    if (op.kind === 'remove' && !plan.removable) throw new EditorFailure('not-removable', plan.reason ?? '该节点不可删除')
    if (op.kind === 'restore' && !plan.restorable) throw new EditorFailure('not-restorable', '只有覆盖单条原文的改写副本可以一键恢复')
  }
}

/**
 * Apply a change now when the agent has a turn/step open, otherwise queue it for
 * the next step. Never opens a bracket: turn numbers belong to the agent.
 * @param ctx - plugin context.
 * @param session - live session.
 * @param op - the requested change.
 * @returns the refreshed surface plus the applied/queued verdict.
 */
async function submitOp(ctx, session, op) {
  validateOp(session, op)
  // Deleting twice must be harmless: a stand-in already hides its original, so
  // a repeat press reports that instead of stacking another replacement.
  if (op.kind === 'remove' || op.kind === 'removeMany') {
    const targets = op.kind === 'removeMany' ? op.targets : [op.target]
    if (targets.every(target => isAlreadyRemoved(session, target))) {
      return { applied: true, already: true, pending: pendingCount(session), surface: listSurface(ctx, session) }
    }
  }
  const slot = openSlot(session)
  if (slot !== null) {
    session.append([buildOpInput(session, op, slot)])
    await flush(ctx, session)
    return { applied: true, pending: pendingCount(session), surface: listSurface(ctx, session) }
  }
  enqueue(session, op)
  return { applied: false, queued: true, pending: pendingCount(session), surface: listSurface(ctx, session) }
}

/**
 * Which transcript entries the operator has removed from the model context.
 *
 * The transcript renders append-origin events, so a deletion never removes the
 * original row from the window. This reports every shadowed transcript entry so
 * the Chat layer can strike it through and offer a restore instead of pretending
 * nothing happened.
 * @param ctx - plugin context.
 * @param session - live session.
 * @returns one entry per hidden transcript node, plus the placeholder that stands in.
 */
function marksOf(ctx, session) {
  const surface = listSurface(ctx, session)
  const hidden = []
  for (const row of surface.rows) {
    if (row.shadowed.length === 0) continue
    const note = row.role === null || row.kind === 'tombstone' || row.text.startsWith(settings.placeholderText)
      ? (row.text.length > 0 ? row.text : null)
      : null
    if (note === null) continue
    for (const seq of row.shadowed) {
      const original = session.eventAt(seq)
      const message = original === undefined ? null : session.deriveEventMessage(original)
      hidden.push({
        seq,
        messageId: message === null ? null : String(message.id),
        standInSeq: row.seq,
        note,
      })
    }
  }
  return { hidden, pending: surface.pending, placeholder: settings.placeholder, lastFlush: lastFlush.get(String(session.id)) ?? null }
}

/**
 * Report one live session's model-visible state plus the format's own bracket
 * verdict over its committed log. The scenario matrix asserts on this.
 * @param session - live session.
 * @returns events, surface nodes, derived messages, and any bracket violation.
 */
function auditSession(ctx, session) {
  const events = session.snapshotEvents()
  const messages = session.deriveMessages()
  let pressureTokens = null
  let contextWindow = null
  let meterDiagnostic = null
  try {
    const meter = ctx.get('tokenMeter')
    if (meter === undefined) {
      meterDiagnostic = 'tokenMeter not reachable from this context'
    } else {
      const pressure = typeof meter.contextPressure === 'function' ? meter.contextPressure(session) : undefined
      if (pressure !== undefined) {
        pressureTokens = pressure.pressureTokens
        contextWindow = pressure.contextWindow
        meterDiagnostic = 'contextPressure'
      } else if (typeof meter.measure === 'function') {
        const measured = meter.measure(session)
        pressureTokens = (measured?.nodes ?? []).reduce((sum, node) => sum + (node.tokens ?? 0), 0)
        contextWindow = measured?.contextWindow ?? null
        meterDiagnostic = 'measure'
      } else {
        meterDiagnostic = 'tokenMeter has no measurement method'
      }
    }
  } catch (error) {
    meterDiagnostic = `meter failed: ${error instanceof Error ? error.message : String(error)}`
  }
  return {
    sessionId: session.id,
    events: events.length,
    nodes: session.surface.nodes.length,
    pending: pendingCount(session),
    lastEventType: events.at(-1)?.type ?? null,
    violations: bracketViolations(events),
    pressureTokens,
    contextWindow,
    meterDiagnostic,
    messages: messages.map(message => ({ role: message.role, text: blocksText(message.content) })),
  }
}

/**
 * Create a disposable conversation and seed it with N question/answer turns, so
 * the scenario matrix has real first / middle / last messages to delete. Each
 * seeded turn is a complete, format-valid bracket.
 * @param ctx - plugin context.
 * @param payload - request body carrying `turns`.
 * @returns the session id and the id of every seeded message.
 */
async function scratch(ctx, payload) {
  const controller = ctx.get('sessionController')
  if (controller === undefined) throw new EditorFailure('scratch', 'sessionController 不可用')
  const turns = Math.max(1, Math.min(40, Number(payload?.turns ?? 3)))
  const pad = Math.max(0, Math.min(4000, Number(payload?.pad ?? 0)))
  const filler = pad === 0 ? '' : ` ${'这一段是用于压测上下文体积的填充内容。'.repeat(Math.ceil(pad / 18)).slice(0, pad)}`
  const created = await controller.create({})
  const resolved = await controller.resolveAgent(created.sessionId)
  if (resolved?.error !== undefined) throw new EditorFailure('scratch', `resolveAgent: ${resolved.error.code}`)
  const session = ctx.sessions.get(created.sessionId)
  if (session === undefined) throw new EditorFailure('scratch', '测试会话没有变成活动会话')

  const stamp = Date.now().toString(36)
  const exchanges = []
  for (let turn = 1; turn <= turns; turn += 1) {
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      session.append('system/message', {
        turn, step: 1,
        message: {
          id: `scratch-system-${stamp}`,
          role: 'system',
          content: [{ type: 'text', text: 'SCRATCH SYSTEM' }],
          source: { kind: 'system-prompt' },
        },
      }, { surfaceOp: 'append' })
    }
    const userId = `scratch-u${turn}-${stamp}`
    const assistantId = `scratch-a${turn}-${stamp}`
    session.append('user/message', {
      id: userId,
      role: 'user',
      content: [{ type: 'text', text: `问题 ${turn}${filler}` }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn, step: 1,
      message: {
        id: assistantId,
        role: 'assistant',
        content: [{ type: 'text', text: `回答 ${turn}${filler}` }],
        source: { kind: 'model', provider: 'scratch', model: 'scratch' },
      },
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    exchanges.push({ turn, userMessageId: userId, assistantMessageId: assistantId })
  }
  await flush(ctx, session)
  return { sessionId: created.sessionId, turns, exchanges }
}

/**
 * Read the live session state: whether a turn is running, what is queued, and
 * which inputs the agent is waiting on.
 * @param ctx - plugin context.
 * @param session - live session.
 * @returns a normalized state record.
 */
async function sessionState(ctx, session) {
  const controller = ctx.get('sessionController')
  if (controller === undefined || typeof controller.state !== 'function') {
    throw new EditorFailure('state', 'sessionController 不可用')
  }
  const state = await controller.state({ sessionId: session.id }, new AbortController().signal)
  return {
    running: state?.running === true,
    active: state?.active === true,
    cursor: state?.cursor ?? null,
    pendingInput: state?.pendingInput ?? [],
    queue: Array.isArray(state?.queue)
      ? state.queue.map(item => ({
        id: String(item.id),
        placement: item.placement,
        preview: blocksText(item.content ?? []).slice(0, 80),
      }))
      : null,
  }
}

/**
 * Insert one message into a running turn, mirroring WorkBuddy's two composer
 * behaviours: "append without interrupting the output" (default) and "interrupt
 * the current output and send this message" (`interrupt: true`).
 *
 * The message is steered into the pending inbox FIRST, then the turn is
 * cancelled: cancellation keeps the inbox, so the note becomes the next turn's
 * opening input instead of being dropped mid-flight.
 * @param ctx - plugin context.
 * @param session - live session.
 * @param payload - request body with `text` and optional `interrupt`.
 * @returns what happened: whether it interrupted, and the resulting state.
 */
async function steerSession(ctx, session, payload) {
  const text = readText(payload)
  if (text.trim().length === 0) throw new EditorFailure('text', '插话内容不能为空')
  const controller = ctx.get('sessionController')
  if (controller === undefined || typeof controller.prompt !== 'function') {
    throw new EditorFailure('steer', 'sessionController 不可用')
  }
  const signal = new AbortController().signal
  const before = await sessionState(ctx, session).catch(() => null)
  await controller.prompt({
    sessionId: session.id,
    requestId: `steer-${Date.now().toString(36)}`,
    mode: 'steer',
    content: [{ type: 'text', text }],
  }, signal)
  let interrupted = false
  if (payload.interrupt === true && before?.running === true && typeof controller.cancel === 'function') {
    controller.cancel({ sessionId: session.id })
    interrupted = true
  }
  const after = await sessionState(ctx, session).catch(() => null)
  return {
    interrupted,
    wasRunning: before?.running ?? null,
    running: after?.running ?? null,
    queued: after?.queue?.length ?? null,
  }
}

/**
 * Drive one real Agent turn on a session and return the reply text. Used by the
 * smoke test to prove the conversation still works after a context rewrite.
 * @param ctx - plugin context.
 * @param session - live session to continue.
 * @returns the assistant text, or an empty reply with the stopping reason.
 */
async function continueOnce(ctx, session, text) {
  const controller = ctx.get('sessionController')
  if (controller === undefined) return { reply: '', reason: 'no-session-controller' }
  const signal = new AbortController().signal
  try {
    await controller.prompt({
      sessionId: session.id,
      requestId: `selftest-${Date.now().toString(36)}`,
      mode: 'queue',
      content: [{ type: 'text', text: typeof text === 'string' && text.length > 0 ? text : '只回两个字：收到' }],
    }, signal)
    const waited = await controller.wait({ sessionId: session.id, timeoutMs: 180000 }, signal)
    const texts = []
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    for (const record of waited?.output?.records ?? []) {
      const event = record?.event
      if (event?.type !== 'assistant/message') continue
      for (const block of event.data?.message?.content ?? []) {
        if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text)
      }
      const measured = event.data?.usage
      if (measured !== undefined) {
        usage.input += measured.inputTokens ?? 0
        usage.output += measured.outputTokens ?? 0
        usage.cacheRead += measured.cacheReadTokens ?? 0
        usage.cacheWrite += measured.cacheWriteTokens ?? 0
        usage.total += measured.totalTokens ?? 0
      }
    }
    return { reply: texts.join('').trim(), reason: waited?.reason ?? 'unknown', usage }
  } catch (error) {
    return { reply: '', reason: `error: ${error instanceof Error ? error.message : String(error)}`, usage: null }
  }
}

/**
 * Smoke-test the whole feature on a REAL, disposable Session: create a new
 * conversation, seed one exchange, then exercise rewrite / delete / restore /
 * inject through the same writers the routes use. The test opens ONE bracket the
 * way the agent would; the plugin itself never opens a turn.
 * @param ctx - plugin context.
 * @param payload - request body; `prompt: true` adds a real model turn at the end.
 * @returns the scratch session id, its checks, and the final surface.
 */
async function selftest(ctx, payload) {
  const controller = ctx.get('sessionController')
  if (controller === undefined) throw new EditorFailure('selftest', 'sessionController 不可用，无法新建测试会话')
  const checks = []
  const record = (name, ok, detail) => {
    checks.push({ name, ok: Boolean(ok), detail: detail === undefined ? null : String(detail) })
  }

  let sessionId
  let session
  try {
    const created = await controller.create({})
    sessionId = created.sessionId
    const resolved = await controller.resolveAgent(sessionId)
    if (resolved?.error !== undefined) throw new Error(`resolveAgent: ${resolved.error.code}`)
    session = ctx.sessions.get(sessionId)
    if (session === undefined) throw new Error('测试会话没有变成活动会话')
  } catch (error) {
    throw new EditorFailure('selftest', `无法新建测试会话：${error instanceof Error ? error.message : String(error)}`)
  }

  try {
    const stamp = Date.now().toString(36)
    const userId = `st-user-${stamp}`
    const assistantId = `st-assistant-${stamp}`
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('system/message', {
      turn: 1, step: 1,
      message: { id: `st-system-${stamp}`, role: 'system', content: [{ type: 'text', text: 'SMOKE SYSTEM' }], source: { kind: 'system-prompt' } },
    }, { surfaceOp: 'append' })
    session.append('user/message', {
      id: userId, role: 'user', content: [{ type: 'text', text: '原始提问' }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: { id: assistantId, role: 'assistant', content: [{ type: 'text', text: '原始回答' }], source: { kind: 'model', provider: 'selftest', model: 'selftest' } },
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const seeded = listSurface(ctx, session)
    const base = seeded.stats.messages
    record('seed: 3 surface nodes', seeded.stats.nodes === 3, seeded.stats.nodes)
    record('seed: 3 derived messages', base === 3, base)

    // The test opens ONE bracket, exactly where the agent would be mid-turn.
    const testTurn = 90
    session.append('turn/start', { turn: testTurn })
    session.append('step/start', { turn: testTurn, step: 1 })

    // rewrite the user message, addressed only by its durable id
    const editSeq = resolveTarget(session, { messageId: userId })
    commit(session, planFor(session, editSeq), '改写后的提问')
    const afterEdit = listSurface(ctx, session)
    const userRow = afterEdit.rows.find(row => row.kind === 'user')
    record('edit: user text replaced', userRow?.text === '改写后的提问', userRow?.text)
    record('edit: surface length kept', afterEdit.stats.nodes === 3, afterEdit.stats.nodes)
    record('edit: message count kept', afterEdit.stats.messages === base, afterEdit.stats.messages)
    const reResolved = resolveTarget(session, { messageId: userId })
    record('edit: id resolves to the replacement node', reResolved !== editSeq, `${editSeq} -> ${reResolved}`)

    // delete the assistant reply, addressed by its id
    const removeSeq = resolveTarget(session, { messageId: assistantId })
    commitRemoval(session, planFor(session, removeSeq))
    const afterRemove = listSurface(ctx, session)
    const expectAfterRemove = settings.placeholder ? base : base - 1
    record('remove: derived message count follows the placeholder setting',
      afterRemove.stats.messages === expectAfterRemove, `${base} -> ${afterRemove.stats.messages} (placeholder=${settings.placeholder})`)
    record('remove: the original reply left the model context',
      !afterRemove.rows.some(row => row.text.includes('原始回答')), afterRemove.stats.tombstones)
    record('remove: a stand-in occupies that position',
      settings.placeholder
        ? afterRemove.rows.some(row => row.text.includes(settings.placeholderText))
        : afterRemove.stats.tombstones === 1,
      settings.placeholder ? settings.placeholderText : afterRemove.stats.tombstones)
    record('remove: surface length kept', afterRemove.stats.nodes === 3, afterRemove.stats.nodes)

    // a user turn carries no turn/step of its own
    {
      const userSeq = resolveTarget(session, { messageId: userId })
      let userRemoveError = null
      try {
        commitRemoval(session, planFor(session, userSeq))
      } catch (error) {
        userRemoveError = error
      }
      record('remove(user): accepted by the session format', userRemoveError === null, userRemoveError?.message)
      const replacementSeq = resolveTarget(session, { messageId: userId })
      const standIn = session.eventAt(replacementSeq)
      record('remove(user): replacement turn is positive', Number.isInteger(standIn?.data?.turn) && standIn.data.turn >= 1, standIn?.data?.turn)
      record('remove(user): replacement step is positive', Number.isInteger(standIn?.data?.step) && standIn.data.step >= 1, standIn?.data?.step)
    }

    // restore the assistant reply from the shadowed original
    const restoreSeq = resolveTarget(session, { messageId: assistantId })
    const restorePlan = planFor(session, restoreSeq)
    record('restore: replacement is restorable', restorePlan.restorable, restorePlan.shadowed.length)
    const beforeRestore = listSurface(ctx, session).stats.messages
    await restoreNode(ctx, session, { seq: restoreSeq })
    const afterRestore = listSurface(ctx, session)
    const expectAfterRestore = settings.placeholder ? beforeRestore : beforeRestore + 1
    record('restore: message count follows the placeholder setting',
      afterRestore.stats.messages === expectAfterRestore, `${beforeRestore} -> ${afterRestore.stats.messages}`)
    record('restore: original text is back', afterRestore.transcript.some(line => line.includes('原始回答')), afterRestore.transcript.join(' | '))
    record('restore: comes back as a context note', afterRestore.transcript.some(line => line.startsWith('developer:') && line.includes('原始回答')), afterRestore.transcript.join(' | '))

    // append a note to the end of the model context
    const beforeInject = listSurface(ctx, session).stats.messages
    await injectNote(ctx, session, { text: '补写进来的一段上下文' })
    const afterInject = listSurface(ctx, session)
    record('inject: one more message', afterInject.stats.messages === beforeInject + 1, `${beforeInject} -> ${afterInject.stats.messages}`)
    record('inject: note is the last thing the model reads', afterInject.transcript.at(-1)?.includes('补写进来的一段上下文') === true, afterInject.transcript.at(-1))

    // close the test bracket before letting the real agent run
    session.append('step/end', { turn: testTurn, step: 1 })
    session.append('turn/end', { turn: testTurn, reason: { kind: 'completed' } })

    // The operator's hard requirement: the conversation must keep working.
    if (payload?.prompt === true) {
      const beforeTurn = listSurface(ctx, session).stats.messages
      const turn = await continueOnce(ctx, session)
      record('continue: agent answered right after the edits', typeof turn.reply === 'string' && turn.reply.length > 0, `${turn.reason}: ${String(turn.reply).slice(0, 80)}`)
      record('continue: the turn landed in the session', listSurface(ctx, session).stats.messages > beforeTurn, `${beforeTurn} -> ${listSurface(ctx, session).stats.messages}`)
    }

    const violations = bracketViolations(session.snapshotEvents())
    record('log: every message event sits inside an open turn and step', violations.length === 0, violations.map(item => `seq ${item.seq} ${item.type}`).join(', ') || 'none')
    record('queue: nothing left unapplied', pendingCount(session) === 0, pendingCount(session))

    return {
      sessionId,
      checks,
      passed: checks.filter(check => check.ok).length,
      total: checks.length,
      surface: listSurface(ctx, session),
    }
  } finally {
    if (payload?.keep !== true) {
      try {
        await ctx.get('workspaceRegistry')?.archiveSession?.(sessionId, { stopActivity: true })
      } catch {
        // A failed archive leaves a scratch conversation the operator can delete.
      }
    }
  }
}

/**
 * Resolve the surface node one request addresses. A client button knows the
 * durable message id, not the seq: after a rewrite the message keeps its id but
 * the surface node is a new event, so an id resolves through the replacement
 * chain to whatever node currently stands for that message.
 * @param session - live session.
 * @param payload - request body carrying `seq` or `messageId`.
 * @returns the current surface sequence.
 */
function resolveTarget(session, payload) {
  if (payload.seq !== undefined) return readSeq(payload, 'seq')
  const messageId = payload.messageId
  if (typeof messageId !== 'string' || messageId.length === 0) {
    throw new EditorFailure('target', 'seq 或 messageId 必须提供其一')
  }
  const nodes = Array.from(session.surface.nodes)
  for (const seq of nodes) {
    const message = session.deriveEventMessage(session.eventAt(seq))
    if (message !== null && String(message.id) === messageId) return Number(seq)
  }
  const origins = seqsOfMessageId(session, messageId)
  if (origins.length === 0) throw new EditorFailure('not-found', `日志里没有消息 ${messageId}`)
  for (const seq of nodes) {
    const event = session.eventAt(seq)
    const shadowed = Array.isArray(event?.sourceEventSeqs) ? event.sourceEventSeqs.map(Number) : []
    if (shadowed.length === 0) continue
    if (origins.some(origin => shadowsSeq(session, shadowed, origin))) return Number(seq)
  }
  throw new EditorFailure('not-in-surface', `消息 ${messageId} 不在当前模型上下文中`)
}

/**
 * Find every log sequence whose derived message carries one id.
 * @param session - live session.
 * @param messageId - durable message id.
 * @returns matching event seqs.
 */
function seqsOfMessageId(session, messageId) {
  const found = []
  const total = Number(session.seq)
  for (let seq = 0; seq < total; seq += 1) {
    const message = session.deriveEventMessage(session.eventAt(seq))
    if (message !== null && String(message.id) === messageId) found.push(seq)
  }
  return found
}

/**
 * Whether a replacement's cited sequences reach one origin, following nested
 * replacements so repeated rewrites keep resolving to the same message.
 * @param session - live session.
 * @param roots - the replacement's `sourceEventSeqs`.
 * @param target - origin sequence to look for.
 * @returns true when the origin is inside the shadowed closure.
 */
function shadowsSeq(session, roots, target) {
  const stack = [...roots]
  const seen = new Set()
  while (stack.length > 0) {
    const seq = stack.pop()
    if (seen.has(seq)) continue
    seen.add(seq)
    if (seq === target) return true
    const event = session.eventAt(seq)
    if (Array.isArray(event?.sourceEventSeqs)) stack.push(...event.sourceEventSeqs.map(Number))
  }
  return false
}

/**
 * Collect every fact one write needs about a target node.
 * @param session - live session.
 * @param seq - target sequence.
 * @returns the plan.
 */
function planFor(session, seq) {
  const nodes = Array.from(session.surface.nodes)
  const index = nodes.findIndex(node => Number(node) === seq)
  if (index === -1) throw new EditorFailure('not-in-surface', `seq ${seq} 不在当前模型上下文中`)
  const event = session.eventAt(seq)
  if (event === undefined) throw new EditorFailure('no-event', `seq ${seq} 没有对应事件`)
  const message = session.deriveEventMessage(event)
  const role = message?.role ?? null
  const callIds = (message?.content ?? []).filter(block => block?.type === 'tool-call').map(block => String(block.id))
  const shadowed = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs.map(Number) : []
  const replacement = event.surfaceOp !== 'append'
  // A compaction checkpoint is a replacement too, but it stands for a whole
  // summarized region: rewriting it would destroy the summary, and "restoring"
  // one message into it would silently replace the summary with that message.
  const checkpoint = event.type === 'user/message' && replacement && event.data?.source?.kind === 'compact-checkpoint'
  const slot = openSlot(session)
  const toolOpen = role !== 'tool'
    || (slot !== null && slot.turn === event?.data?.turn && slot.step === event?.data?.step)
  return {
    seq,
    index,
    nodes,
    event,
    message,
    role,
    callIds,
    shadowed,
    replacement,
    checkpoint,
    editable: !checkpoint && toolOpen && editableOf(event, role, index, callIds),
    removable: !checkpoint && toolOpen && removableOf(event, role, index),
    restorable: !checkpoint && replacement && shadowed.length === 1,
    reason: checkpoint
      ? '这一条是压缩摘要，覆盖了整段历史：不能按条改写或还原，只能 fork 到压缩前或整体重建'
      : (toolOpen
        ? noteOf(event, role, index, callIds, replacement, shadowed) ?? undefined
        : '工具输出只能在它所属的那一轮还在进行时改写'),
  }
}

/**
 * Describe the turn/step the agent currently has open.
 *
 * A write may only join an OPEN bracket: a plugin that opens its own turn takes
 * a number the agent will use later, which turns the log into
 * "turn/start does not open the expected turn".
 * @param session - live session.
 * @returns the open turn and step, or null when no step is open.
 */
function openSlot(session) {
  let turn = null
  let step = null
  const total = Number(session.seq)
  for (let seq = 0; seq < total; seq += 1) {
    const event = session.eventAt(seq)
    const data = event?.data ?? {}
    switch (event?.type) {
      case 'turn/start':
        turn = data.turn
        step = null
        break
      case 'turn/end':
        turn = null
        step = null
        break
      case 'step/start':
        step = data.step
        break
      case 'step/end':
        step = null
        break
      default:
        break
    }
  }
  return turn !== null && step !== null ? { turn, step } : null
}


/** Pending changes per session, applied at the agent's next step. */
const pendingQueue = new Map()
/** Last flush outcome per session, for diagnostics. */
const lastFlush = new Map()

/**
 * Whether a target is already represented by a stand-in, either because the
 * replacement is committed or because the removal is still queued.
 * @param session - live session.
 * @param target - seq or messageId target.
 * @returns true when pressing delete again would change nothing.
 */
function isAlreadyRemoved(session, target) {
  const queued = pendingQueue.get(String(session.id)) ?? []
  const queuedHit = queued.some((op) => {
    if (op.kind !== 'remove' && op.kind !== 'removeMany') return false
    const targets = op.kind === 'removeMany' ? op.targets : [op.target]
    return targets.some(item => (item.seq !== undefined && target.seq !== undefined && String(item.seq) === String(target.seq))
      || (item.messageId !== undefined && item.messageId === target.messageId))
  })
  if (queuedHit) return true
  const plan = planFor(session, resolveTarget(session, target))
  if (plan.replacement !== true) return false
  if (plan.message === null) return true
  const text = blocksText(plan.message.content).trim()
  return text.length === 0 || text.startsWith(settings.placeholderText)
}

/**
 * How many changes are waiting for the next step.
 * @param session - live session.
 * @returns the queue length.
 */
function pendingCount(session) {
  return pendingQueue.get(String(session.id))?.length ?? 0
}

/**
 * Queue one change for the next step.
 * @param session - live session.
 * @param op - the requested change.
 */
function enqueue(session, op) {
  const key = String(session.id)
  const queue = pendingQueue.get(key) ?? []
  if (queue.length >= 50) {
    throw new EditorFailure('queue-full', '待应用的改动太多，请先发一条消息让它们生效')
  }
  queue.push(op)
  pendingQueue.set(key, queue)
}

/**
 * Build the replacement input one queued change needs.
 * @param session - live session.
 * @param op - the requested change.
 * @param slot - the open turn/step.
 * @returns one append input.
 */
function buildOpInput(session, op, slot) {
  if (op.kind === 'inject') {
    return ['user/message', {
      id: newId(),
      role: 'user',
      content: [{ type: 'text', text: op.text }],
      source: { kind: 'context-edit' },
    }, { surfaceOp: 'append' }]
  }
  if (op.kind === 'removeMany') {
    const plans = []
    for (const target of op.targets) {
      const plan = planFor(session, resolveTarget(session, target))
      const seq = Number(plan.nodes[plan.index])
      const covered = plans.some((chosen) => {
        const range = removalRange(session, chosen)
        return seq >= range.surfaceStart && seq <= range.surfaceEnd
      })
      if (!covered) plans.push(plan)
    }
    if (plans.length === 0) throw new EditorFailure('nothing', '没有可删除的目标')
    return plans.map(plan => buildRemovalInput(session, plan, slot))
  }
  const plan = planFor(session, resolveTarget(session, op.target))
  if (op.kind === 'remove') return buildRemovalInput(session, plan, slot)
  if (op.kind === 'restore') {
    const original = session.eventAt(plan.shadowed[0])
    const message = original === undefined ? null : session.deriveEventMessage(original)
    if (message === null) throw new EditorFailure('not-restorable', '原文不产生模型消息，无从恢复')
    const content = message.content.map((block) => {
      if (block?.type === 'text' || block?.type === 'image' || block?.type === 'file') return block
      const flattened = blocksText([block])
      return flattened.length > 0 ? { type: 'text', text: flattened } : null
    }).filter(block => block !== null)
    return buildEditInput(session, { ...plan, role: message.role }, blocksText(message.content), slot, content)
  }
  return buildEditInput(session, plan, op.text, slot)
}

/**
 * Apply every queued change of one session inside the step the agent just opened.
 * @param ctx - plugin context.
 * @param sessionId - the session whose step opened.
 * @returns how many changes landed.
 */
function flushPending(ctx, sessionId) {
  const key = String(sessionId)
  const queue = pendingQueue.get(key)
  const session = ctx.sessions.get(sessionId)
  if (queue === undefined || queue.length === 0 || session === undefined) return { applied: 0, hidden: [] }
  const slot = openSlot(session)
  if (slot === null) {
    lastFlush.set(key, { at: Date.now(), applied: 0, reason: 'no open step' })
    return { applied: 0, hidden: [] }
  }
  const inputs = []
  const hidden = []
  for (const op of queue) {
    try {
      if (op.kind === 'remove' || op.kind === 'removeMany' || op.kind === 'edit') {
        // The step whose assembly already happened must not read the old text:
        // the caller filters these out of its message list.
        const targets = op.kind === 'removeMany' ? op.targets : [op.target]
        for (const target of targets) {
          const plan = planFor(session, resolveTarget(session, target))
          const text = blocksText(plan.message?.content ?? []).trim()
          if (text.length > 0) hidden.push(text)
        }
      }
      const built = buildOpInput(session, op, slot)
      if (Array.isArray(built) && Array.isArray(built[0])) inputs.push(...built)
      else inputs.push(built)
    } catch (error) {
      ctx.logger?.warn?.(new Error(`context-editor: queued change dropped: ${error instanceof Error ? error.message : String(error)}`))
    }
  }
  pendingQueue.set(key, [])
  if (inputs.length === 0) {
    lastFlush.set(key, { at: Date.now(), applied: 0, hidden, reason: 'nothing buildable' })
    return { applied: 0, hidden }
  }
  try {
    session.append(inputs)
    lastFlush.set(key, { at: Date.now(), applied: inputs.length, hidden, reason: 'ok' })
    ctx.logger?.info?.(new Error(`context-editor: applied ${inputs.length} queued change(s)`))
  } catch (error) {
    lastFlush.set(key, {
      at: Date.now(), applied: 0, hidden,
      reason: `append refused: ${error instanceof Error ? error.message : String(error)}`,
    })
    throw error
  }
  return { applied: inputs.length, hidden }
}


/**
 * Replay turn/step brackets over a log slice and report events that need an open
 * bracket but have none. The smoke test asserts this stays empty.
 * @param events - committed events in seq order.
 * @returns one record per offending event.
 */
function bracketViolations(events) {
  let turn = null
  let step = null
  const bad = []
  for (const event of events) {
    const data = event?.data ?? {}
    switch (event?.type) {
      case 'turn/start': turn = data.turn; step = null; break
      case 'turn/end': turn = null; step = null; break
      case 'step/start': step = data.step; break
      case 'step/end': step = null; break
      case 'system/message':
      case 'developer/message':
        if (turn === null || step === null || data.turn !== turn || data.step !== step) {
          bad.push({ seq: Number(event.seq), type: event.type, turn: data.turn, step: data.step, openTurn: turn, openStep: step })
        }
        break
      default:
        break
    }
  }
  return bad
}

/**
 * Apply one edit immediately. Tests call this with an open bracket; the routes
 * go through submitOp so an idle session queues instead.
 * @param session - live session.
 * @param plan - target facts.
 * @param text - replacement text.
 * @param content - ready-made content blocks (restore keeps attachments).
 */
function commit(session, plan, text, content = null) {
  const slot = openSlot(session)
  if (slot === null) throw new EditorFailure('no-open-step', '当前没有进行中的回合：改动已排队到下一次请求')
  session.append([buildEditInput(session, plan, text, slot, content)])
}


/**
 * Apply one removal immediately. Requires an open bracket, like commit().
 * @param session - live session.
 * @param plan - target facts.
 */
function commitRemoval(session, plan) {
  const slot = openSlot(session)
  if (slot === null) throw new EditorFailure('no-open-step', '当前没有进行中的回合：改动已排队到下一次请求')
  if (plan.checkpoint === true) throw new EditorFailure('compacted', '这一条是压缩摘要，不能按条删除')
  if (plan.role === 'tool') {
    const data = plan.event.data ?? {}
    if (slot.turn !== data.turn || slot.step !== data.step) {
      throw new EditorFailure('tool-closed', '工具输出只能在它所属的那一轮还在进行时改写（其结果与调用必须配对）')
    }
    const next = structuredClone(data)
    next.message.content = [{ type: 'text', text: '（该工具输出已从上下文移除）' }]
    session.append([['tool/result', next, replaceIntent(plan)]])
    return
  }
  session.append([buildRemovalInput(session, plan, slot)])
}


/**
 * Apply several removals in one append. Requires an open bracket.
 * @param session - live session.
 * @param plans - targets, already validated and overlap-free.
 */
function commitRemovals(session, plans) {
  const slot = openSlot(session)
  if (slot === null) throw new EditorFailure('no-open-step', '当前没有进行中的回合：改动已排队到下一次请求')
  session.append(plans.map(plan => buildRemovalInput(session, plan, slot)))
}


/**
 * Clear one tool result without removing its role or call id. This shape is
 * required in both single and batch removals: replacing it with a developer
 * note would leave the assistant's tool call without its paired result.
 * @param session - live session.
 * @param plan - target tool result.
 * @param slot - the currently open turn/step.
 * @returns one append input.
 */
function buildToolRemovalInput(session, plan, slot) {
  const data = plan.event.data ?? {}
  if (slot.turn !== data.turn || slot.step !== data.step) {
    throw new EditorFailure('tool-closed', '工具输出只能在它所属的那一轮还在进行时改写（其结果与调用必须配对）')
  }
  const next = structuredClone(data)
  next.message.content = [{ type: 'text', text: '（该工具输出已从上下文移除）' }]
  return ['tool/result', next, replaceIntent(plan)]
}

/**
 * Build the replacement event that stands for one rewritten message.
 * @param session - live session.
 * @param plan - target facts.
 * @param text - replacement text.
 * @param slot - the open turn/step.
 * @param content - ready-made content blocks (a restore keeps attachments).
 * @returns one append input.
 */
function buildEditInput(session, plan, text, slot, content = null) {
  const { event, role } = plan
  if (plan.checkpoint === true) throw new EditorFailure('compacted', '这一条是压缩摘要，不能按条改写')
  if (role === 'tool') {
    const data = event.data ?? {}
    if (slot.turn !== data.turn || slot.step !== data.step) {
      throw new EditorFailure('tool-closed', '工具输出只能在它所属的那一轮还在进行时改写（其结果与调用必须配对）')
    }
    const next = structuredClone(data)
    next.message.content = text.length > 0 ? [{ type: 'text', text }] : []
    return ['tool/result', next, replaceIntent(plan)]
  }
  const blocks = content ?? (text.length > 0 ? [{ type: 'text', text }] : [])
  if (role === 'system') {
    return ['system/message', {
      turn: slot.turn,
      step: slot.step,
      message: {
        id: newId(),
        role: 'system',
        content: blocks,
        source: { kind: 'system-prompt' },
      },
    }, replaceIntent(plan)]
  }
  if (role === 'assistant' || role === 'developer') {
    // assistant/message cannot cite source events, so an assistant rewrite (and
    // any later restore of it) lands as a developer context note: same position,
    // model-visible, tool pairing untouched.
    return ['developer/message', {
      turn: slot.turn,
      step: slot.step,
      message: {
        id: newId(),
        role: 'developer',
        content: blocks,
        source: { kind: 'context-edit' },
      },
    }, replaceIntent(plan)]
  }
  return ['user/message', {
    id: newId(),
    role: 'user',
    content: blocks,
    source: plan.role === 'user' ? { kind: 'user' } : { kind: 'context-edit' },
  }, replaceIntent(plan)]
}

/**
 * Build the replacement event that stands for one removed range.
 * @param session - live session.
 * @param plan - target facts.
 * @param slot - the open turn/step the batch writes into.
 * @returns one append input.
 */
function buildRemovalInput(session, plan, slot) {
  if (plan.checkpoint === true) throw new EditorFailure('compacted', '这一条是压缩摘要，不能按条删除')
  if (plan.role === 'tool') {
    // A tool result must stay paired with its call, so it is cleared rather than
    // shadowed: dropping the node would leave a tool_call without a result.
    const data = plan.event.data ?? {}
    if (slot.turn !== data.turn || slot.step !== data.step) {
      throw new EditorFailure('tool-closed', '工具输出只能在它所属的那一轮还在进行时改写（其结果与调用必须配对）')
    }
    const next = structuredClone(data)
    next.message.content = [{ type: 'text', text: '（该工具输出已从上下文移除）' }]
    return ['tool/result', next, replaceIntent(plan)]
  }
  const range = removalRange(session, plan)
  const intent = {
    surfaceOp: { op: 'replace', startSeq: range.surfaceStart, endSeq: range.surfaceEnd },
    sourceEventSeqs: range.shadowed,
  }
  if (!settings.placeholder && !settings.keepAttachments) {
    // Nothing is kept: an empty system/message derives no wire message at all.
    return ['system/message', {
      turn: slot.turn,
      step: slot.step,
      message: {
        id: newId(),
        role: 'system',
        content: [],
        source: { kind: 'system-prompt' },
      },
    }, intent]
  }
  const survivors = settings.keepAttachments ? attachmentBlocks(plan.message) : []
  const note = removalNote(plan, survivors.length)
  const content = note === null ? [...survivors] : [{ type: 'text', text: note }, ...survivors]
  if (content.length === 0) {
    return ['system/message', {
      turn: slot.turn,
      step: slot.step,
      message: { id: newId(), role: 'system', content: [], source: { kind: 'system-prompt' } },
    }, intent]
  }
  if (survivors.length > 0) {
    // Attachments may only ride on a user message, and this one carries no user
    // text: the model sees "here was a hole, these files were in it".
    return ['user/message', {
      id: newId(),
      role: 'user',
      content,
      source: { kind: 'context-edit' },
    }, intent]
  }
  return ['developer/message', {
    turn: slot.turn,
    step: slot.step,
    message: {
      id: newId(),
      role: 'developer',
      content,
      source: { kind: 'context-edit' },
    },
  }, intent]
}

/**
 * Image and file blocks carried by one message.
 * @param message - derived message, or null.
 * @returns the attachment blocks, in order.
 */
function attachmentBlocks(message) {
  return (message?.content ?? []).filter(block => block?.type === 'image' || block?.type === 'file')
}

/**
 * Text of one message's text blocks only (attachments are counted separately).
 * @param message - derived message, or null.
 * @returns the joined text.
 */
function textOnly(message) {
  return (message?.content ?? [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * URLs and filesystem paths mentioned by one message.
 * @param text - the message text.
 * @returns distinct entries, bounded by `keepLinksMax`.
 */
function extractLinks(text) {
  if (!settings.keepLinks || settings.keepLinksMax === 0 || text.length === 0) return []
  const found = new Set()
  const patterns = [
    /https?:\/\/[^\s"'<>()（）]+/g,
    /[A-Za-z]:\\[^\s"'<>|]+/g,
    /(?<![\w@.:/-])(?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)+\.[A-Za-z0-9]{1,8}/g,
  ]
  for (const pattern of patterns) {
    for (const match of text.match(pattern) ?? []) {
      const trimmed = match.replace(/[.,;:]+$/, '').slice(0, 80)
      if (trimmed.length > 3) found.add(trimmed)
      if (found.size >= settings.keepLinksMax) break
    }
    if (found.size >= settings.keepLinksMax) break
  }
  return [...found]
}

/**
 * Build the placeholder a removal leaves behind.
 * @param plan - target facts.
 * @returns the note text, bounded by `placeholderMaxChars`.
 */
function removalNote(plan, attachmentCount = 0) {
  if (!settings.placeholder) return null
  const roleLabel = plan.role === 'user'
    ? '用户消息'
    : plan.role === 'assistant'
      ? '助手回复'
      : plan.role === 'tool' ? '工具输出' : plan.role === 'system' ? '系统消息' : '上下文'
  // Deliberately no snippet of the body: quoting it would put the deleted text
  // straight back. Role, size, attachment count and surviving links are enough
  // for the model to understand that a hole was cut here.
  const text = textOnly(plan.message).trim()
  const links = extractLinks(text)
  const parts = [`${roleLabel} · ${text.length} 字`]
  if (attachmentCount > 0) parts.push(`附件 ${attachmentCount}`)
  if (links.length > 0) parts.push(`链接 ${links.length}`)
  let note = `${settings.placeholderText}（${parts.join(' · ')}）`
  if (links.length > 0) note += `；保留：${links.join(' ')}`
  return note.length > settings.placeholderMaxChars
    ? `${note.slice(0, Math.max(1, settings.placeholderMaxChars - 1))}…`
    : note
}

/**
 * Extend a removal through the tool results an assistant message answers, so no
 * provider call is left without its result.
 * @param session - live session.
 * @param plan - target facts.
 * @returns the inclusive range and every shadowed surface node.
 */
function removalRange(session, plan) {
  const nodes = plan.nodes
  const startIdx = plan.index
  let endIdx = startIdx
  if (plan.role === 'assistant' && plan.callIds.length > 0) {
    const answered = new Set(plan.callIds)
    for (let cursor = startIdx + 1; cursor < nodes.length; cursor += 1) {
      const next = session.eventAt(nodes[cursor])
      const message = next === undefined ? null : session.deriveEventMessage(next)
      if (message?.role !== 'tool') break
      if (typeof message.toolCallId === 'string' && answered.has(String(message.toolCallId))) {
        endIdx = cursor
        continue
      }
      break
    }
  }
  return {
    start: startIdx,
    end: endIdx,
    surfaceStart: Number(nodes[startIdx]),
    surfaceEnd: Number(nodes[endIdx]),
    shadowed: nodes.slice(startIdx, endIdx + 1).map(Number),
  }
}

/**
 * Build the replacement intent for one plan.
 * @param plan - target facts.
 * @returns the append surface intent.
 */
function replaceIntent(plan) {
  return {
    surfaceOp: { op: 'replace', startSeq: Number(plan.nodes[plan.index]), endSeq: Number(plan.nodes[plan.index]) },
    sourceEventSeqs: [Number(plan.nodes[plan.index])],
  }
}

/**
 * Flush the session log so the write survives a restart. A refusal here means
 * the stored artifact would be unreadable, so it is reported, never swallowed.
 * @param ctx - plugin context.
 * @param session - live session.
 */
async function flush(ctx, session) {
  try {
    await ctx.sessions.flush(session)
  } catch (error) {
    throw new EditorFailure('flush', `日志落盘被拒绝：${error instanceof Error ? error.message : String(error)}`)
  }
}

// ------------------------------------------------------------------ inputs

/**
 * Read one surface sequence from the payload.
 * @param payload - request body.
 * @param field - field name.
 * @returns the number.
 */
function readSeq(payload, field) {
  const value = payload[field]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new EditorFailure('seq', `${field} must be a non-negative integer`)
  }
  return value
}

/**
 * Read the replacement text from the payload.
 * @param payload - request body.
 * @returns the text.
 */
function readText(payload) {
  const value = payload.text
  if (typeof value !== 'string') throw new EditorFailure('text', 'text must be a string')
  if (value.length > MAX_TEXT_CHARS) throw new EditorFailure('text', `text exceeds ${MAX_TEXT_CHARS} characters`)
  return value
}

/**
 * Render message content as plain text for previews and edits.
 * @param content - message content blocks.
 * @returns joined text.
 */
function blocksText(content) {
  const parts = []
  for (const block of content ?? []) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[图片]')
    else if (block.type === 'file') parts.push(`[文件 ${block.attachment?.name ?? ''}]`.trim())
    else if (block.type === 'tool-call') parts.push(`[工具调用 ${String(block.name)}]`)
  }
  return parts.join('\n').trim()
}

/**
 * Mint a fresh message identity for a replacement copy.
 * @returns a unique id string.
 */
function newId() {
  return `ctx-edit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Test surface: the pure planners and writers the HTTP operations use, exposed
 * so an out-of-process harness can exercise them against a standalone Session
 * without touching any live conversation. Not used by the plugin itself.
 * @internal
 */
export const __test = {
  planFor, commit, commitRemoval, commitRemovals, removalRange, describeNode,
  resolveTarget, seqsOfMessageId, shadowsSeq, injectNote, restoreNode,
  openSlot, buildOpInput, flushPending, pendingCount, submitOp,
  bracketViolations, settings, extractLinks, removalNote,
}
