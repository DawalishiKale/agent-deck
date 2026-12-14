import type { Harness } from '../rpc'
import { AgyAdapter } from './agy.ts'
import { CodexAdapter } from './codex.ts'
import { OpenCodeAdapter } from './opencode.ts'
import type { AdapterContext, HarnessAdapter } from './types'

export type { AdapterEvent, HarnessAdapter, Input, ReloadAfterCommit } from './types'

const adapters = { codex: CodexAdapter, agy: AgyAdapter, opencode: OpenCodeAdapter }

export function createAdapter(harness: Harness, context: AdapterContext): HarnessAdapter {
  return new adapters[harness](context)
}
