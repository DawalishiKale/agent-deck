import { For, Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import { OpenCodePanels, quotaPanel, type Line, type Panel, type Panels } from './opencode-panels'
import type { Quota } from './quota'
import type { Session } from './session'
import { dim, fg, gold, mint, red, QuotaAge, wheelScroll } from './view'

function Entry(props: { line: Line }) {
  const line = props.line
  const color = line.status === 'connected' ? mint : line.status === 'agent' ? gold : line.status === 'failed' ? red : dim
  return <box flexDirection="row" marginTop={line.heading ? 1 : 0} flexShrink={0}>
    <Show when={line.status}><text fg={color}>• </text></Show>
    <text fg={line.heading || line.status ? fg : dim} flexGrow={1} flexShrink={1} wrapMode="word">{line.label}</text>
    <Show when={line.value}><text fg={dim} marginLeft={1} maxWidth="56%" wrapMode="none" truncate>{line.value}</text></Show>
  </box>
}

function Section(props: { title: string; data?: Panel; quota?: Quota }) {
  const [open, toggle] = createSignal(true)
  return <Show when={props.data}>{data =>
    <box flexShrink={0}>
      <box flexDirection="row" onMouseDown={() => toggle(v => !v)}>
        <text flexGrow={1} fg={fg}><b>{props.title === 'Context' ? '' : open() ? '▼ ' : '▶ '}{props.title}</b></text>
        <Show when={data().version}><text fg={dim}>{`v${data().version}`}</text></Show>
        <Show when={props.quota}>{quota => <QuotaAge quota={quota()} />}</Show>
      </box>
      <Show when={open()}><For each={data().lines}>{line => <Entry line={line} />}</For></Show>
    </box>
  }</Show>
}

const snapshots = new WeakMap<Session, Panels>()

export function OpenCodeSidebar(props: { tab: Session; sessions: () => void; quota: Quota }) {
  const tab = props.tab, s = tab.state
  const source = new OpenCodePanels(tab.cwd)
  const [data, setData] = createSignal<Panels>(snapshots.get(tab) ?? {})
  const [status, setStatus] = createSignal('')
  const quota = createMemo(() => quotaPanel(props.quota))
  // Restoring an existing session doesn't need to block the sidebar snapshot.
  const paused = createMemo(() => !!s.phase && !(s.phase === '连接中' && s.id))
  createEffect(() => {
    if (paused()) return
    const id = s.id
    const controller = new AbortController()
    async function refresh() {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6000)])
      try {
        const panels = await source.load(id, signal)
        if (!signal.aborted) {
          const previous = snapshots.get(tab)
          for (const key of Object.keys(panels) as (keyof Panels)[]) {
            if (previous?.[key] && JSON.stringify(previous[key]) === JSON.stringify(panels[key])) panels[key] = previous[key]
          }
          snapshots.set(tab, panels); setData(panels); setStatus('')
        }
        else if (!controller.signal.aborted) setStatus('Refresh timed out')
      } catch {
        if (!controller.signal.aborted) setStatus('OpenCode service unavailable')
      }
    }
    void Promise.resolve().then(() => { if (!controller.signal.aborted) return refresh() })
    onCleanup(() => controller.abort())
  })
  return <scrollbox flexGrow={1} flexBasis={0} minHeight={0} scrollX={false} scrollAcceleration={wheelScroll()} onMouseDown={event => event.preventDefault()}
    contentOptions={{ paddingX: 3, paddingY: 1, gap: 1 }}>
    <text fg={fg} wrapMode="word" onMouseDown={props.sessions}><b>{s.title}</b></text>
    <Show when={status()}><text fg={dim}>{status()}</text></Show>
    <Section title="Context" data={s.usage && (s.phase || !data().Context) ? { lines: [{ label: s.usage }] } : data().Context} />
    <Section title="MCP" data={data().MCP} />
    <Section title="Todo" data={s.todos.length ? { lines: s.todos.map(label => ({ label })) } : undefined} />
    <Section title="Modified Files" data={data()['Modified Files']} />
    <Section title="OMO-Slim" data={data()['OMO-Slim']} />
    <Section title="Magic Context" data={data()['Magic Context']} />
    <Section title="AFT" data={data().AFT} />
    <Section title="Quota left" data={quota()} quota={props.quota} />
  </scrollbox>
}
