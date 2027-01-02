import { basename } from 'node:path'
import { For, Index, Show, createEffect, createMemo, createSignal, onMount, onCleanup } from 'solid-js'
import { useRenderer, useTerminalDimensions } from '@opentui/solid'
import { SyntaxStyle, type ScrollAcceleration, type ScrollBoxRenderable, type TextareaRenderable } from '@opentui/core'
import { oneLine, short } from './history'
import { labels } from './rpc'
import { localTime, type Quota } from './quota'
import { isCancelledToolStatus, messagePhotos, type Session, type Message, type ThinkingDisplay, type ThoughtPart, type ToolDisplay } from './session'
import type { Photo } from './images'

export const bg = '#0a0a0a', panel = '#161616', soft = '#212121', fg = '#ededed', dim = '#929292'
export const gold = '#efb684', mint = '#84dab4', red = '#fa8b88'
export const accent = { codex: '#84dab4', agy: '#c5a2ff', opencode: '#83aaff' }

export function defaultScrollSpeed() {
  const raw = Number(process.env.AGENT_DECK_SCROLL_SPEED)
  return Number.isFinite(raw) && raw >= 1 ? Math.min(10, Math.round(raw)) : 3
}

export function wheelScroll(step = defaultScrollSpeed()): ScrollAcceleration {
  return { tick: () => step, reset() {} }
}

export type ToolCategory = 'Ran' | 'Edited' | 'Read' | 'Tool'

const SHELL_PREFIX = /^(?:\$\s+|(?:Run|Bash|Shell)\s+|(?:cd|echo|rm|ls|ps|git|python3?|bun|npm|npx|curl|wget|set|cat|grep|rg|find|mkdir|cp|mv|chmod|chown|stat|diff|cmp|sed|awk|head|tail|wc|sort|uniq|tar|unzip|stow|chezmoi|systemctl|pgrep|pkill|gh|codex|agy|opencode|docker|timeout|env|export|which|test)\b)/i

export function classifyTool(m: Message): { category: ToolCategory; label: string } {
  const raw = oneLine(m.text || '工具')
  const editMatch = /^(?:File|Edit|Write|Patch|Create|Update|Delete)\s+(.+)$/i.exec(raw)
  if (editMatch) {
    const target = editMatch[1].trim()
    const clean = target.split(/\s+/)[0]
    return { category: 'Edited', label: clean.includes('/') ? basename(clean) : target }
  }
  if (SHELL_PREFIX.test(raw) || raw.includes(' && ') || raw.includes(' | ')) {
    const cmd = raw.replace(/^\$\s+/, '').replace(/^(?:Run|Bash|Shell)\s+/i, '')
    return { category: 'Ran', label: cmd }
  }
  const readMatch = /^(?:Read|Search|Glob|List|View|Inspect)\s+(.+)$/i.exec(raw)
  if (readMatch) {
    const target = readMatch[1].trim()
    const clean = target.split(/\s+/)[0]
    return { category: 'Read', label: clean.includes('/') ? basename(clean) : target }
  }
  return { category: 'Tool', label: raw }
}

export function formatDuration(ms: number): string {
  if (!ms || ms < 100) return ''
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return secs ? `${mins}m ${secs}s` : `${mins}m`
}

function encodeMarkdownUrl(url: string, encodeSpaces: boolean): string {
  const pattern = encodeSpaces ? /[^\x21-\x7e]/gu : /[^\x20-\x7e]/gu
  return url.replace(pattern, ch => {
    try { return encodeURIComponent(ch) } catch { return ch }
  })
}

