import type { NativeCommand } from '../commands'
import type { Photo } from '../images'
import type { Payload, Rpc } from '../rpc'
import type { Choice, Message, Session, Setting } from '../session'

export type Capabilities = {
  readonly mode: boolean
  readonly thinking: 'summary' | 'full' | false
  readonly commandPrefix: '/' | '$'
  readonly backgroundRewind: boolean
}

// Adapters own wire formats. Session owns buffering, display and turn lifetime.
export type AdapterEvent =
  | { type: 'stream'; text: string; id?: string; thought?: boolean }
  | { type: 'text'; kind: 'user' | 'assistant'; text: string; id?: string; replace?: boolean; separate?: boolean }
  | { type: 'image'; kind: 'user' | 'assistant'; id?: string; image: Photo | NonNullable<Message['historyImages']>[number] }
  | { type: 'thought'; text: string; id: string }
  | { type: 'message'; message: Message }
  | { type: 'tool'; id: string; title?: string; status?: string; detail?: string }
  | { type: 'commands'; items: NativeCommand[] }
  | { type: 'usage'; text: string }
  | { type: 'limits'; limits: Payload }
  | { type: 'started'; id: string }
  | { type: 'finished'; id: string; error?: string; interrupted: boolean }

export type AdapterContext = {
  cwd: string
  state: Pick<Session['state'], 'id' | 'title' | 'messages' | 'recent' | 'model' | 'models' | 'mode' | 'modes' |
    'effort' | 'efforts' | 'commands' | 'panels' | 'todos' | 'revertID' | 'showThinking' | 'thinkingDisplay'>
  emit(event: AdapterEvent): void
  active(rpc: Rpc): boolean
}

export type Input = { text: string; images: Photo[] }
// Some backends acknowledge a turn and finish by event; others block until it ends.
export type SendResult = { turnID: string } | { interrupted?: boolean; error?: string; abnormal?: string }
export type SteerResult = 'injected' | 'echoed' | 'fallback'
export type ReloadAfterCommit = (warmup: (rpc: Rpc) => Promise<unknown>,
  execute: (signal: AbortSignal, commit: () => void) => Promise<void>) => Promise<void>

export type ActiveTranscriptState = {
  hint?: string
  replyDoneWithBackground?: boolean
  runningBackgroundCount?: number
  lastStepIndex?: number
}

export interface HarnessAdapter {
  readonly capabilities: Capabilities
  preview?(signal: AbortSignal): Promise<Message[]>
  connect(rpc: Rpc, replay?: Message[], preview?: AbortSignal): Promise<string | undefined>
  event(method: string, payload: Payload, replay: boolean): void
  options?(rpc: Rpc, kind: Setting): Promise<void>
  select(rpc: Rpc, kind: Setting, value: string): Promise<void>
  rename(rpc: Rpc | undefined, title: string): Promise<void>
  beforeSend?(): Promise<void>
  send(rpc: Rpc, input: Input): Promise<SendResult>
  askSide(question: string, signal: AbortSignal): Promise<string>
  steer(rpc: Rpc, input: Input, turn: string): 'handoff' | Promise<SteerResult>
  stop(rpc: Rpc, turn: string): void
  compact?(rpc: Rpc): Promise<void>
  rewind(rpc: Rpc, index: number, lastTurn: string | undefined, reload: ReloadAfterCommit): Promise<'truncate' | 'reloaded'>
  redo?(): Promise<void>
  transcriptPath?(id: string): string
  activeTranscriptHint?(id: string): string | undefined
  inspectActiveTranscript?(id: string): ActiveTranscriptState | undefined
  afterPrompt?(): string | undefined
}

export function choices(options: Payload[] = []): Choice[] {
  return options.flatMap((o): Choice[] => o.options ? choices(o.options) : [{
    id: o.value ?? o.modelId ?? o.id, name: o.name ?? o.displayName ?? o.id,
  }])
}
