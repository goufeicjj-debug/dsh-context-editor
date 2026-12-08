/**
 * Client-half smoke test with a minimal React stand-in.
 *
 * The bundle client module registers React components through
 * `window.__ModuleLoader__`; this harness captures them, checks that `apply`
 * registers all four seats, and then CALLS the two per-message components with
 * realistic props so a typo in the render path fails here instead of blanking a
 * chat row in the browser.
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

await import(new URL('../client.js', import.meta.url).href)

check('module registered through __ModuleLoader__', captured.length === 1, `entries=${captured.length}`)
const entry = captured[0]
const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
check('module id matches the package name', entry.id === manifest.name, `${entry.id} vs ${manifest.name}`)

const registrations = []
const slots = {
  inject: (_name, callback) => { callback(); return () => {} },
  register: (options, component) => {
    registrations.push({ options, component })
    return () => {}
  },
  registerFactory: () => () => {},
}
const ctx = {
  get: (name) => (name === 'slots' ? slots : undefined),
  effect: (callback) => { callback(); return () => {} },
}

const plugin = entry.factory((name) => {
  if (name === 'react') return react
  throw new Error(`unexpected require: ${name}`)
})
check('factory returns an inject declaration', Array.isArray(plugin.inject) && plugin.inject.includes('slots'), JSON.stringify(plugin.inject))

plugin.apply(ctx)

const names = registrations.map(item => item.options.key === undefined
  ? `${item.options.name}#${item.options.id ?? ''}`
  : `${item.options.name}@${item.options.key}`)
console.log(`      seats: ${names.join(', ')}`)

function seat(matcher) {
  return registrations.find(item => matcher(item.options))
}
const userSeat = seat(options => options.name === 'conversation.chat.node' && options.key === 'user')
const assistantSeat = seat(options => options.name === 'conversation.chat.assistant-actions')
const headerSeat = seat(options => options.name === 'conversation.session.header.actions')
const overlaySeat = seat(options => options.name === 'shell.overlay')

check('user bubble seat registered', userSeat !== undefined)
check('user seat re-declares the source chain', JSON.stringify(userSeat?.options.children) === '{"conversation.chat.user.before":{"kind":"chain","scope":"session"}}', JSON.stringify(userSeat?.options.children))
check('assistant action seat registered', assistantSeat !== undefined)
check('header toggle seat registered', headerSeat !== undefined)
check('panel overlay seat registered', overlaySeat !== undefined)

// --- render the per-message components -----------------------------------
const calls = []
function renderUserRow() {
  return userSeat.component({
    sessionId: 'session-test',
    node: {
      kind: 'user',
      anchorSeq: 3,
      data: {
        kind: 'user',
        messageId: 'message-test',
        seq: 3,
        time: 1_700_000_000_000,
        content: [{ type: 'text', text: '你好' }],
        source: { kind: 'user' },
        referenceLabels: ['会话 A'],
        skillNames: ['dsh-doc'],
      },
    },
    loadImage: () => {},
    forkAt: () => {},
    openFile: () => {},
    renderFactorySlot: (name, props) => { calls.push({ kind: 'factory', name, props }); return { type: 'factory', props } },
    renderSlotChain: (name, props, options) => { calls.push({ kind: 'chain', name, props, options }); return null },
  })
}

let userTree
let userError
try { userTree = renderUserRow() } catch (error) { userError = error }
check('user row renders', userError === undefined, userError?.message)
const factoryCall = calls.find(call => call.kind === 'factory')
const chainCall = calls.find(call => call.kind === 'chain')
check('content goes through the shipped factory seat', factoryCall?.name === 'conversation.chat.user.content', factoryCall?.name)
check('factory receives prepared content', factoryCall?.props?.content?.text === '你好' && factoryCall?.props?.content?.referenceLabels?.[0] === '会话 A', JSON.stringify(factoryCall?.props?.content))
check('factory receives skill facts', factoryCall?.props?.facts?.skillNames?.[0] === 'dsh-doc', JSON.stringify(factoryCall?.props?.facts))
check('factory is interactive', factoryCall?.props?.interactive === true)
check('source chain seat rendered above the bubble', chainCall?.name === 'conversation.chat.user.before' && chainCall?.props?.kind === 'user', JSON.stringify(chainCall?.props))
check('row keeps the shipped flex layout class', userTree?.props?.className === 'dsh-ce-userrow', userTree?.props?.className)

// A real React renderer invokes function components; the harness has to do it
// by hand so the assertions see the markup, not a component reference.
function render(element, depth = 3) {
  let current = element
  for (let step = 0; step < depth; step += 1) {
    if (current === null || current === undefined) return current
    if (typeof current.type === 'function') current = current.type(current.props)
    else return current
  }
  return current
}

/** Read the visible label of one child of an actions row. */
function labelOf(child) {
  if (child === null || child === undefined) return null
  const node = typeof child.type === 'function' ? render(child, 1) : child
  if (typeof node?.props?.children === 'string') return node.props.children
  if (typeof node?.props?.title === 'string') return node.props.title
  return null
}

const children = userTree?.props?.children ?? []
const toolsRef = children.find(child => typeof child?.type === 'function'
  && render(child)?.props?.className === 'dsh-ce-msgtools')
check('action row sits under the bubble', toolsRef !== undefined)
const tools = render(toolsRef)
const labels = (tools?.props?.children ?? []).map(labelOf).filter(Boolean)
console.log(`      user row controls: ${labels.join(' / ')}`)
check('user row exposes edit / delete / copy', labels.includes('编辑') && labels.includes('删除') && labels.includes('复制'), labels.join('/'))
const copyControl = (tools?.props?.children ?? []).find(child => child?.props?.t !== undefined && typeof child.props.text === 'string')
check('user copy has source text before the Host resolves', copyControl?.props?.text === '你好', JSON.stringify(copyControl?.props?.text))

let assistantTree
let assistantError
try {
  assistantTree = render(assistantSeat.component({ sessionId: 'session-test', messageId: 'message-assistant' }))
} catch (error) { assistantError = error }
check('assistant action row renders', assistantError === undefined, assistantError?.message)
const assistantLabels = (assistantTree?.props?.children ?? []).map(labelOf).filter(Boolean)
console.log(`      assistant row controls: ${assistantLabels.join(' / ')}`)
check('assistant row exposes edit / delete', assistantLabels.includes('编辑') && assistantLabels.includes('删除'), assistantLabels.join('/'))

let headerError
try { headerSeat.component({ sessionId: 'session-test' }) } catch (error) { headerError = error }
check('header toggle renders', headerError === undefined, headerError?.message)
let overlayClosed
try { overlayClosed = overlaySeat.component({}) } catch (error) { overlayClosed = error }
check('panel stays closed without a click', overlayClosed === null)

// --- a missing target must not throw ------------------------------------
let degraded
try {
  degraded = render(assistantSeat.component({ sessionId: 'session-test' }))
} catch (error) { degraded = error }
check('assistant row degrades without a message id', degraded === null, String(degraded))

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
