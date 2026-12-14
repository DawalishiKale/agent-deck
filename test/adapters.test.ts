import { expect, spyOn, test } from 'bun:test'
import * as openCode from '../src/opencode-api'
import type { Payload, Rpc } from '../src/rpc'
import { Session } from '../src/session'

function transport(call: Rpc['call'], notify: Rpc['notify'] = () => {}) {
  return { init: async () => ({}), call, notify, close() {} } as Rpc
}

test('ACP model configuration belongs to the individual tab, including native config IDs', async () => {
  const calls: Payload[] = []
  const tabs = ['one', 'two'].map(id => {
    const tab = new Session('opencode', process.cwd())
    tab.acquire = () => transport(async (method, params) => {
      if (method === 'session/new') return { sessionId: id, configOptions: [{
        id: `model-${id}`, category: 'model', currentValue: 'a', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }],
      }] }
      calls.push({ method, ...params })
      return {}
    })
    return tab
  })
  try {
    await Promise.all(tabs.map(tab => tab.resume()))
    await tabs[0].select('model', 'b')
    expect(tabs[1].state.model).toBe('a')
    await tabs[1].select('model', 'b')
    expect(calls).toEqual([
      { method: 'session/set_config_option', sessionId: 'one', configId: 'model-one', value: 'b' },
      { method: 'session/set_config_option', sessionId: 'two', configId: 'model-two', value: 'b' },
    ])
  } finally { for (const tab of tabs) tab.close() }
})

test('OpenCode steer accepts the native echo once and falls back ahead of queued prompts on failure', async () => {
  const tab = new Session('opencode', process.cwd())
  const prompts: string[] = [], notifications: string[] = []
  const started = Promise.withResolvers<void>(), original = Promise.withResolvers<Payload>()
  const replacement = Promise.withResolvers<void>()
  tab.acquire = () => transport(async (method, params) => {
    if (method === 'session/new') return { sessionId: 'test-id' }
    prompts.push(params.prompt[0].text)
    if (prompts.length === 1) { started.resolve(); return original.promise }
    replacement.resolve()
    return { stopReason: 'cancelled' }
  }, method => notifications.push(method))
  const deliveries: Payload[] = []
  const api = spyOn(openCode, 'openCodeAPI').mockResolvedValue(async (path, body, method) => {
    deliveries.push({ path, method, ...body })
    tab.event('session/update', { sessionId: 'test-id', update: {
      sessionUpdate: 'user_message_chunk', messageId: 'msg_1', content: { type: 'text', text: body?.text },
    } })
    return {}
  })
  try {
    const first = tab.send('start')
    await started.promise
    await tab.steer('native')
    expect(deliveries).toEqual([{ path: 'session/test-id/prompt', method: 'POST', text: 'native', delivery: 'steer' }])
    expect(tab.state.messages.map(m => m.text)).toEqual(['start', 'native'])
    expect(notifications).toEqual([])
    tab.enqueue('later')
    api.mockRejectedValueOnce(Error('offline'))
    await tab.steer('urgent')
    expect(notifications).toEqual(['session/cancel'])
    expect(prompts).toEqual(['start'])
    original.resolve({ stopReason: 'cancelled' })
    await first
    await replacement.promise
    expect(prompts).toEqual(['start', 'urgent'])
    expect(tab.state.queued.map(q => q.text)).toEqual(['later'])
  } finally { api.mockRestore(); tab.close() }
})

test('Codex replay keeps turn boundaries across pages and rejects events from a replaced connection', async () => {
  const tab = new Session('codex', process.cwd())
  tab.state.id = 'history'
  const connections: Rpc[] = []
  const reverted: string[] = []
  tab.acquire = () => {
    const rpc = transport(async (method, params) => {
      if (method === 'thread/resume') return { thread: { id: 'history' }, model: 'fixture', sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' }
      if (method === 'thread/items/list' && params.sortDirection === 'asc') {
        const turnId = params.cursor ? 'b' : 'a'
        return { data: [{ turnId, item: { type: 'userMessage', content: [{ text: turnId }] } }], nextCursor: params.cursor ? undefined : 'next' }
      }
      if (method === 'thread/turns/list') return { data: [{ id: 'b' }] }
      if (method === 'thread/revert') reverted.push(params.beforeTurnId)
      return { data: [], marketplaces: [] }
    })
    connections.push(rpc)
    return rpc
  }
  try {
    await tab.resume()
    await tab.reload()
    connections[0].onEvent('item/agentMessage/delta', { threadId: 'history', delta: 'stale' })
    expect(tab.state.messages.map(m => m.text)).toEqual(['a', 'b'])
    expect(tab.state.messages[1].previousTurn).toBe('a')
    await tab.rewind(1)
    expect(reverted).toEqual(['b'])
    expect(tab.state.messages.map(m => m.text)).toEqual(['a'])
  } finally { tab.close() }
})
