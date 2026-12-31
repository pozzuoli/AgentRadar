import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import type { SimulationEvent } from '@/lib/agent-types'
import { formatElapsed } from '@/lib/utils'
import { computeNextFrame } from './animate'
import { processEvent, type ProcessEventContext } from './process-event'
import { createEmptyState } from './types'

function setup() {
  const ctx: ProcessEventContext = {
    syncForceSimulation: () => {}, findToolSlot: () => ({ x: 0, y: 0 }),
    getContextWindowSize: () => 200_000, blockIdCounter: { current: 0 }, skipForceSync: true,
  }
  const sim = { state: createEmptyState() }
  const send = (type: SimulationEvent['type'], payload: Record<string, unknown>, time = sim.state.currentTime + 1) => {
    sim.state = processEvent({ time, type, payload }, { ...sim.state, currentTime: time }, ctx)
  }
  const stateOf = (name: string) => sim.state.agents.get(name)?.state
  const start = (agent: string, tool: string, toolUseId: string) => send('tool_call_start', { agent, tool, args: 'x', toolUseId })
  const end = (agent: string, tool: string, toolUseId: string, extra = {}) => send('tool_call_end', { agent, tool, result: 'ok', toolUseId, ...extra })
  send('agent_spawn', { name: 'main', isMain: true })
  return { sim, send, stateOf, start, end }
}

test('an idle main agent leaves its running background children alone', () => {
  const { send, stateOf, start } = setup()
  send('message', { agent: 'main', role: 'user', content: 'Go' })
  send('agent_spawn', { name: 'helper', parent: 'main' })
  start('helper', 'Bash', 't1')
  send('agent_idle', { name: 'main' })
  assert.equal(stateOf('main'), 'idle')
  assert.equal(stateOf('helper'), 'tool_calling')
})

test('token updates do not wake an idle agent or hide a running tool; a new message does wake it', () => {
  const { send, stateOf, start } = setup()
  start('main', 'Bash', 't1')
  send('context_update', { agent: 'main', tokens: 900 })
  assert.equal(stateOf('main'), 'tool_calling')
  send('agent_idle', { name: 'main' })
  send('context_update', { agent: 'main', tokens: 1000 })
  assert.equal(stateOf('main'), 'idle')
  send('message', { agent: 'main', role: 'user', content: 'Next' })
  assert.equal(stateOf('main'), 'thinking')
})

test('idle does not bring a completed agent back', () => {
  const { send, stateOf } = setup()
  send('agent_complete', { name: 'main' })
  send('agent_idle', { name: 'main' })
  assert.equal(stateOf('main'), 'complete')
})

test('waiting clears when the tool result arrives, and is not logged twice', () => {
  const { sim, send, stateOf, start, end } = setup()
  start('main', 'AskUserQuestion', 't1')
  send('permission_requested', { agent: 'main', message: 'Waiting for your answer' })
  send('permission_requested', { agent: 'main', message: 'Waiting for your answer' })
  send('context_update', { agent: 'main', tokens: 1000 })
  assert.equal(stateOf('main'), 'waiting_permission')
  const labels = sim.state.timelineEntries.get('main')!.blocks.map(b => b.label)
  assert.equal(labels.filter(l => l === 'Waiting for your answer').length, 1)
  end('main', 'AskUserQuestion', 't1')
  assert.equal(stateOf('main'), 'thinking')
})

test("a subagent's prompt, reported for the main agent, clears on the subagent's result", () => {
  const { send, stateOf, start, end } = setup()
  start('main', 'Agent', 't1')
  send('agent_spawn', { name: 'helper', parent: 'main' })
  start('helper', 'Bash', 't2')
  send('permission_requested', { agent: 'main', message: 'Permission needed' })
  end('helper', 'Bash', 't2')
  assert.equal(stateOf('main'), 'tool_calling')
})

test("a background agent's prompt leaves an idle main agent idle once answered", () => {
  for (const finish of ['tool_call_end', 'agent_complete'] as const) {
    const { send, stateOf, start } = setup()
    send('message', { agent: 'main', role: 'user', content: 'Go' })
    send('agent_spawn', { name: 'helper', parent: 'main' })
    start('helper', 'Bash', 't1')
    send('agent_idle', { name: 'main' })
    send('permission_requested', { agent: 'main', message: 'Permission needed' })
    assert.equal(stateOf('main'), 'waiting_permission')
    send(finish, { agent: 'helper', name: 'helper', tool: 'Bash', toolUseId: 't1' })
    assert.equal(stateOf('main'), 'idle')
  }
})

test('a subagent completes alone, the main agent with everything below it', () => {
  const { send, stateOf, start } = setup()
  send('agent_spawn', { name: 'parent', parent: 'main' })
  send('agent_spawn', { name: 'child', parent: 'parent' })
  start('child', 'Bash', 't1')
  send('agent_complete', { name: 'parent' })
  assert.equal(stateOf('child'), 'tool_calling')
  send('agent_complete', { name: 'main' })
  assert.equal(stateOf('child'), 'complete')
})

test('a repeated spawn does not interrupt a working agent', () => {
  const { send, stateOf, start } = setup()
  start('main', 'Bash', 't1')
  send('agent_spawn', { name: 'main', isMain: true })
  assert.equal(stateOf('main'), 'tool_calling')
  send('agent_complete', { name: 'main' })
  send('agent_spawn', { name: 'main', isMain: true })
  assert.equal(stateOf('main'), 'idle')
})

test("a subagent's result does not clear the main agent's own prompt", () => {
  const { send, stateOf, start, end } = setup()
  send('agent_spawn', { name: 'helper', parent: 'main' })
  start('helper', 'Read', 't1')
  start('main', 'Bash', 't2')
  send('permission_requested', { agent: 'main', message: 'Permission needed' })
  end('helper', 'Read', 't1')
  assert.equal(stateOf('main'), 'waiting_permission')
  end('main', 'Bash', 't2')
  assert.equal(stateOf('main'), 'thinking')
})

test('an agent stays on its tool while a parallel call finishes or a result is reported again', () => {
  const { sim, stateOf, start, end } = setup()
  start('main', 'Read', 't1')
  start('main', 'Bash', 't2')
  end('main', 'Read', 't1')
  assert.equal(stateOf('main'), 'tool_calling')
  assert.equal(sim.state.agents.get('main')?.currentTool, 'Bash')
  end('main', 'Bash', 't2', { isError: true })
  assert.equal(stateOf('main'), 'error')
  start('main', 'Edit', 't3')
  end('main', 'Bash', 't2') // the transcript's report of the same result
  assert.equal(stateOf('main'), 'tool_calling')
})

test('a slow tool stays on screen while it runs, with its elapsed time', () => {
  const { sim, start } = setup()
  start('main', 'Bash', 't1')
  const now = sim.state.currentTime + 600
  for (let i = 0; i < 100; i++) {
    sim.state = computeNextFrame(sim.state, 0.05, now, now, sim.state, { useMockData: false, mockScenarioLength: 0, mockScenarioEndTime: 0 })
  }
  assert.equal([...sim.state.toolCalls.values()][0]?.opacity, 1)
  assert.deepEqual([42.9, 185, 3720].map(formatElapsed), ['42s', '3m 05s', '1h 02m'])
})
