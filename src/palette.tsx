import { Index, Show, createMemo } from 'solid-js'
import { useTerminalDimensions } from '@opentui/solid'
import { dim, fg, gold, soft } from './view'
import type { Entry } from './history'

export type Row = { title: string; hint: string; group?: string; projectKey?: string; cwd?: string; fill?: string; entry?: Entry; message?: number; run: () => void }
export type Action = { name: string; title: string; group: string; keys: string[]; run: (arg: string) => void }

// Count group headings in the viewport but never in keyboard navigation.
export function windowRows(rows: Row[], selected: number, height: number, grouped: boolean) {
  const items: { row: Row; index: number; heading?: string }[] = []
  let used = 0
  const add = (index: number) => {
    const row = rows[index]
    const heading = grouped && rows[index - 1]?.group !== row.group ? row.group : undefined
    const cost = heading ? 2 : 1
    if (used + cost > height) return false
    items.push({ row, index, heading }); used += cost
    return true
  }
  if (selected < 0) return items
  for (let i = selected; i >= 0 && add(i); i--) {}
  items.reverse()
  for (let i = selected + 1; i < rows.length && add(i); i++) {}
  return items
}

export function Palette(props: {
  placeholder: string; query: string; input: (value: string) => void; rows: Row[]
  selected: number; capacity: number; move: (n: number) => void; footer: string; wide: boolean
}) {
  const size = useTerminalDimensions()
  const width = () => Math.max(1, Math.min(props.wide ? 78 : 60, size().width - 4))
  const grouped = () => !props.query.trim()
  const visible = createMemo(() => windowRows(props.rows, props.selected, props.capacity, grouped()))
  return <box position="absolute" top={Math.max(0, Math.floor((size().height - props.capacity - 4) / 2))}
    left={Math.max(0, Math.floor((size().width - width()) / 2))} width={width()} zIndex={10}
    backgroundColor={soft} paddingY={1} onMouseScroll={e => moveWheel(e.scroll?.direction)}>
    <box flexDirection="row" height={1} marginBottom={1} paddingX={3} gap={1}>
      <input focused flexGrow={1} flexShrink={1} value={props.query} onInput={props.input} placeholder={props.placeholder}
        textColor={fg} focusedTextColor={fg} backgroundColor={soft} focusedBackgroundColor={soft} placeholderColor={dim} />
      <text fg={dim}>esc</text>
    </box>
    <Index each={visible()}>{item => {
      const active = () => props.selected === item().index
      const hint = () => {
        const { hint: h, group } = item().row
        if (!grouped() && group && width() >= 52) return [group, h].filter(Boolean).join(' · ')
        return h
      }
      return <>
        <Show when={item().heading}><text paddingLeft={3} fg={gold}><b>{item().heading}</b></text></Show>
        <box flexDirection="row" height={1} paddingRight={3} overflow="hidden" onMouseDown={() => item().row.run()}
          backgroundColor={active() ? '#34363d' : soft}>
          <text fg={gold}>{active() ? '┃  ' : '   '}</text>
          <text fg={fg} wrapMode="none" flexGrow={1} flexBasis={0}>{item().row.title}</text>
          <Show when={hint()}><text marginLeft={1} maxWidth="55%" wrapMode="none" truncate fg={active() ? fg : dim}>{hint()}</text></Show>
        </box>
      </>
    }}</Index>
    <Show when={!props.rows.length && !props.footer}><text paddingLeft={3} fg={dim}>没有匹配项</text></Show>
    <Show when={props.footer}><text paddingX={3} height={1} wrapMode="none" fg={dim}>{props.footer}</text></Show>
  </box>
  function moveWheel(direction?: string) { props.move(direction === 'up' ? -1 : 1) }
}
