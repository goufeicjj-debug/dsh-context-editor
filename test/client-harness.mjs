/**
 * Client-half harness with a fake React and a fake Host.
 *
 * Covers the behaviours the operator asked for:
 *  - one delete press removes the row's actions (no repeat pressing),
 *  - removed rows are struck through instead of silently disappearing,
 *  - every deletion note collapses into ONE context row.
 */
import fs from 'node:fs'

const captured = []
globalThis.window = {
  __ModuleLoader__: { load: (entry) => captured.push(entry) },
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: () => 0,
}

const results = []
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`)
}

// --- minimal React -------------------------------------------------------
const Fragment = Symbol('Fragment')
function createElement(type, props, ...children) {
  const flat = children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false)
  return { type, props: { ...(props ?? {}), children: flat } }
}
const react = {
  createElement,
  Fragment,
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef: (initial) => ({ current: initial }),
}

// --- fake Host -----------------------------------------------------------
let marks = []
let resolveValue = {
  seq: 3, text: 'hello', role: 'user', editable: true, removable: true, restorable: false,
  replacement: false, shadowed: [], note: null,
}
globalThis.fetch = async (url, init) => {
  const payload = JSON.parse(init?.body ?? '{}')
  let value = {}
  if (payload.op === 'marks') value = { hidden: marks, pending: 0, placeholder: true }
  else if (payload.op === 'resolve') value = { ...resolveValue, seq: payload.seq ?? resolveValue.seq }
  else if (payload.op === 'remove') {
    marks = [{ seq: resolveValue.seq, messageId: payload.messageId, standInSeq: 99, note: '[该上下文已被删除]（用户消息 · 5 字）' }]
    value = { applied: true, pending: 0, surface: { rows: [], stats: {} } }
  } else value = { applied: true, pending: 0, surface: { rows: [], stats: {} } }
  return { ok: true, json: async () => ({ ok: true, value }) }
}

await import(new URL('../client.js', import.meta.url).href)

check('module registered through __ModuleLoader__', captured.length === 1, `entries=${captured.length}`)
const entry = captured[0]
const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
check('module id matches the package name', entry.id === manifest.name, `${entry.id} vs ${manifest.name}`)

const registrations = []
const slots = {
  inject: (_name, callback) => { callback(); return () => {} },
  register: (options, component) => { registrations.push({ options, component }); return () => {} },
  registerFactory: () => () => {},
}
const ctx = { get: (name) => (name === 'slots' ? slots : undefined), effect: (cb) => { cb(); return () => {} } }
const plugin = entry.factory((name) => {
  if (name === 'react') return react
  throw new Error(`unexpected require: ${name}`)
})
plugin.apply(ctx)

const names = registrations.map(item => (item.options.key === undefined
  ? `${item.options.name}#${item.options.id ?? ''}`
  : `${item.options.name}@${item.options.key}`))
console.log(`      seats: ${names.join(', ')}`)

const seat = (matcher) => registrations.find(item => matcher(item.options))
const userSeat = seat(o => o.name === 'conversation.chat.node' && o.key === 'user')
const contextSeat = seat(o => o.name === 'conversation.chat.node' && o.key === 'context')
const assistantSeat = seat(o => o.name === 'conversation.chat.assistant-actions')

check('user bubble seat registered', userSeat !== undefined)
check('context row seat registered', contextSeat !== undefined)
check('assistant action seat registered', assistantSeat !== undefined)

/** Invoke a function component, expanding nested function children a few levels. */
function render(element, depth = 14) {
  let current = element
  for (let step = 0; step < depth; step += 1) {
    if (current === null || current === undefined) return current
    if (typeof current.type === 'function') current = current.type(current.props)
    else return current
  }
  return current
}

/**
 * Collect every visible string inside one rendered tree, expanding function
 * components and arrays. The tree shape differs per row, so tests assert on the
 * collected text instead of on a hand-traced path.
 * @param element - element or component element.
 * @param depth - remaining expansion budget.
 * @returns the strings found.
 */
function stringsOf(element, depth = 14) {
  if (element === null || element === undefined || element === false) return []
  if (typeof element === 'string') return [element]
  if (typeof element === 'number') return [String(element)]
  if (Array.isArray(element)) return depth <= 0 ? [] : element.flatMap(child => stringsOf(child, depth - 1))
  if (typeof element.type === 'function' && depth > 0) {
    try {
      return stringsOf(element.type(element.props), depth - 1)
    } catch {
      return []
    }
  }
  if (typeof element.type === 'symbol' && depth > 0) return stringsOf(element.props?.children, depth - 1)
  return stringsOf(element.props?.children, depth - 1)
}

