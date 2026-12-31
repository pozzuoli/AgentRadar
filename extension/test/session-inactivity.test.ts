/**
 * When a quiet session is reported as finished, tested on the real watchers
 * with a scratch home folder and mocked timers.
 */

import { describe, it, before, after, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

import type { SessionWatcher as SessionWatcherType } from '../src/session-watcher'
import type { AgentEvent } from '../src/protocol'
import { CodexSessionWatcher } from '../src/codex-session-watcher'

// The watchers resolve their folders from the home dir: never touch the real one
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentradar-inactivity-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CODEX_HOME = path.join(home, '.codex')

function requireWithVscodeShim<T>(id: string): T {
  const shim = path.resolve(__dirname, '../../scripts/vscode-shim.js')
  const M = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string }
  const original = M._resolveFilename
  M._resolveFilename = function (request: string, ...rest: unknown[]) {
    return request === 'vscode' ? shim : original.call(this, request, ...rest)
  }
  try {
    return require(id) as T
  } finally {
    M._resolveFilename = original
  }
}

const MINUTE = 60 * 1000
const SESSION_ID = 'quiet-session'
const lines = (entries: unknown[]) => entries.map(e => JSON.stringify(e) + '\n').join('')
const prompt = { type: 'user', message: { role: 'user', content: 'Build it' } }
const call = (name: string) => ({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name, input: { description: 'Helper' } }] } })
const launched = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }, toolUseResult: { status: 'async_launched', agentId: 'a1' } }

describe('quiet Claude Code sessions', () => {
  let SessionWatcher: typeof SessionWatcherType
  let watcher: SessionWatcherType
  const projectDir = path.join(home, '.claude', 'projects', fs.realpathSync(process.cwd()).replace(/[^a-zA-Z0-9]/g, '-'))

  before(() => {
    SessionWatcher = requireWithVscodeShim<typeof import('../src/session-watcher')>('../src/session-watcher').SessionWatcher
  })
  afterEach(() => {
    watcher.dispose()
    mock.timers.reset()
    fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true })
  })
  after(() => fs.rmSync(home, { recursive: true, force: true }))

  function watch(entries: unknown[]) {
    const agents = path.join(projectDir, SESSION_ID, 'subagents')
    fs.mkdirSync(agents, { recursive: true })
    fs.writeFileSync(path.join(agents, 'agent-a1.jsonl'), '')
    fs.writeFileSync(path.join(projectDir, `${SESSION_ID}.jsonl`), lines(entries))
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
    const events: AgentEvent[] = []
    watcher = new SessionWatcher()
    watcher.onEvent(e => events.push(e))
    watcher.start()
    return { events, ended: () => watcher.getActiveSessions()[0].status === 'completed' }
  }

  it('end after five minutes when nothing is running', () => {
    const { ended } = watch([prompt])
    mock.timers.tick(4 * MINUTE)
    assert.equal(ended(), false)
    mock.timers.tick(2 * MINUTE)
    assert.equal(ended(), true)
  })

  for (const [what, entries] of [
    ['a tool is pending', [prompt, call('Bash')]],
    ['a background agent is running', [prompt, call('Agent'), launched]],
  ] as const) {
    it(`stay open while ${what}, but not forever`, () => {
      const { events, ended } = watch([...entries])
      for (let i = 0; i < 6; i++) mock.timers.tick(10 * MINUTE)
      assert.equal(ended(), false)
      assert.equal(events.some(e => e.type === 'agent_complete'), false)
      for (let i = 0; i < 20; i++) mock.timers.tick(5 * MINUTE)
      assert.equal(ended(), true)
      assert.deepEqual(events.at(-1)?.payload, { name: 'orchestrator', sessionEnd: true })
    })
  }

  it('show the tool already pending when attached, and again in a reopened panel', () => {
    const { events } = watch([prompt, call('Bash')])
    const started = () => events.filter(e => e.type === 'tool_call_start').map(e => [e.payload.agent, e.payload.toolUseId])
    assert.deepEqual(started(), [['orchestrator', 't1']])
    events.length = 0
    watcher.replaySessionStart()
    assert.deepEqual(started(), [['orchestrator', 't1']])
  })

  it('complete the agents of a stopped Workflow run also after the panel was reopened', () => {
    const agents = path.join(projectDir, SESSION_ID, 'subagents', 'workflows', 'wf_one')
    fs.mkdirSync(agents, { recursive: true })
    fs.writeFileSync(path.join(agents, 'agent-x1.meta.json'), JSON.stringify({ description: 'Read docs' }))
    fs.writeFileSync(path.join(agents, 'agent-x1.jsonl'), lines([{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't5', name: 'Bash', input: {} }] } }]))
    const { events } = watch([prompt, call('Workflow'), { ...launched, toolUseResult: { status: 'async_launched', taskId: 'k1', runId: 'wf_one' } }])
    events.length = 0
    watcher.replaySessionStart()
    assert.deepEqual(events.filter(e => e.payload.name === 'Read docs').map(e => e.type), ['agent_spawn'])
    assert.deepEqual(events.filter(e => e.type === 'tool_call_start').map(e => e.payload.agent), ['Read docs'])

    fs.appendFileSync(path.join(projectDir, `${SESSION_ID}.jsonl`), lines([
      { type: 'queue-operation', operation: 'enqueue', content: '<task-notification>\n<task-id>k1</task-id>\n<status>killed</status>\n</task-notification>' },
    ]))
    const { readNewLines } = watcher as unknown as { readNewLines(sessionId: string): void }
    readNewLines.call(watcher, SESSION_ID)
    assert.deepEqual(events.filter(e => e.type === 'agent_complete').map(e => e.payload.name), ['Read docs'])
  })

  it('do not stay open for a pending tool once Claude Code reported SessionEnd', () => {
    const { ended } = watch([prompt, call('Bash')])
    watcher.closeSession(SESSION_ID)
    mock.timers.tick(6 * MINUTE)
    assert.equal(ended(), true)
  })
})

describe('quiet Codex sessions', () => {
  it('stay open while a tool is pending', () => {
    const now = new Date()
    const dir = path.join(home, '.codex', 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'rollout-2026-01-02T03-04-05-00000000-0000-4000-8000-000000000001.jsonl'), lines([
      { type: 'session_meta', payload: { cwd: '/repo' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"make"}', call_id: 'c1' } },
    ]))
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
    const watcher = new CodexSessionWatcher(null)
    try {
      watcher.start()
      mock.timers.tick(20 * MINUTE)
      assert.equal(watcher.getActiveSessions()[0].status, 'active')
      for (let i = 0; i < 24; i++) mock.timers.tick(5 * MINUTE)
      assert.equal(watcher.getActiveSessions()[0].status, 'completed')
    } finally {
      watcher.dispose()
      mock.timers.reset()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})
