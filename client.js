/**
 * Client half of the DSH context editor.
 *
 * Four seats:
 *  - `conversation.chat.node` / `user`      — the user bubble plus its buttons
 *  - `conversation.chat.assistant-actions`  — buttons beside one assistant reply
 *  - `conversation.session.header.actions`  — the whole-context panel toggle
 *  - `shell.overlay`                        — the panel itself
 *
 * Every action talks to the Host half, which appends one canonical surface
 * replacement: the model context changes, the transcript and the log do not.
 * The user node re-declares the `conversation.chat.user.before` chain seat and
 * renders its content through the `conversation.chat.user.content` factory, so
 * the bubble keeps the shipped look and only gains one action row.
 */
window.__ModuleLoader__.load({
  id: 'dsh-context-editor',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ROUTE = '/dsh-context-editor'
    const HEADERS = { 'content-type': 'application/json', 'x-dsh-context-editor': '1' }

    const DICT = {
      zh: {
        button: '上下文',
        steer: '插话',
        steerTitle: '执行中插话：插入当前这一轮，或打断当前输出',
        steerHint: '默认「追加」只把话塞进当前这一轮，模型不会停；要它立刻改方向就用「打断」——当前输出会停，随后按你的话继续。',
        steerPlaceholder: '例如：先别写了，改用方案 B；或者：跑完顺手补一个测试。',
        steerAppendAction: '追加到本轮',
        steerInterruptAction: '打断并发送',
        steerAppend: '已追加到当前这一轮',
        steerInterrupt: '已打断当前输出，按你的话继续',
        steerSent: '已发送',
        steerSending: '发送中…',
        title: '上下文编辑器',
        hint: '这里改的是模型下一步真正读到的内容：改写/删除/补写都只追加一条 surface 替换事件，对话记录和日志原样保留，会话照常继续。',
        hintInline: '改写或删除只影响模型上下文，聊天记录不会消失。',
        loading: '读取中…',
        empty: '当前模型上下文为空。',
        stats: (s) => `模型可见 ${s.nodes} 条 · 改写副本 ${s.replacements} 条 · 已移除 ${s.tombstones} 条 · 派生消息 ${s.messages} 条`,
        edit: '编辑',
        remove: '删除',
        confirm: '确认删除',
        restore: '恢复原文',
        save: '保存',
        cancel: '取消',
        copy: '复制',
        copied: '已复制',
        close: '关闭',
        refresh: '刷新',
        injectLabel: '补写一段上下文（追加到末尾，模型下一步就能看到）',
        injectPlaceholder: '例如：补充说明 / 新的约束 / 之前的结论摘要…',
        inject: '补写',
        empty_text: '（空内容：模型不会看到这一条）',
        roles: { system: '系统', user: '用户', assistant: '助手', tool: '工具', context: '上下文', tombstone: '已移除', compaction: '压缩摘要' },
        transcript: '模型将读到的最后几条消息',
        saved: '已提交，模型上下文已更新',
        gone: '已从上下文删除',
        goneSummary: (n) => `已从上下文删除 ${n} 处（点开查看明细）`,
        contextRow: '上下文注入',
        expand: '展开',
        collapse: '收起',
        rewritten: '已在上下文中改写',
        removedText: '已从上下文移除',
        restored: '已恢复原文',
        injected: '已补写到上下文末尾',
        failed: (m) => `操作失败：${m}`,
      },
      en: {
        button: 'Context',
        steer: 'Steer',
        steerTitle: 'Steer a running turn: append to it, or interrupt the current output',
        steerHint: 'Append drops the note into the current turn without stopping it. Interrupt stops the current output and continues with your note.',
        steerPlaceholder: 'e.g. stop there and switch to plan B',
        steerAppendAction: 'Append to this turn',
        steerInterruptAction: 'Interrupt and send',
        steerAppend: 'Appended to the running turn',
        steerInterrupt: 'Interrupted the output; continuing with your note',
        steerSent: 'Sent',
        title: 'Context editor',
        hint: 'Edits apply to what the model reads next: each rewrite, delete or note appends one surface replacement, the transcript and the log stay intact, and the session keeps running.',
        hintInline: 'Rewriting or deleting only changes the model context; the transcript stays.',
        loading: 'Loading…',
        empty: 'The model context is empty.',
        stats: (s) => `${s.nodes} visible · ${s.replacements} rewritten · ${s.tombstones} removed · ${s.messages} derived messages`,
        edit: 'Edit',
        remove: 'Delete',
        confirm: 'Confirm delete',
        restore: 'Restore',
        save: 'Save',
        cancel: 'Cancel',
        copy: 'Copy',
        copied: 'Copied',
        close: 'Close',
        refresh: 'Refresh',
        injectLabel: 'Append a context note (lands at the end, visible to the model next turn)',
        injectPlaceholder: 'e.g. an extra constraint, a correction, a summary…',
        inject: 'Append',
        empty_text: '(empty: the model sees nothing here)',
        roles: { system: 'System', user: 'User', assistant: 'Assistant', tool: 'Tool', context: 'Context', tombstone: 'Removed' },
        transcript: 'Last messages the model will read',
        saved: 'Applied; the model context is updated',
        gone: 'Removed from context',
        goneSummary: (n) => `${n} context entries removed (click to inspect)`,
        contextRow: 'Context injection',
        expand: 'Expand',
        collapse: 'Collapse',
        rewritten: 'Rewritten in the model context',
        removedText: 'Removed from the model context',
        restored: 'Original restored',
        injected: 'Note appended to the context',
        failed: (m) => `Failed: ${m}`,
      },
    }

    const CSS = `
.dsh-ce-backdrop{position:fixed;inset:0;background:color-mix(in srgb, #000 38%, transparent);z-index:2147483000;pointer-events:auto;}
.dsh-ce-card{position:fixed;inset:0;margin:auto;width:min(900px,calc(100vw - 48px));height:fit-content;max-height:min(82vh,860px);
 display:flex;flex-direction:column;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);
 border:1px solid var(--dsw-alias-border-l2);border-radius:14px;box-shadow:0 24px 64px rgba(0,0,0,.32);z-index:2147483001;overflow:hidden;
 pointer-events:auto;
 font:13px/1.55 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;}
.dsh-ce-sheet{width:min(560px,calc(100vw - 64px));max-height:min(70vh,620px);}
.dsh-ce-head{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);}
.dsh-ce-title{font-size:14px;font-weight:600;}
.dsh-ce-spacer{flex:1;}
.dsh-ce-hint{padding:10px 16px;color:var(--dsw-alias-label-secondary);font-size:12px;border-bottom:1px solid var(--dsw-alias-border-l1);}
.dsh-ce-meter{display:flex;gap:12px;flex-wrap:wrap;padding:8px 16px;color:var(--dsw-alias-label-secondary);font-size:12px;
 border-bottom:1px solid var(--dsw-alias-border-l1);}
.dsh-ce-list{overflow:auto;padding:8px 10px 14px;display:flex;flex-direction:column;gap:6px;}
.dsh-ce-row{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:8px 10px;background:var(--dsw-alias-bg-layer-1);}
.dsh-ce-row[data-kind="system"]{border-left:3px solid var(--dsw-alias-brand-primary);}
.dsh-ce-row[data-kind="user"]{border-left:3px solid var(--dsw-alias-state-success-primary);}
.dsh-ce-row[data-kind="assistant"]{border-left:3px solid var(--dsw-alias-brand-primary);}
.dsh-ce-row[data-kind="tool"]{border-left:3px solid var(--dsw-alias-state-warn-primary);}
.dsh-ce-row[data-kind="context"]{border-left:3px solid var(--dsw-alias-state-idle-primary);}
.dsh-ce-row[data-kind="tombstone"]{border-left:3px solid var(--dsw-alias-state-error-primary);opacity:.85;}
.dsh-ce-rowtop{display:flex;align-items:center;gap:8px;}
.dsh-ce-badge{font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);
 color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);}
.dsh-ce-seq{font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-secondary);}
.dsh-ce-chip{font-size:11px;padding:1px 6px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warn-primary);}
.dsh-ce-note{font-size:11px;color:var(--dsw-alias-label-secondary);margin-left:auto;}
.dsh-ce-text{margin:6px 0 0;white-space:pre-wrap;word-break:break-word;max-height:8.5em;overflow:hidden;
 color:var(--dsw-alias-label-primary);font-size:12.5px;}
.dsh-ce-text[data-empty="true"]{color:var(--dsw-alias-state-idle-primary);font-style:italic;}
.dsh-ce-actions{display:flex;gap:6px;margin-top:7px;flex-wrap:wrap;align-items:center;}
.dsh-ce-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);
 color:var(--dsw-alias-label-primary);border-radius:7px;padding:3px 10px;font-size:12px;cursor:pointer;}
.dsh-ce-btn:hover{background:var(--dsw-alias-bg-layer-1);}
.dsh-ce-btn[data-tone="primary"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}
.dsh-ce-btn[data-tone="danger"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);}
.dsh-ce-btn[data-tone="ghost"]{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary);}
.dsh-ce-btn:disabled{opacity:.45;cursor:not-allowed;}
.dsh-ce-editor{width:100%;box-sizing:border-box;margin-top:7px;min-height:88px;resize:vertical;padding:8px 9px;border-radius:8px;
 border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);
 font:12.5px/1.55 inherit;}
.dsh-ce-status{padding:4px 0 0;font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;}
.dsh-ce-status[data-error="true"]{color:var(--dsw-alias-state-error-primary);}
.dsh-ce-status[data-ok="true"]{color:var(--dsw-alias-state-success-primary);}
.dsh-ce-userrow{display:flex;flex-direction:column;align-items:flex-end;gap:6px;width:100%;min-width:0;}
.dsh-ce-bodywrap{display:flex;justify-content:flex-end;width:100%;min-width:0;align-self:stretch;}
.dsh-ce-gone-body{opacity:.55;text-decoration:line-through;text-decoration-thickness:1px;}
.dsh-ce-gone-body *{text-decoration:line-through;}
.dsh-ce-gonechip{font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;
 background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent);
 color:var(--dsw-alias-state-error-primary);border:1px solid var(--dsw-alias-state-error-primary);}
.dsh-ce-ctxrow{display:flex;flex-direction:column;gap:2px;padding:2px 0;}
.dsh-ce-ctxhead{display:flex;align-items:center;gap:6px;padding:0;border:none;background:none;cursor:pointer;
 color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;text-align:left;}
.dsh-ce-ctxhead:hover{color:var(--dsw-alias-label-primary);}
.dsh-ce-caret{width:12px;display:inline-block;color:var(--dsw-alias-label-tertiary);}
.dsh-ce-ctxlabel{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:60vw;}
.dsh-ce-ctxpreview{margin:0 0 0 18px;color:var(--dsw-alias-label-tertiary);font-size:12px;
 overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.dsh-ce-ctxbody{margin-left:18px;}
.dsh-ce-msgtools{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;opacity:.78;transition:opacity 120ms ease;}
.dsh-ce-msgtools:hover{opacity:1;}
.dsh-ce-msgtools[data-tone="inline"]{justify-content:flex-start;margin-top:6px;opacity:.9;}
.dsh-ce-clock{font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;}
.dsh-ce-mini{appearance:none;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);
 border-radius:6px;padding:1px 7px;font-size:11.5px;cursor:pointer;line-height:1.6;}
.dsh-ce-mini:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}
.dsh-ce-mini[data-tone="danger"]:hover{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);}
.dsh-ce-mini[data-tone="primary"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}
.dsh-ce-mini:disabled{opacity:.4;cursor:not-allowed;}
.dsh-ce-inlinebox{margin-top:6px;width:min(560px,100%);text-align:left;}
.dsh-ce-inject{display:flex;flex-direction:column;gap:6px;padding:10px 16px 14px;border-top:1px solid var(--dsw-alias-border-l1);}
.dsh-ce-inject textarea{width:100%;box-sizing:border-box;min-height:56px;resize:vertical;padding:8px 9px;border-radius:8px;
 border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);
 font:12.5px/1.55 inherit;}
.dsh-ce-transcript{padding:8px 16px 14px;border-top:1px solid var(--dsw-alias-border-l1);max-height:150px;overflow:auto;}
.dsh-ce-transcript h4{margin:0 0 6px;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--dsw-alias-label-secondary);}
.dsh-ce-transcript pre{margin:0;font:11.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;color:var(--dsw-alias-label-secondary);}
.dsh-ce-trigger{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;border-radius:7px;cursor:pointer;
 border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;}
.dsh-ce-trigger:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}
.dsh-ce-trigger[data-open="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}
`

    /** Module-level panel state shared by the header button and the overlay. */
    const store = { open: false, sessionId: null, steerOpen: false, steerSession: null, listeners: new Set() }
    /** Locale service handed over by `apply`; used only to pick a dictionary. */
    let localeService

    /**
     * Patch the shared store and notify subscribers.
     * @param patch - fields to replace.
     */
    function patchStore(patch) {
      Object.assign(store, patch)
      for (const listener of Array.from(store.listeners)) listener()
    }

    /** Read the shared store reactively. */
    function useStore() {
      const snapshot = () => ({
        open: store.open,
        sessionId: store.sessionId,
        steerOpen: store.steerOpen,
        steerSession: store.steerSession,
      })
      const [state, setState] = React.useState(snapshot)
      React.useEffect(() => {
        const listener = () => setState(snapshot())
        store.listeners.add(listener)
        return () => { store.listeners.delete(listener) }
      }, [])
      return state
    }

    /** Pick the active dictionary, defaulting to Chinese. */
    function useDict() {
      const [locale, setLocale] = React.useState('zh')
      React.useEffect(() => {
        if (localeService === undefined) return undefined
        const read = () => {
          try {
            const snapshot = localeService.getLocale?.() ?? localeService.getSnapshot?.()
            const id = String(snapshot?.locale ?? snapshot?.id ?? '')
            setLocale(id === '' ? 'zh' : (id.startsWith('zh') ? 'zh' : 'en'))
          } catch { /* keep the previous locale */ }
        }
        read()
        const timer = window.setInterval(read, 5000)
        return () => { window.clearInterval(timer) }
      }, [])
      return DICT[locale] ?? DICT.zh
    }

    /** Marks per session: which transcript entries were removed from context. */
    const marksStore = new Map()
    /** One subscriber set and one poller per session, however many rows read them. */
    const markSubscribers = new Map()
    const markPollers = new Map()

    /**
     * Read the removal marks of one Session and notify its subscribers.
     * @param sessionId - target Session.
     * @returns the hidden entries (empty when unavailable).
     */
    async function refreshMarks(sessionId) {
      if (typeof fetch !== 'function' || sessionId === undefined || sessionId === null) return []
      try {
        const value = await callHost({ op: 'marks', sessionId })
        const hidden = Array.isArray(value?.hidden) ? value.hidden : []
        const key = String(sessionId)
        const previous = marksStore.get(key) ?? []
        marksStore.set(key, hidden)
        const changed = hidden.length !== previous.length
          || hidden.some((item, index) => String(item.seq) !== String(previous[index]?.seq))
        if (changed) {
          for (const listener of Array.from(markSubscribers.get(key) ?? [])) listener(hidden)
        }
        return hidden
      } catch {
        return marksStore.get(String(sessionId)) ?? []
      }
    }

    /**
     * Subscribe to one Session's marks with a single shared poller.
     * @param sessionId - target Session.
     * @returns the current hidden entries.
     */
    function useMarks(sessionId) {
      const key = sessionId === undefined || sessionId === null ? null : String(sessionId)
      const [hidden, setHidden] = React.useState(() => (key === null ? [] : marksStore.get(key) ?? []))
      React.useEffect(() => {
        if (key === null) return undefined
        let set = markSubscribers.get(key)
        if (set === undefined) {
          set = new Set()
          markSubscribers.set(key, set)
        }
        set.add(setHidden)
        if (!markPollers.has(key)) {
          const tick = () => { void refreshMarks(key) }
          tick()
          markPollers.set(key, window.setInterval(tick, 5000))
        }
        return () => {
          set.delete(setHidden)
        }
      }, [key])
      return hidden
    }

    /**
     * Call the Host half.
     * @param payload - operation request.
     * @returns the operation value.
     */
    async function callHost(payload) {
      const response = await fetch(ROUTE, { method: 'POST', headers: HEADERS, body: JSON.stringify(payload) })
      let body
      try {
        body = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (body?.ok !== true) throw new Error(body?.error?.message ?? `HTTP ${response.status}`)
      return body.value
    }

    /** Render a copy control that reports its own success. */
    function CopyButton({ text, t }) {
      const [copied, setCopied] = React.useState(false)
      const copy = () => {
        const done = () => {
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1200)
        }
        try {
          void navigator.clipboard?.writeText(text ?? '').then(done, () => {})
          if (navigator.clipboard === undefined) done()
        } catch { /* clipboard is optional */ }
      }
      return h('button', { type: 'button', className: 'dsh-ce-mini', onClick: copy, title: t.copy },
        copied ? t.copied : t.copy)
    }

    /**
     * Per-message buttons and the inline editor they open.
     * @param props - session, durable message id, dictionary, and row tone.
     */
    function MessageTools(props) {
      const { sessionId, messageId, t, tone = 'user', time, initialText = '', deleted = false } = props
      const [info, setInfo] = React.useState(null)
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [status, setStatus] = React.useState(null)
      const [confirming, setConfirming] = React.useState(false)

      if (sessionId === undefined || messageId === undefined) return null

      // Read the model-side facts once, so the row shows its true state (already
      // deleted, restorable) without the operator pressing anything first.
      React.useEffect(() => {
        if (sessionId === undefined || messageId === undefined) return undefined
        let alive = true
        callHost({ op: 'resolve', sessionId, messageId })
          .then((value) => { if (alive) setInfo(value) })
          .catch(() => {})
        return () => { alive = false }
      }, [sessionId, messageId])

      const fail = (error) => {
        setStatus({ text: t.failed(error instanceof Error ? error.message : String(error)), error: true })
      }

      /** Re-read the model-side truth for this message after every write. */
      const refresh = async () => {
        try {
          setInfo(await callHost({ op: 'resolve', sessionId, messageId }))
        } catch (error) {
          fail(error)
        }
      }

      const openEditor = async () => {
        setBusy(true)
        setConfirming(false)
        setStatus(null)
        try {
          const resolved = await callHost({ op: 'resolve', sessionId, messageId })
          setInfo(resolved)
          if (resolved.editable !== true) {
            setStatus({ text: resolved.note ?? t.failed('该条不可改写'), error: true })
            return
          }
          setDraft(resolved.text ?? '')
          setEditing(true)
        } catch (error) {
          fail(error)
        } finally {
          setBusy(false)
        }
      }

      const save = async () => {
        setBusy(true)
        setStatus(null)
        try {
          await callHost({ op: 'edit', sessionId, messageId, text: draft })
          setEditing(false)
          setStatus({ text: t.rewritten, ok: true })
          await refresh()
        } catch (error) {
          fail(error)
        } finally {
          setBusy(false)
        }
      }

      const remove = async () => {
        if (info?.removable === false) {
          setStatus({ text: info.note ?? t.failed('该条不可删除'), error: true })
          return
        }
        if (confirming === false) {
          setConfirming(true)
          return
        }
        setConfirming(false)
        setBusy(true)
        setStatus(null)
        try {
          await callHost({ op: 'remove', sessionId, messageId })
          setStatus({ text: t.removedText, ok: true })
          await refresh()
        } catch (error) {
          fail(error)
        } finally {
          setBusy(false)
        }
      }

      const restore = async () => {
        setBusy(true)
        setStatus(null)
        try {
          await callHost({ op: 'restore', sessionId, messageId })
          setStatus({ text: t.restored, ok: true })
          await refresh()
        } catch (error) {
          fail(error)
        } finally {
          setBusy(false)
        }
      }

      const clock = typeof time === 'number'
        ? h('span', { className: 'dsh-ce-clock' }, new Date(time).toLocaleTimeString())
        : null
      // Once removed, the row says so and offers only the way back: pressing
      // delete again cannot remove anything more.
      const isGone = deleted === true || (info?.replacement === true && info?.restorable !== true && /^［该上下文已被删除］/.test(String(info?.text ?? '')))
      const chip = isGone
        ? h('span', { className: 'dsh-ce-gonechip' }, t.gone)
        : info?.replacement === true
          ? h('span', { className: 'dsh-ce-chip' }, t.edit)
          : null

      return h('div', { className: 'dsh-ce-msgtools', 'data-tone': tone },
        tone === 'user' ? clock : null,
        tone === 'user' ? h(CopyButton, { text: info?.text ?? initialText, t }) : null,
        chip,
        isGone
          ? ((info === null || info?.restorable === true)
            ? h('button', {
              type: 'button', className: 'dsh-ce-mini', 'data-tone': 'primary', disabled: busy, title: t.restore, onClick: restore,
            }, t.restore)
            : null)
          : [
            h('button', {
              key: 'edit', type: 'button', className: 'dsh-ce-mini', disabled: busy, title: t.edit, onClick: openEditor,
            }, t.edit),
            h('button', {
              key: 'remove', type: 'button', className: 'dsh-ce-mini', 'data-tone': 'danger', disabled: busy, title: t.remove, onClick: remove,
            }, confirming ? t.confirm : t.remove),
          ],
        status === null ? null : h('span', {
          className: 'dsh-ce-status',
          'data-error': status.error === true ? 'true' : undefined,
          'data-ok': status.ok === true ? 'true' : undefined,
        }, status.text),
        editing
          ? h('div', { className: 'dsh-ce-inlinebox' },
            h('textarea', {
              className: 'dsh-ce-editor',
              value: draft,
              spellCheck: false,
              autoFocus: true,
              placeholder: tone === 'user' ? undefined : t.hintInline,
              onChange: event => setDraft(event.target.value),
            }),
            h('div', { className: 'dsh-ce-actions' },
              h('button', { type: 'button', className: 'dsh-ce-btn', 'data-tone': 'primary', disabled: busy, onClick: save }, t.save),
              h('button', { type: 'button', className: 'dsh-ce-btn', onClick: () => setEditing(false) }, t.cancel)))
          : null)
    }

    /**
     * Run one render helper, falling back to null instead of blanking the row.
     * @param operation - render helper call.
     * @returns its element, or null when the helper throws.
     */
    function safely(operation) {
      try {
        return operation()
      } catch (error) {
        try { console.warn('context-editor: render helper failed', error) } catch { /* logging is optional */ }
        return null
      }
    }

    /**
     * Split durable user content into the factory's prepared shape.
     * @param content - message content blocks.
     * @returns text, attachments, and remaining blocks.
     */
    function prepareContent(content) {
      const texts = []
      const attachments = []
      const rest = []
      for (const block of content ?? []) {
        if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text)
        else if (block?.type === 'image' && block.attachment !== undefined) attachments.push({ type: 'image', image: { attachment: block.attachment } })
        else if (block?.type === 'file' && block.attachment !== undefined) attachments.push({ type: 'file', file: block.attachment })
        else rest.push(block)
      }
      return { text: texts.join(''), attachments, rest }
    }

    /**
     * User bubble row: the shipped chain seat and content factory, plus the
     * context editor's own action row.
     * @param props - chat node props.
     */
    function UserNodeRow(props) {
      const t = useDict()
      const node = props?.node
      const data = node?.data ?? {}
      const prepared = React.useMemo(() => prepareContent(data.content), [data.content])
      const content = React.useMemo(() => ({
        text: prepared.text,
        attachments: prepared.attachments,
        extraBlocks: prepared.rest,
        ...(data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }),
      }), [prepared, data.referenceLabels])
      const facts = React.useMemo(() => ({
        ...(data.referenceLabels === undefined ? {} : { sessionLabels: data.referenceLabels }),
        ...(data.skillNames === undefined ? {} : { skillNames: data.skillNames }),
      }), [data.referenceLabels, data.skillNames])

      const label = typeof props?.renderSlotChain === 'function'
        ? safely(() => props.renderSlotChain('conversation.chat.user.before', { source: data.source, kind: node?.kind ?? 'user' }, { fallback: null }))
        : null
      const body = typeof props?.renderFactorySlot === 'function'
        ? safely(() => props.renderFactorySlot('conversation.chat.user.content', {
          content, loadImage: props.loadImage, facts, interactive: true,
        }))
        : null

      const hidden = useMarks(props?.sessionId)
      const mark = hidden.find(item => Number(item.seq) === Number(data.seq))
      const isGone = mark !== undefined

      return h('div', { className: 'dsh-ce-userrow' },
        h(React.Fragment, null, label),
        // This wrapper must span the whole row: the shipped bubble caps itself at
        // `82%` of its container, and a shrink-to-fit wrapper makes that
        // percentage collapse so short messages wrap after one or two glyphs.
        h('div', {
          className: isGone ? 'dsh-ce-bodywrap dsh-ce-gone-body' : 'dsh-ce-bodywrap',
          title: isGone ? t.gone : undefined,
        },
        body ?? h('div', { className: 'dsh-ce-text' }, prepared.text)),
        h(MessageTools, {
          sessionId: props?.sessionId,
          // The node keeps the durable id across rewrites; the Host maps it back.
          messageId: data.messageId,
          time: data.time,
          initialText: prepared.text,
          tone: 'user',
          deleted: isGone,
          t,
        }))
    }

    /**
     * Actions for one finalized assistant message.
     * @param props - slot props carrying the durable message id.
     */
    function AssistantActions(props) {
      const t = useDict()
      const hidden = useMarks(props?.sessionId)
      const messageId = props?.messageId === undefined ? null : String(props.messageId)
      const mark = messageId === null ? undefined : hidden.find(item => item.messageId === messageId)
      return h(React.Fragment, null,
        h(MessageTools, {
          sessionId: props?.sessionId,
          messageId: props?.messageId,
          tone: 'inline',
          deleted: mark !== undefined,
          t,
        }))
    }

    /**
     * Context rows. Deletion notes are folded into ONE summary row: a long
     * conversation can carry dozens of them, and each is a row the operator does
     * not want to read. Genuine injections keep their own compact row.
     * @param props - chat node props for the `context` kind.
     */
    function ContextNodeRow(props) {
      const t = useDict()
      const node = props?.node
      const data = node?.data ?? {}
      const seq = Number(data.seq ?? node?.anchorSeq ?? -1)
      const hidden = useMarks(props?.sessionId)
      const [open, setOpen] = React.useState(false)

      // Stand-in seqs identify the notes this plugin wrote for a removal; several
      // removed entries can share one stand-in when a range was taken at once.
      const notes = []
      const standIns = new Set()
      for (const item of hidden) {
        const standIn = Number(item.standInSeq)
        if (!standIns.has(standIn)) {
          standIns.add(standIn)
          if (typeof item.note === 'string' && item.note.length > 0) notes.push(item.note)
        }
      }
      const isDeletion = standIns.has(seq)
      if (isDeletion) {
        const last = standIns.size === 0 ? -1 : Math.max(...standIns)
        if (seq !== last) return null
        return h('div', { className: 'dsh-ce-ctxrow', 'data-kind': 'gone' },
          h('button', {
            type: 'button',
            className: 'dsh-ce-ctxhead',
            onClick: () => setOpen(value => !value),
          },
          h('span', { className: 'dsh-ce-caret' }, open ? '▾' : '▸'),
          h('span', { className: 'dsh-ce-gonechip' }, t.goneSummary(standIns.size))),
          open
            ? h('div', { className: 'dsh-ce-ctxbody' },
              notes.map((note, index) => h('p', { key: index, className: 'dsh-ce-text' }, note)))
            : null)
      }

      const text = (data.content ?? [])
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('\n')
        .trim()
      const label = data.producer?.label ?? data.source?.kind ?? 'context'
      if (text.length === 0) {
        // Keep the row visible rather than swallowing an injection that carries
        // no text: the shipped renderer would still show its label.
        return h('div', { className: 'dsh-ce-ctxrow', 'data-kind': 'injection' },
          h('div', { className: 'dsh-ce-ctxhead' },
            h('span', { className: 'dsh-ce-caret' }, '·'),
            h('span', { className: 'dsh-ce-ctxlabel' }, `${t.contextRow} · ${label}`)))
      }
      return h('div', { className: 'dsh-ce-ctxrow', 'data-kind': 'injection' },
        h('button', {
          type: 'button',
          className: 'dsh-ce-ctxhead',
          onClick: () => setOpen(value => !value),
        },
        h('span', { className: 'dsh-ce-caret' }, open ? '▾' : '▸'),
        h('span', { className: 'dsh-ce-ctxlabel' }, `${t.contextRow} · ${label}`)),
        open
          ? h('div', { className: 'dsh-ce-ctxbody' }, h('p', { className: 'dsh-ce-text' }, text))
          : h('p', { className: 'dsh-ce-ctxpreview' }, text.length > 96 ? `${text.slice(0, 96)}…` : text))
    }

    /**
     * The header toggle that opens the panel for one Session.
     * @param props - slot props; `sessionId` names the open Session.
     */
    function HeaderTrigger(props) {
      const t = useDict()
      const state = useStore()
      const sessionId = String(props?.sessionId ?? '')
      const active = state.open && state.sessionId === sessionId
      return h(React.Fragment, null,
        h('style', { key: 'css' }, CSS),
        h('button', {
          key: 'button',
          type: 'button',
          className: 'dsh-ce-trigger',
          'data-open': active ? 'true' : undefined,
          title: t.title,
          onClick: () => patchStore({ open: !active, sessionId: active ? state.sessionId : sessionId }),
        }, h('span', { 'aria-hidden': true }, '◧'), t.button))
    }

    /**
     * One surface row in the panel.
     * @param props - row model, dictionary, and mutation callbacks.
     */
    function PanelRow(props) {
      const { row, t, busy, onEdit, onRemove, onRestore } = props
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState(row.text)
      const [confirming, setConfirming] = React.useState(false)
      const roleLabel = t.roles[row.kind] ?? row.kind

      return h('div', { className: 'dsh-ce-row', 'data-kind': row.kind },
        h('div', { className: 'dsh-ce-rowtop' },
          h('span', { className: 'dsh-ce-badge' }, roleLabel),
          h('span', { className: 'dsh-ce-seq' }, `#${row.seq}`),
          row.replacement
            ? h('span', { className: 'dsh-ce-chip' }, row.shadowed.length > 1 ? `改写 · 覆盖 ${row.shadowed.length} 条` : '改写')
            : null,
          row.note === null ? null : h('span', { className: 'dsh-ce-note' }, row.note)),
        editing
          ? h('textarea', {
            className: 'dsh-ce-editor', value: draft, spellCheck: false, autoFocus: true,
            onChange: event => setDraft(event.target.value),
          })
          : h('p', { className: 'dsh-ce-text', 'data-empty': row.text.length === 0 ? 'true' : undefined },
            row.text.length === 0 ? t.empty_text : row.preview),
        h('div', { className: 'dsh-ce-actions' },
          editing
            ? [
              h('button', { key: 'save', type: 'button', className: 'dsh-ce-btn', 'data-tone': 'primary', disabled: busy, onClick: () => { setEditing(false); onEdit(row.seq, draft) } }, t.save),
              h('button', { key: 'cancel', type: 'button', className: 'dsh-ce-btn', onClick: () => setEditing(false) }, t.cancel),
            ]
            : [
              h('button', {
                key: 'edit', type: 'button', className: 'dsh-ce-btn', disabled: busy || !row.editable,
                title: row.editable ? undefined : row.note ?? undefined,
                onClick: () => { setDraft(row.text); setEditing(true); setConfirming(false) },
              }, t.edit),
              h('button', {
                key: 'remove', type: 'button', className: 'dsh-ce-btn', 'data-tone': 'danger',
                disabled: busy || !row.removable,
                onClick: () => {
                  if (row.restorable === false && !confirming) { setConfirming(true); return }
                  setConfirming(false)
                  onRemove(row.seq)
                },
              }, confirming ? t.confirm : t.remove),
              row.restorable
                ? h('button', { key: 'restore', type: 'button', className: 'dsh-ce-btn', disabled: busy, onClick: () => onRestore(row.seq) }, t.restore)
                : null,
            ]))
    }

    /**
     * Composer control that opens the steering sheet.
     * @param props - slot props carrying the open Session.
     */
    function SteerButton(props) {
      const t = useDict()
      const state = useStore()
      const sessionId = String(props?.sessionId ?? '')
      const active = state.steerOpen && state.steerSession === sessionId
      return h(React.Fragment, null,
        h('style', { key: 'css' }, CSS),
        h('button', {
          key: 'button',
          type: 'button',
          className: 'dsh-ce-trigger',
          'data-open': active ? 'true' : undefined,
          title: t.steerTitle,
          onClick: () => patchStore({ steerOpen: !active, steerSession: sessionId }),
        }, h('span', { 'aria-hidden': true }, '⚡'), t.steer))
    }

    /**
     * Steering sheet, mirroring WorkBuddy's two composer behaviours: append to
     * the running turn without stopping it, or interrupt the current output.
     * @param props - dictionary and target Session.
     */
    function SteerSheet(props) {
      const { t, sessionId } = props
      const [text, setText] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [status, setStatus] = React.useState(null)

      const send = async (interrupt) => {
        setBusy(true)
        setStatus(null)
        try {
          const value = await callHost({ op: 'steer', sessionId, text, interrupt })
          setText('')
          setStatus({
            ok: true,
            text: value.interrupted ? t.steerInterrupt : value.wasRunning ? t.steerAppend : t.steerSent,
          })
        } catch (error) {
          setStatus({ text: t.failed(error instanceof Error ? error.message : String(error)), error: true })
        } finally {
          setBusy(false)
        }
      }
      const close = () => patchStore({ steerOpen: false })
      const empty = text.trim().length === 0

      return h(React.Fragment, null,
        h('div', { className: 'dsh-ce-backdrop', onClick: close }),
        h('div', {
          className: 'dsh-ce-card dsh-ce-sheet',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t.steer,
          onKeyDown: event => { if (event.key === 'Escape') close() },
        },
          h('div', { className: 'dsh-ce-head' },
            h('span', { className: 'dsh-ce-title' }, t.steer),
            h('span', { className: 'dsh-ce-seq' }, sessionId),
            h('span', { className: 'dsh-ce-spacer' }),
            h('button', { type: 'button', className: 'dsh-ce-btn', 'data-tone': 'ghost', onClick: close }, t.close)),
          h('div', { className: 'dsh-ce-hint' }, t.steerHint),
          h('textarea', {
            className: 'dsh-ce-editor',
            style: { margin: '10px 16px', width: 'auto' },
            value: text,
            spellCheck: false,
            autoFocus: true,
            placeholder: t.steerPlaceholder,
            onChange: event => setText(event.target.value),
          }),
          h('div', { className: 'dsh-ce-actions', style: { padding: '0 16px 14px' } },
            h('button', {
              type: 'button', className: 'dsh-ce-btn', 'data-tone': 'primary',
              disabled: busy || empty, onClick: () => void send(false),
            }, t.steerAppendAction),
            h('button', {
              type: 'button', className: 'dsh-ce-btn', 'data-tone': 'danger',
              disabled: busy || empty, onClick: () => void send(true),
            }, t.steerInterruptAction)),
          status === null ? null : h('div', {
            className: 'dsh-ce-status',
            'data-ok': status.ok === true ? 'true' : undefined,
            'data-error': status.error === true ? 'true' : undefined,
            style: { padding: '0 16px 12px' },
          }, status.text)))
    }

    /**
     * The floating whole-context panel.
     */
    function Panel() {
      const t = useDict()
      const state = useStore()
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [status, setStatus] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState('')

      const load = React.useCallback(async () => {
        if (!store.open || store.sessionId === null) return
        setBusy(true)
        setError(null)
        try {
          setData(await callHost({ op: 'list', sessionId: store.sessionId }))
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setBusy(false)
        }
      }, [])

      React.useEffect(() => {
        setData(null)
        setStatus(null)
        setError(null)
        void load()
      }, [state.open, state.sessionId, load])

      const mutate = React.useCallback(async (payload, okText) => {
        setBusy(true)
        setError(null)
        try {
          setData(await callHost(payload))
          setStatus(okText)
        } catch (failure) {
          setError(t.failed(failure instanceof Error ? failure.message : String(failure)))
        } finally {
          setBusy(false)
        }
      }, [t])

      const sheet = state.steerOpen
        ? h(SteerSheet, { key: 'steer', t, sessionId: state.steerSession })
        : null
      if (!state.open) return sheet
      const close = () => patchStore({ open: false })
      const rows = data?.rows ?? []

      return h(React.Fragment, null,
        h('style', { key: 'css' }, CSS),
        h('div', { key: 'backdrop', className: 'dsh-ce-backdrop', onClick: close }),
        h('div', {
          key: 'card',
          className: 'dsh-ce-card',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t.title,
          onKeyDown: event => { if (event.key === 'Escape') close() },
        },
          h('div', { className: 'dsh-ce-head' },
            h('span', { className: 'dsh-ce-title' }, t.title),
            h('span', { className: 'dsh-ce-seq' }, String(state.sessionId ?? '')),
            h('span', { className: 'dsh-ce-spacer' }),
            h('button', { type: 'button', className: 'dsh-ce-btn', 'data-tone': 'ghost', disabled: busy, onClick: () => void load() }, t.refresh),
            h('button', { type: 'button', className: 'dsh-ce-btn', 'data-tone': 'ghost', onClick: close }, t.close)),
          h('div', { className: 'dsh-ce-hint' }, t.hint),
          h('div', { className: 'dsh-ce-meter' },
            data === null ? t.loading : t.stats(data.stats),
            error === null ? null : h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, error)),
          h('div', { className: 'dsh-ce-list' },
            rows.length === 0 && data !== null ? h('div', { className: 'dsh-ce-hint' }, t.empty) : null,
            rows.map(row => h(PanelRow, {
              key: String(row.seq),
              row,
              t,
              busy,
              onEdit: (seq, text) => void mutate({ op: 'edit', sessionId: state.sessionId, seq, text }, t.saved),
              onRemove: seq => void mutate({ op: 'remove', sessionId: state.sessionId, seq }, t.saved),
              onRestore: seq => void mutate({ op: 'restore', sessionId: state.sessionId, seq }, t.saved),
            }))),
          h('div', { className: 'dsh-ce-inject' },
            h('span', { className: 'dsh-ce-hint', style: { padding: 0, border: 'none' } }, t.injectLabel),
            h('textarea', {
              value: note,
              spellCheck: false,
              placeholder: t.injectPlaceholder,
              onChange: event => setNote(event.target.value),
            }),
            h('div', { className: 'dsh-ce-actions' },
              h('button', {
                type: 'button',
                className: 'dsh-ce-btn',
                'data-tone': 'primary',
                disabled: busy || note.trim().length === 0,
                onClick: async () => {
                  const accepted = note
                  setNote('')
                  await mutate({ op: 'inject', sessionId: state.sessionId, text: accepted }, t.injected)
                },
              }, t.inject))),
          status === null ? null : h('div', { className: 'dsh-ce-status', 'data-ok': 'true', style: { padding: '0 16px 10px' } }, status),
          data?.transcript?.length
            ? h('div', { className: 'dsh-ce-transcript' },
              h('h4', null, t.transcript),
              h('pre', null, data.transcript.join('\n')))
            : null),
        sheet)
    }

    return {
      inject: ['slots'],
      /** Test seam: lets an out-of-process harness seed the marks cache. */
      __test: {
        setMarks(sessionId, hidden) {
          marksStore.set(String(sessionId), Array.isArray(hidden) ? hidden : [])
        },
        marksOf(sessionId) {
          return marksStore.get(String(sessionId)) ?? []
        },
      },
      /**
       * Register every seat.
       * @param ctx - client context.
       */
      apply(ctx) {
        const slots = ctx.get('slots')
        if (slots === undefined) return
        localeService = ctx.get('locale')
        if (localeService !== undefined && typeof localeService.register === 'function') {
          try {
            localeService.register('context-editor', 'zh', DICT.zh)
            localeService.register('context-editor', 'en', DICT.en)
          } catch { /* the dictionaries are a nicety, not a dependency */ }
        }
        // Each seat registers on its own: a seat the host refuses must not cost
        // the other ones (least of all the panel and the assistant row).
        const seats = [
          {
            id: 'user bubble',
            open: () => slots.inject('conversation.chat.node', () => slots.register({
              name: 'conversation.chat.node',
              key: 'user',
              children: { 'conversation.chat.user.before': { kind: 'chain', scope: 'session' } },
            }, UserNodeRow)),
          },
          {
            id: 'context rows',
            open: () => slots.inject('conversation.chat.node', () => slots.register({
              name: 'conversation.chat.node',
              key: 'context',
            }, ContextNodeRow)),
          },
          {
            id: 'assistant actions',
            open: () => slots.inject('conversation.chat.assistant-actions', () => slots.register({
              name: 'conversation.chat.assistant-actions',
              id: 'context-editor',
              order: 20,
              label: '上下文',
            }, AssistantActions)),
          },
          {
            id: 'composer steer',
            open: () => slots.inject('conversation.input.right', () => slots.register({
              name: 'conversation.input.right',
              id: 'context-editor-steer',
              order: 40,
              label: '插话',
            }, SteerButton)),
          },
          {
            id: 'header toggle',
            open: () => slots.inject('conversation.session.header.actions', () => slots.register({
              name: 'conversation.session.header.actions',
              id: 'context-editor',
              order: 30,
              label: '上下文',
            }, HeaderTrigger)),
          },
          {
            id: 'panel overlay',
            open: () => slots.inject('shell.overlay', () => slots.register({
              name: 'shell.overlay',
              id: 'context-editor-panel',
              order: 900,
              label: '上下文编辑器',
            }, Panel)),
          },
        ]
        for (const seat of seats) {
          try {
            ctx.effect(seat.open)
          } catch (error) {
            try { console.error(`context-editor: seat "${seat.id}" failed`, error) } catch { /* logging is optional */ }
          }
        }
      },
    }
  },
})