// Percent-encode non-ASCII characters (and spaces in file:// URIs) inside Markdown link
// destinations so OSC 8 hyperlinks stay RFC 3986 valid in strict terminals like Kitty.
export function normalizeMarkdownLinks(text: string): string {
  if (!text || !text.includes('](') || !/(?:file|https?):\/\//i.test(text)) return text
  const len = text.length
  let out = ''
  let i = 0
  let atLineStart = true
  let fenceChar = ''
  let fenceLen = 0

  while (i < len) {
    if (atLineStart) {
      const lineEnd = text.indexOf('\n', i)
      const end = lineEnd < 0 ? len : lineEnd
      const line = text.slice(i, end)
      if (fenceChar) {
        const close = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*\\r?$`)
        if (close.test(line)) { fenceChar = ''; fenceLen = 0 }
        out += text.slice(i, lineEnd < 0 ? len : lineEnd + 1)
        i = lineEnd < 0 ? len : lineEnd + 1
        continue
      }
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
        fenceChar = open[1][0]
        fenceLen = open[1].length
        out += text.slice(i, lineEnd < 0 ? len : lineEnd + 1)
        i = lineEnd < 0 ? len : lineEnd + 1
        continue
      }
      atLineStart = false
    }

    const ch = text[i]
    if (ch === '\n') {
      out += '\n'
      i++
      atLineStart = true
      continue
    }
    if (ch === '\\' && i + 1 < len && text[i + 1] !== '\n') {
      out += text.slice(i, i + 2)
      i += 2
      continue
    }
    if (ch === '`') {
      let ticks = 1
      while (i + ticks < len && text[i + ticks] === '`') ticks++
      let search = i + ticks
      let close = -1
      while (search < len) {
        const next = text.indexOf('`', search)
        if (next < 0) break
        let run = 1
        while (next + run < len && text[next + run] === '`') run++
        if (run === ticks) { close = next + run; break }
        search = next + run
      }
      if (close > 0) {
        const span = text.slice(i, close)
        out += span
        atLineStart = span.endsWith('\n')
        i = close
      } else {
        out += text.slice(i, i + ticks)
        i += ticks
      }
      continue
    }
    if (ch === ']' && text[i + 1] === '(') {
      let j = i + 2
      while (j < len && (text[j] === ' ' || text[j] === '\t')) j++
      const lead = text.slice(i + 2, j)
      if (text[j] === '<') {
        let k = j + 1
        while (k < len && text[k] !== '>' && text[k] !== '\n' && text[k] !== '\r') {
          if (text[k] === '\\' && k + 1 < len && text[k + 1] !== '\n') k += 2
          else k++
        }
        if (k < len && text[k] === '>') {
          const rawUrl = text.slice(j + 1, k)
          if (/^(?:file|https?):\/\//i.test(rawUrl)) {
            out += `](${lead}<${encodeMarkdownUrl(rawUrl, true)}>`
            i = k + 1
            continue
          }
        }
      } else if (/^(?:file|https?):\/\//i.test(text.slice(j, j + 8))) {
        let k = j
        let depth = 1
        while (k < len && text[k] !== '\n' && text[k] !== '\r') {
          if (text[k] === '\\' && k + 1 < len && text[k + 1] !== '\n') { k += 2; continue }
          if (text[k] === '(') depth++
          else if (text[k] === ')') {
            depth--
            if (depth === 0) break
          }
          k++
        }
        if (depth === 0 && text[k] === ')') {
          const inner = text.slice(j, k)
          const titleMatch = /^([\s\S]+?)([ \t]+(?:"[^"]*"|'[^']*')[ \t]*)$/.exec(inner)
          const rawUrl = titleMatch ? titleMatch[1] : inner.trimEnd()
          const tail = titleMatch ? titleMatch[2] : inner.slice(rawUrl.length)
          const isFile = /^file:\/\//i.test(rawUrl)
          if (isFile || !/[ \t]/.test(rawUrl)) {
            out += `](${lead}${encodeMarkdownUrl(rawUrl, isFile)}${tail})`
            i = k + 1
            continue
          }
        }
      }
      out += ']('
      i += 2
      continue
    }

    out += ch
    i++
  }
  return out
}

export function summarizeTools(items: Message[]): { category: ToolCategory; count: number; headline: string; preview: string }[] {
  const buckets = new Map<ToolCategory, string[]>()
  for (const m of items) {
    const { category, label } = classifyTool(m)
    const list = buckets.get(category) ?? []
    list.push(label)
    buckets.set(category, list)
  }
  const order: ToolCategory[] = ['Ran', 'Edited', 'Read', 'Tool']
  const out: { category: ToolCategory; count: number; headline: string; preview: string }[] = []
  for (const cat of order) {
    const list = buckets.get(cat)
    if (!list?.length) continue
    const n = list.length
    const headline = cat === 'Ran' ? (n === 1 ? 'Ran' : `Ran ${n} commands`)
      : cat === 'Edited' ? (n === 1 ? 'Edited 1 file' : `Edited ${n} files`)
      : cat === 'Read' ? (n === 1 ? 'Read 1 item' : `Read ${n} items`)
      : (n === 1 ? 'Tool' : `${n} tools`)
    const uniq = [...new Set(list)]
    const rawPreview = cat === 'Edited' || cat === 'Read'
      ? uniq.slice(0, 3).join(', ') + (uniq.length > 3 ? ` +${uniq.length - 3}` : '')
      : (n > 1 ? `+${n - 1} · ` : '') + list.at(-1)!
    const preview = rawPreview.slice(0, 96) + (rawPreview.length > 96 ? '…' : '')
    out.push({ category: cat, count: n, headline, preview })
  }
  return out
}

function isCollapsibleToolStatus(status?: string): boolean {
  return status === 'completed' || isCancelledToolStatus(status)
}

function ToolRow(props: { message: Message; expandKey: string; expanded: Record<string, boolean>; onToggle: (key: string) => void; indent?: number }) {
  const m = props.message
  const open = () => !!props.expanded[props.expandKey]
  const info = createMemo(() => classifyTool(m))
  const cancelled = () => isCancelledToolStatus(m.status)
  const dotColor = () => m.status === 'failed' ? red : m.status === 'completed' ? mint : cancelled() ? dim : gold
  const verbColor = () => m.status === 'failed' ? red : cancelled() ? dim : gold
  return <box flexShrink={0} paddingLeft={props.indent ?? 1} paddingRight={1}>
    <box onMouseDown={e => { e.preventDefault(); e.stopPropagation(); props.onToggle(props.expandKey) }}>
      <text selectable={false} fg={dim} wrapMode="word">
        <span style={{ fg: dotColor() }}>{cancelled() ? '○ ' : '● '}</span>
        <span style={{ fg: verbColor() }}><b>{info().category}</b></span>
        {` (${info().label.slice(0, open() ? 400 : 100)})`}
        {m.status === 'failed' ? <span style={{ fg: red }}>{' failed'}</span> : cancelled() ? <span style={{ fg: dim }}>{' cancelled'}</span> : ''}
        {m.detail ? <span style={{ fg: dim }}>{open() ? ' ▾' : ' ▸'}</span> : ''}
      </text>
    </box>
    <Show when={open()}>
      <box marginLeft={2} marginY={1} paddingX={2} paddingY={1} backgroundColor={panel} border={['left']} borderColor={m.status === 'failed' ? red : soft}>
        <text fg={fg} wrapMode="word">{m.text.slice(0, 2000)}</text>
        <Show when={m.detail}><text fg={dim} marginTop={1} wrapMode="word">{m.detail!.slice(0, 4000)}</text></Show>
      </box>
    </Show>
  </box>
}

function ToolGroup(props: { items: { index: number; message: Message }[]; groupKey: string; expanded: Record<string, boolean>; onToggle: (key: string) => void; mode: ToolDisplay }) {
  const open = () => !!props.expanded[props.groupKey]
  const completed = createMemo(() => props.items.filter(x => isCollapsibleToolStatus(x.message.status)))
  const special = createMemo(() => props.items.filter(x => !isCollapsibleToolStatus(x.message.status)))
  const summaries = createMemo(() => summarizeTools(completed().map(x => x.message)))

  return <box flexShrink={0}>
    <Show when={props.mode === 'hide'}>
      <For each={special()}>{x => <box id={'message-' + x.index}><ToolRow message={x.message} expandKey={`tool:${x.message.id ?? x.index}`} expanded={props.expanded} onToggle={props.onToggle} /></box>}</For>
    </Show>
    <Show when={props.mode === 'compact'}>
      <Show when={!open()} fallback={
        <box flexShrink={0}>
          <box paddingLeft={1} onMouseDown={e => { e.preventDefault(); e.stopPropagation(); props.onToggle(props.groupKey) }}>
            <text selectable={false} fg={dim}>{`▾ 收起 ${props.items.length} 项工具调用`}</text>
          </box>
          <For each={props.items}>{x => <box id={'message-' + x.index}><ToolRow message={x.message} expandKey={`tool:${x.message.id ?? x.index}`} expanded={props.expanded} onToggle={props.onToggle} indent={2} /></box>}</For>
        </box>
      }>
        <For each={summaries()}>{row =>
          <box paddingLeft={1} paddingRight={1} onMouseDown={e => { e.preventDefault(); e.stopPropagation(); props.onToggle(props.groupKey) }}>
            <text selectable={false} fg={dim} wrapMode="word">
              <span style={{ fg: mint }}>{'● '}</span>
              <span style={{ fg: gold }}><b>{row.headline}</b></span>
              {` (${row.preview})`}
              <span style={{ fg: dim }}>{' ▸'}</span>
            </text>
          </box>
        }</For>
        <For each={special()}>{x => <box id={'message-' + x.index}><ToolRow message={x.message} expandKey={`tool:${x.message.id ?? x.index}`} expanded={props.expanded} onToggle={props.onToggle} /></box>}</For>
      </Show>
    </Show>
  </box>
}

function ThinkingBlock(props: { thoughts?: ThoughtPart[]; expandKey: string; expanded: Record<string, boolean>; onToggle: (key: string, defaultOpen: boolean) => void; mode: ThinkingDisplay; summaryOnly: boolean; color: string; active: boolean }) {
  const fullText = createMemo(() => props.thoughts?.map(p => p.text.trimEnd()).filter(Boolean).join('\n') ?? '')
  const totalMs = createMemo(() => (props.thoughts ?? []).reduce((sum, p) => sum + (p.durationMs ?? 0), 0))
  const isOpen = () => props.expanded[props.expandKey] ?? (props.mode === 'full')
  const label = () => props.summaryOnly ? '思考摘要' : '思考'
  const dur = () => formatDuration(totalMs())
  const preview = createMemo(() => oneLine(fullText()).slice(0, 110))

  return <Show when={props.mode !== 'off' && fullText()}>
    <box flexShrink={0} paddingLeft={1} paddingRight={1} marginTop={0}>
      <box onMouseDown={e => { e.preventDefault(); e.stopPropagation(); props.onToggle(props.expandKey, props.mode === 'full') }}>
        <Show when={!isOpen()} fallback={
          <text selectable={false} fg={dim}><span style={{ fg: props.color }}>{'▾ '}</span>{`${label()}${dur() ? ` · ${dur()}` : ''}`}</text>
        }>
          <text selectable={false} fg={dim} wrapMode="word">
            <span style={{ fg: props.active ? gold : dim }}>{props.active ? '◐ ' : '○ '}</span>
            {`${label()}${dur() ? ` ${dur()}` : ''} (${preview()}${fullText().length > 110 ? '…' : ''})`}
          </text>
        </Show>
      </box>
      <Show when={isOpen()}>
        <box marginLeft={1} paddingLeft={2} paddingRight={1} border={['left']} borderColor={soft} flexShrink={0}>
          <text fg={dim} wrapMode="word">{fullText()}</text>
        </box>
      </Show>
    </box>
  </Show>
}

type DisplayEntry =
  | { kind: 'single'; index: number; message: Message }
  | { kind: 'tools'; index: number; items: { index: number; message: Message }[]; thoughts: ThoughtPart[] }

export function windowOffset(messages: Message[], end: number, targetItems: number, toolDisplay: ToolDisplay): number {
  if (end <= 0 || targetItems <= 0) return 0
  if (toolDisplay === 'full') return Math.max(0, end - targetItems)
  const rawLimit = Math.max(targetItems * 12, 600)
  let items = 0
  let i = Math.min(end, messages.length)
  const floor = Math.max(0, i - rawLimit)
  while (i > floor && items < targetItems) {
    i--
    if (messages[i].kind !== 'tool') {
      items++
      continue
    }
    let hasVisible = toolDisplay === 'compact' || !isCollapsibleToolStatus(messages[i].status)
    while (i > floor && messages[i - 1].kind === 'tool') {
      i--
      if (!isCollapsibleToolStatus(messages[i].status)) hasVisible = true
    }
    if (hasVisible) items++
  }
  return i
}

export function groupDisplayed(messages: Message[], offset: number, toolDisplay: ToolDisplay): DisplayEntry[] {
  if (toolDisplay === 'full') {
    return messages.map((message, i) => ({ kind: 'single', index: offset + i, message }))
  }
  const out: DisplayEntry[] = []
  let i = 0
  while (i < messages.length) {
    if (messages[i].kind !== 'tool') {
      out.push({ kind: 'single', index: offset + i, message: messages[i] })
      i++
      continue
    }
    const start = offset + i
    const items: { index: number; message: Message }[] = []
    const thoughts: ThoughtPart[] = []
    while (i < messages.length && messages[i].kind === 'tool') {
      items.push({ index: offset + i, message: messages[i] })
      if (messages[i].thoughts?.length) thoughts.push(...messages[i].thoughts!)
      i++
    }
    out.push({ kind: 'tools', index: start, items, thoughts })
  }
  return out
}

function Photos(props: { images?: Photo[]; preview: (image: Photo) => void; remove?: (index: number) => void; height?: number }) {
  return <Show when={props.images?.length}>
    <box flexDirection="row" gap={1} flexWrap="wrap" flexShrink={0} marginBottom={1}>
      <For each={props.images}>{(image, i) =>
        <box width={props.remove ? 15 : 26} flexShrink={0} backgroundColor={panel} onMouseDown={e => e.preventDefault()}>
          <image source={image.bytes} width="100%" height={props.height ?? 8} fit="fit" onMouseDown={() => props.preview(image)} />
          <box flexDirection="row" height={1}>
            <text fg={fg} flexGrow={1} onMouseDown={() => props.preview(image)}>{` [Image ${i() + 1}]`}</text>
            <Show when={props.remove} fallback={<text fg={dim}>{`${image.width}×${image.height} `}</text>}>
              <text fg={red} onMouseDown={() => props.remove?.(i())}> × </text>
            </Show>
          </box>
        </box>
      }</For>
    </box>
  </Show>
}

export type Suggestion = { name: string; detail: string; local: boolean; prefix?: '/' | '@' }

export function Conversation(props: {
  tab: Session; focused: boolean; submit: (text: string) => void
  preview: (image: Photo) => void
  suggestions: Suggestion[]; selected: number; completionStatus: string
  accept: (index: number) => void; move: (step: number) => void
  bind: (editor: TextareaRenderable, scroll: ScrollBoxRenderable, reveal: (index: number | 'back' | 'bottom') => void) => void
  choose: () => void; history: () => void; project: () => void
  copySide: () => void
  onCursor?: (index: number) => void
  spinner?: string
}) {
  const tab = props.tab, s = tab.state, color = accent[tab.harness]
  const renderer = useRenderer(), size = useTerminalDimensions()
  const style = SyntaxStyle.fromStyles({
    default: { fg }, 'markup.heading': { fg: color, bold: true }, 'markup.strong': { bold: true },
    'markup.raw': { fg: mint }, 'markup.link': { fg: '#87c3ff', underline: true },
    keyword: { fg: '#c8a0fb' }, string: { fg: mint }, comment: { fg: dim, italic: true },
    function: { fg: '#87c3ff' }, number: { fg: gold },
  }, renderer.nativeScene)
  let editor!: TextareaRenderable, scroll!: ScrollBoxRenderable
  const [lines, setLines] = createSignal(1)
  const [range, setRange] = createSignal(tab.window)
  const end = () => range().end || s.messages.length
  const offset = createMemo(() => windowOffset(s.messages, end(), range().count, s.toolDisplay))
  const displayed = createMemo(() => s.messages.length ? s.messages.slice(offset(), end()) : s.recent)
  const grouped = createMemo(() => groupDisplayed(displayed(), offset(), s.toolDisplay))
  let navigation = 0
  function moveWindow(count: number, end: number, target: number, absolute = false) {
    const ticket = ++navigation
    setRange(tab.window = { count, end })
    void renderer.idle().then(() => {
      if (scroll.isDestroyed || ticket !== navigation) return
      if (absolute) scroll.scrollTo(target)
      else scroll.scrollChildIntoView('message-' + target, { align: 'start' })
    })
  }
  const toggleExpand = (key: string, defaultOpen = false) => {
    renderer.clearSelection()
    const cur = s.expanded[key] ?? defaultOpen
    s.expanded[key] = !cur
    void renderer.idle().then(() => renderer.clearSelection())
  }
  const empty = createMemo(() => !s.messages.length && !s.phase)
  const streaming = createMemo(() => s.phase === '生成中' ? s.messages.at(-1) : undefined)
  const btwMaxHeight = () => Math.max(3, Math.floor(size().height / 3))
  const btwScrollable = createMemo(() => {
    const body = tab.btw.error || tab.btw.answer
    if (!body) return false
    const width = Math.max(20, size().width - 10)
    let total = 0
    for (const line of body.split('\n')) total += Math.max(1, Math.ceil(Bun.stringWidth(line) / width))
    return total > btwMaxHeight()
  })
  const thumbnailHeight = () => size().height < 24 || s.images.length > 3 ? 1 : 4
  const capacity = () => Math.max(1, Math.min(10, size().height - lines() - 9 - (s.images.length ? thumbnailHeight() + 2 : 0)))
  const isMention = () => props.suggestions[0]?.prefix === '@'
  const column = () => isMention()
    ? Math.max(18, Math.min(48, Math.floor((editor?.width || size().width) * 0.6)))
    : Math.max(12, Math.min(22, Math.floor((editor?.width || size().width) * 0.4)))
  const syncCursor = () => {
    if (!editor || editor.isDestroyed) return
    const idx = editor.editBuffer.cellOffsetToStringIndex(editor.cursorOffset)
    props.onCursor?.(idx)
  }
  const resize = () => {
    if (!editor || editor.isDestroyed) return
    const total = Math.max(1, editor.editorView.getTotalVirtualLineCount())
    const next = Math.max(1, Math.min(total, Math.floor(size().height / 3)))
    setLines(next)
    // When height grows from 1 -> 2 after wrapping, editorView keeps the old scrollY=1 unless clamped back.
    const clamp = () => {
      if (!editor || editor.isDestroyed) return
      const curTotal = Math.max(1, editor.editorView.getTotalVirtualLineCount())
      const maxOffset = Math.max(0, curTotal - next)
      const vp = editor.editorView.getViewport()
      if (vp.offsetY > maxOffset || (curTotal <= next && vp.offsetY !== 0)) {
        editor.editorView.setViewport(vp.offsetX, curTotal <= next ? 0 : maxOffset, vp.width, next, false)
      }
    }
    clamp()
    void renderer.idle().then(clamp)
  }
  const first = () => Math.max(0, props.selected - capacity() + 1)
  onMount(() => {
    props.bind(editor, scroll, index => {
      if (index === 'back') {
        const previous = tab.jumps.pop()
        if (previous) moveWindow(previous.count, previous.end, previous.top, true)
        return
      }
      if (index === 'bottom') return moveWindow(36, 0, Infinity, true)
      if (index < 0 || index >= s.messages.length) return
      const bottom = scroll.scrollTop + scroll.height >= scroll.scrollHeight - 1
      tab.jumps.push({ ...range(), top: bottom ? Infinity : scroll.scrollTop })
      if (tab.jumps.length > 20) tab.jumps.shift()
      // A match near the beginning must not mount thousands of later messages.
      const until = index + 28
      moveWindow(36, until < s.messages.length ? until : 0, index)
    })
    if (s.draft) {
      editor.cursorOffset = editor.editBuffer.stringIndexToCellOffset(s.draft.length)
      resize()
    }
    syncCursor()
    if (tab.scrollTop != null) scroll.scrollTo(tab.scrollTop)
  })
  onCleanup(() => style.destroy())

  return <box flexGrow={1} flexBasis={0} minWidth={0} marginTop={1} paddingX={2}>
    <Show when={empty() && size().height >= 20}>
      <box flexGrow={1} flexBasis={0} justifyContent="flex-end" alignItems="center">
        <text fg={fg}><b>AGENT</b><span style={{ fg: color }}>  ╱  </span><b>DECK</b></text>
        <box flexDirection="row" gap={3} marginTop={1}>
          <text fg={dim} onMouseDown={props.choose}>/harness</text>
          <text fg={dim} onMouseDown={props.history}>/session</text>
          <text fg={dim} onMouseDown={props.project}>/project</text>
        </box>
      </box>
    </Show>
    <scrollbox ref={scroll} flexGrow={1} flexBasis={0} stickyScroll stickyStart="bottom" scrollX={false}
      scrollAcceleration={wheelScroll()} contentOptions={{ paddingY: empty() ? 0 : 1, paddingRight: 1 }}>
      <Show when={offset() > 0}>
        <text selectable={false} fg={gold} onMouseDown={e => { e.preventDefault(); e.stopPropagation(); renderer.clearSelection(); moveWindow(range().count + 48, range().end, offset()) }}>↑ 显示更早的消息 · 还有 {offset()} 条</text>
      </Show>
      <Show when={s.phase && s.id && !s.messages.length && !s.recent.length}><text fg={dim}>正在读取会话历史…</text></Show>
      <For each={grouped()}>{entry =>
        <Show when={entry.kind === 'single'} fallback={
          (() => {
            const g = entry as Extract<DisplayEntry, { kind: 'tools' }>
            const groupKey = `group:${g.items[0]?.message.id ?? g.index}`
            return <box id={'message-' + g.index} flexShrink={0}>
              <ToolGroup items={g.items} groupKey={groupKey} expanded={s.expanded} onToggle={k => toggleExpand(k)} mode={s.toolDisplay} />
              <ThinkingBlock thoughts={g.thoughts} expandKey={`think:${groupKey}`} expanded={s.expanded} onToggle={toggleExpand} mode={s.thinkingDisplay} summaryOnly={tab.capabilities.thinking === 'summary'} color={color} active={s.phase === '生成中'} />
            </box>
          })()
        }>
          {(() => {
            const m = (entry as Extract<DisplayEntry, { kind: 'single' }>).message
            const msgKey = m.id ?? String(entry.index)
            return <box id={'message-' + entry.index} flexShrink={0}>
              <Show when={m.kind === 'assistant'}>
                <ThinkingBlock thoughts={m.thoughts} expandKey={`think:${msgKey}`} expanded={s.expanded} onToggle={toggleExpand} mode={s.thinkingDisplay} summaryOnly={tab.capabilities.thinking === 'summary'} color={color} active={streaming() === m} />
              </Show>
              <Show when={m.kind !== 'tool'} fallback={<ToolRow message={m} expandKey={`tool:${msgKey}`} expanded={s.expanded} onToggle={k => toggleExpand(k)} />}>
                <Show when={m.kind !== 'user'} fallback={
                  <box paddingX={2} paddingY={1} marginY={1} flexShrink={0} backgroundColor={panel} border={['left']} borderColor={color}>
                    <Photos images={messagePhotos(m)} preview={props.preview} />
                    <Show when={m.text}><text fg={fg} wrapMode="word">{m.text}</text></Show>
                  </box>}>
                  <Show when={m.kind === 'assistant'} fallback={<text fg={m.kind === 'error' ? red : dim}>{m.text}</text>}>
                    <box flexShrink={0} paddingY={1} paddingX={1}>
                      <Photos images={messagePhotos(m)} preview={props.preview} />
                      <Show when={m.text}><markdown content={normalizeMarkdownLinks(m.text)} syntaxStyle={style} fg={fg} conceal streaming={streaming() === m} /></Show>
                    </box>
                  </Show>
                </Show>
              </Show>
              <Show when={m.kind !== 'assistant'}>
                <ThinkingBlock thoughts={m.thoughts} expandKey={`think:${msgKey}`} expanded={s.expanded} onToggle={toggleExpand} mode={s.thinkingDisplay} summaryOnly={tab.capabilities.thinking === 'summary'} color={color} active={s.phase === '生成中' && entry.index === offset() + displayed().length - 1} />
              </Show>
            </box>
          })()}
        </Show>
      }</For>
      <Show when={end() < s.messages.length}>
        <text fg={gold} onMouseDown={() => moveWindow(range().count + 36, end() + 36 < s.messages.length ? end() + 36 : 0, end())}>↓ 显示后续消息 · 还有 {s.messages.length - end()} 条</text>
      </Show>
    </scrollbox>
    <Show when={tab.btw.question} keyed>{question =>
      <box flexShrink={0} backgroundColor={panel} border={['left']} borderColor={mint} paddingX={2} paddingY={1} marginBottom={1}>
        <box flexDirection="row" height={1} gap={2}>
          <text fg={mint} wrapMode="none">{tab.btw.pending ? `${props.spinner ?? '⠋'} /btw · 回答中` : '/btw'}</text>
          <text fg={fg} flexGrow={1} flexBasis={0} wrapMode="none" truncate>{oneLine(question)}</text>
          <Show when={tab.btw.answer}>
            <text fg={mint} selectable={false} wrapMode="none" onMouseDown={props.copySide}>复制 Ctrl+X Y</text>
          </Show>
          <text fg={dim} selectable={false} wrapMode="none" onMouseDown={() => tab.dismissSide()}>{tab.btw.pending ? 'Esc 取消' : 'Esc 关闭'}</text>
        </box>
        <Show when={tab.btw.error || tab.btw.answer}>
          <Show when={btwScrollable()} fallback={
            <box flexShrink={0} marginTop={1}>
              <Show when={!tab.btw.error} fallback={<text fg={red} wrapMode="word">{tab.btw.error}</text>}>
                <markdown content={normalizeMarkdownLinks(tab.btw.answer)} syntaxStyle={style} fg={fg} conceal />
              </Show>
            </box>
          }>
            <scrollbox scrollX={false} scrollAcceleration={wheelScroll()} height={btwMaxHeight()} marginTop={1}>
              <Show when={!tab.btw.error} fallback={<text fg={red} wrapMode="word">{tab.btw.error}</text>}>
                <markdown content={normalizeMarkdownLinks(tab.btw.answer)} syntaxStyle={style} fg={fg} conceal />
              </Show>
            </scrollbox>
          </Show>
        </Show>
      </box>
    }</Show>
    <box width="100%" alignItems="center" flexShrink={0}>
      <box width="100%">
        <Show when={props.suggestions.length || props.completionStatus}>
          <box position="absolute" bottom="100%" width="100%" backgroundColor={soft} zIndex={4} border={['left']} borderColor={color}
            onMouseDown={e => e.preventDefault()} onMouseScroll={e => props.move(e.scroll?.direction === 'up' ? -1 : 1)}>
            <Index each={props.suggestions.slice(first(), first() + capacity())}>{(item, index) => {
              const active = () => index + first() === props.selected
              return <box flexDirection="row" height={1} paddingX={1} gap={1} overflow="hidden"
                backgroundColor={active() ? '#24354b' : soft} onMouseDown={() => props.accept(index + first())}>
                <text selectable={false} fg={fg} width={column()} wrapMode="none" truncate>{`${item().prefix ?? '/'}${item().name}`}</text>
                <text selectable={false} fg={active() ? fg : dim} flexGrow={1} flexBasis={0} wrapMode="none" truncate>{item().detail}</text>
              </box>
            }}</Index>
            <Show when={props.completionStatus}><text fg={dim} paddingLeft={1}>{props.completionStatus}</text></Show>
          </box>
        </Show>
        <Show when={s.queued.length}>
          <box backgroundColor={panel} border={['left']} borderColor={gold} paddingX={2} paddingY={0}>
            <For each={s.queued}>{(q, i) =>
              <box flexDirection="row" height={1} overflow="hidden">
                <text selectable={false} fg={gold} wrapMode="none">{`⏳ 排队 ${i() + 1} `}</text>
                <text selectable={false} fg={dim} flexGrow={1} flexBasis={0} wrapMode="none" truncate>{`${q.imageCount ? `[${q.imageCount}图] ` : ''}${oneLine(q.text) || '[图片]'}`}</text>
                <text selectable={false} fg={mint} onMouseDown={e => { e.preventDefault(); e.stopPropagation(); renderer.clearSelection(); void tab.steerQueued(q.id) }}>{' ⚡插入'}</text>
                <text selectable={false} fg={red} onMouseDown={e => { e.preventDefault(); e.stopPropagation(); renderer.clearSelection(); tab.unqueue(q.id) }}>{' ×'}</text>
              </box>
            }</For>
          </box>
        </Show>
        <box border={['left']} borderColor={color} backgroundColor={soft} paddingX={2} paddingTop={1}>
          <Photos images={s.images} height={thumbnailHeight()} preview={props.preview} remove={i => s.images.splice(i, 1)} />
          <textarea ref={editor} focused={props.focused} initialValue={s.draft} height={lines()}
            placeholder={s.phase === '生成中' ? (tab.harness === 'agy' ? '生成中：Enter 排队 · Ctrl+Enter / Alt+M 强行插入…' : '生成中：Enter 排队 · Ctrl+Enter 强行插入 (steer)…') : s.phase ? '可以先写下一条消息…' : '输入任务，按 / 补全或 Ctrl+P 查看命令'} placeholderColor={dim}
            textColor={fg} focusedTextColor={fg} wrapMode="word" backgroundColor={soft} focusedBackgroundColor={soft}
            keyBindings={[{ name: 'return', action: 'submit' }, { name: 'return', shift: true, action: 'newline' },
              { name: 'return', meta: true, action: 'newline' }, { name: 'j', ctrl: true, action: 'newline' }]}
            onContentChange={() => {
              if (!editor || editor.isDestroyed) return
              s.draft = editor.plainText
              resize()
              syncCursor()
            }} onCursorChange={syncCursor} onSubmit={() => props.submit(editor.plainText)} />
          <box flexDirection="row" height={1} marginTop={1} overflow="hidden">
            <text fg={color} onMouseDown={props.choose}>{s.modes.find(m => m.id === s.mode)?.name || s.mode || labels[tab.harness]}</text>
            <text fg={fg} flexShrink={1} wrapMode="none">{`  ${s.models.find(m => m.id === s.model)?.name || s.model || '默认模型'}`}</text>
            <Show when={s.effort}><text fg={gold}>{`  ·  ${s.effort}`}</text></Show>
            <Show when={s.thinkingDisplay !== 'summary'}><text fg={dim}>{s.thinkingDisplay === 'full' ? (tab.capabilities.thinking === 'summary' ? '  ·  摘要全文' : '  ·  思考全文') : '  ·  隐藏思考'}</text></Show>
            <Show when={s.toolDisplay !== 'compact'}><text fg={dim}>{s.toolDisplay === 'hide' ? '  ·  隐藏工具' : '  ·  展开工具'}</text></Show>
            <box flexGrow={1} /><Show when={s.phase && s.phase !== '生成中'}><text fg={gold}>{`${s.phaseHint || (s.recent.length ? '正在同步完整历史' : s.phase)}${s.rewindStage === 'committed' || s.phaseHint.includes('Esc') ? '' : s.rewindStage ? '  双击 esc 取消' : '  双击 esc'}`}</text></Show>
          </box>
        </box>
      </box>
    </box>
  </box>
}

export function QuotaAge(props: { quota: Quota }) {
  const [age, setAge] = createSignal('')
  createEffect(() => {
    const { updated, loading } = props.quota.snapshot()
    if (loading || !updated) { setAge(loading ? '同步中…' : '/usage'); return }
    let timer: ReturnType<typeof setTimeout>
    function tick() {
      const ms = Math.max(0, Date.now() - updated!)
      const unit = ms < 60000 ? 1000 : ms < 3600000 ? 60000 : 3600000
      setAge(`${Math.floor(ms / unit)}${unit === 1000 ? 's' : unit === 60000 ? 'm' : 'h'} ago`)
      timer = setTimeout(tick, unit - ms % unit)
    }
    tick()
    onCleanup(() => clearTimeout(timer))
  })
  return <text fg={dim}>{age()}</text>
}

export function ProjectFooter(props: { cwd: string; width: number; project: () => void }) {
  const full = () => short(props.cwd)
  return <box flexShrink={0} paddingX={2} marginBottom={1} onMouseDown={props.project}>
    <text fg={dim} wrapMode="char">{full()}</text>
  </box>
}

export function Sidebar(props: { tab: Session; width: number; sessions: () => void; quota: Quota; usage: () => void; refreshQuota?: () => void }) {
  const s = () => props.tab.state
  const report = () => props.quota.snapshot()
  // Reserve space for padding, scrollbar, window, percentage and reset time.
  const barWidth = () => Math.max(1, props.width - 27)
  return <scrollbox flexGrow={1} flexBasis={0} minHeight={0} scrollX={false} scrollAcceleration={wheelScroll()} onMouseDown={e => e.preventDefault()}
    contentOptions={{ paddingX: 2, paddingY: 1, gap: 1 }}>
    <box onMouseDown={props.sessions}>
      <text fg={fg}><b>Session</b></text><text fg={dim}>{s().title.slice(0, 90)}</text>
      <text fg={accent[props.tab.harness]}>{labels[props.tab.harness]} · {s().phaseHint || s().phase || (s().backgroundTasks > 0 ? `后台任务 (${s().backgroundTasks})` : '就绪')}</text>
    </box>
    <Show when={s().usage}><box><text fg={fg}><b>Context</b></text><text fg={dim}>{s().usage}</text></box></Show>
    <box flexShrink={0} onMouseDown={props.usage}>
      <box flexDirection="row">
        <text fg={fg} flexGrow={1}><b>Quota left</b></text>
        <box onMouseDown={e => { if (props.refreshQuota) { e.preventDefault(); e.stopPropagation(); props.refreshQuota() } }}>
          <QuotaAge quota={props.quota} />
        </box>
      </box>
      <For each={report().limits}>{(w, i) => {
        const filled = () => Math.round(w.remaining * barWidth() / 100)
        const color = w.remaining <= 10 ? red : w.remaining <= 25 ? gold : mint
        return <>
          <Show when={report().limits[i()-1]?.group !== w.group}>
            <text fg={fg} wrapMode="none" truncate>{w.group}</text>
          </Show>
          <box flexDirection="row" height={1}>
            <text fg={dim} width={4} wrapMode="none">{w.window}</text>
            <text fg={color}>{'█'.repeat(filled())}<span style={{ fg: dim }}>{'░'.repeat(barWidth()-filled())}</span>{`${String(w.remaining).padStart(4)}%`}</text>
            <Show when={w.reset}><text fg={dim} marginLeft={1}>{localTime(w.reset!)}</text></Show>
          </box>
        </>
      }}</For>
      <Show when={report().note}><text fg={dim}>{report().note}</text></Show>
      <Show when={report().error}>
        <text fg={gold} onMouseDown={e => { if (props.refreshQuota) { e.preventDefault(); e.stopPropagation(); props.refreshQuota() } }}>{report().error}</text>
      </Show>
    </box>
    <Show when={s().todos.length}><box><text fg={fg}><b>Todo</b></text><For each={s().todos}>{line => <text fg={dim}>{line}</text>}</For></box></Show>
    <For each={Object.keys(s().panels)}>{name => {
      const [expanded, toggle] = createSignal(false)
      const items = createMemo(() => {
        const native = s().panels[name] ?? []
        return name === 'Commands' && props.tab.harness === 'agy' ? [...new Set(['/usage', '/quota', '/credits', ...native])] : native
      })
      return <box onMouseDown={() => toggle(!expanded())}>
        <text fg={fg}><b>{name}</b><span style={{ fg: dim }}>{`  ${items().length} ${expanded() ? '▾' : '▸'}`}</span></text>
        <For each={items().slice(0, expanded() ? undefined : 3)}>{v => <text fg={dim}>{v}</text>}</For>
      </box>
    }}</For>
  </scrollbox>
}