// --- 1. not deleted: the press is offered --------------------------------
plugin.__test.setMarks('s1', [])
const fresh = stringsOf(assistantSeat.component({ sessionId: 's1', messageId: 'm1' }))
console.log(`      fresh row: ${fresh.join(' / ')}`)
check('fresh assistant row offers edit and delete', fresh.includes('编辑') && fresh.includes('删除'), fresh.join('/'))

// --- 2. already deleted: no delete button, restore offered ---------------
resolveValue = { ...resolveValue, replacement: true, restorable: true, text: '[该上下文已被删除]（用户消息 · 5 字）' }
plugin.__test.setMarks('s1', [{ seq: 3, messageId: 'm1', standInSeq: 99, note: '[该上下文已被删除]（用户消息 · 5 字）' }])
const gone = stringsOf(assistantSeat.component({ sessionId: 's1', messageId: 'm1' }))
console.log(`      deleted row: ${gone.join(' / ')}`)
check('deleted row drops the delete button', !gone.includes('删除') && !gone.includes('确认删除'), gone.join('/'))
check('deleted row offers restore', gone.includes('恢复原文'), gone.join('/'))
check('deleted row is labelled as removed', gone.includes('已从上下文删除'), gone.join('/'))

// --- 3. removed user row is struck through -------------------------------
const userTree = render(userSeat.component({
  sessionId: 's1',
  node: { kind: 'user', anchorSeq: 3, data: {
    kind: 'user', messageId: 'm1', seq: 3, time: 1, content: [{ type: 'text', text: 'hello' }],
    source: { kind: 'user' },
  } },
  loadImage: () => {}, forkAt: () => {}, openFile: () => {},
  renderFactorySlot: () => ({ type: 'factory', props: {} }),
  renderSlotChain: () => null,
}))
const body = userTree?.props?.children?.find(child => String(child?.props?.className ?? '').includes('dsh-ce-bodywrap'))
check('user body sits in a full-width wrapper', body !== undefined,
  userTree?.props?.children?.map(child => child?.props?.className ?? '-').join(','))
check('removed user row carries the strike-through class',
  String(body?.props?.className ?? '').includes('dsh-ce-gone-body'), body?.props?.className)
check('the wrapper spans the row so short bubbles do not wrap',
  String(userTree?.props?.className ?? '').includes('dsh-ce-userrow'), userTree?.props?.className)

// --- 4. many deletion notes collapse into ONE row ------------------------
const noteSeqs = [3, 4, 5]
plugin.__test.setMarks('s1', noteSeqs.map((seq, index) => ({
  seq, messageId: `m-${seq}`, standInSeq: 200 + index, note: `[该上下文已被删除]（用户消息 · ${seq} 字）`,
})))
const renderedRows = noteSeqs.map((seq, index) => render(contextSeat.component({
  sessionId: 's1',
  node: { kind: 'context', anchorSeq: 200 + index, data: {
    kind: 'context', seq: 200 + index, time: 1,
    content: [{ type: 'text', text: '[该上下文已被删除]（用户消息）' }],
    source: { kind: 'context-edit' },
  } },
})))
const visible = renderedRows.filter(row => row !== null)
check('only one of three deletion notes renders', visible.length === 1, `${visible.length} of ${renderedRows.length}`)
const summaryText = stringsOf(visible[0]).join(' ')
check('the surviving row summarises the count', summaryText.includes('3'), summaryText)
check('the last note is the one that survives', renderedRows.at(-1) !== null,
  renderedRows.map(row => (row === null ? 'hidden' : 'shown')).join(','))

// --- 5. a genuine injection still renders on its own ---------------------
const injection = render(contextSeat.component({
  sessionId: 's1',
  node: { kind: 'context', anchorSeq: 7, data: {
    kind: 'context', seq: 7, time: 1,
    content: [{ type: 'text', text: 'skill catalogue loaded' }],
    source: { kind: 'skill-invocation', name: 'dsh-doc' },
    producer: { role: 'inject', label: 'dsh-doc' },
  } },
}))
check('genuine injections keep their own row', injection !== null, injection?.props?.['data-kind'])
const injectionLabel = stringsOf(injection).join(' ')
check('genuine injection shows its producer', injectionLabel.includes('dsh-doc'), injectionLabel)

const failedChecks = results.filter(result => !result.ok)
console.log(`\n${results.length - failedChecks.length}/${results.length} checks passed`)
process.exit(failedChecks.length === 0 ? 0 : 1)
