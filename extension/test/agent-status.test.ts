/**
 * Agent status must follow real signals: what counts as waiting for the user,
 * when subagents finish, which tool calls failed, and when a session is over.
 * Runs the parser and the subagent watcher against invented transcripts on disk.
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { TranscriptParser, TranscriptParserDelegate } from '../src/transcript-parser'
import { SubagentWatcherDelegate, catchUpSubagents, emitRunningSubagents, readSubagentNewLines, scanSubagentsDir } from '../src/subagent-watcher'
import { AgentEvent, WatchedSession } from '../src/protocol'

const SESSION_ID = 'session-1'

function makeSession(root: string): WatchedSession {
  return {
    sessionId: SESSION_ID,
    filePath: path.join(root, `${SESSION_ID}.jsonl`),
    fileWatcher: null, pollTimer: null, fileSize: 0, fileTail: '',
    sessionStartTime: Date.now(),
    pendingToolCalls: new Map(),
    seenToolUseIds: new Set(),
    seenMessageHashes: new Set(),
    sessionDetected: true, sessionCompleted: false,
    lastActivityTime: Date.now(),
    inactivityTimer: null,
    subagentWatchers: new Map(),
    spawnedSubagents: new Set(),
    finishedSubagentIds: new Set(),
    workflowJournals: new Map(),
    inlineProgressAgents: new Set(),
    subagentsDirWatcher: null,
    subagentsDir: path.join(root, SESSION_ID, 'subagents'),
    label: 'Session', labelSet: true,
    model: null,
    modelDetectedAgents: new Map(),
    contextBreakdown: { systemPrompt: 0, userMessages: 0, toolResults: 0, reasoning: 0, subagentResults: 0 },
  }
}

// ─── Invented transcript entries ─────────────────────────────────────────────

const toolUse = (id: string, name: string, input: Record<string, unknown> = {}, messageId = `msg-${id}`) => ({
  type: 'assistant', uuid: `a-${id}`,
  message: { id: messageId, role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] },
})
const toolResult = (id: string, content: string, extra: { is_error?: boolean; toolUseResult?: unknown } = {}) => ({
  type: 'user', uuid: `r-${id}`,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...('is_error' in extra ? { is_error: extra.is_error } : {}) }] },
  ...(extra.toolUseResult ? { toolUseResult: extra.toolUseResult } : {}),
})
const says = (text: string, stopReason = 'end_turn') => ({
  type: 'assistant', uuid: `s-${text}`,
  message: { id: `msg-${text}`, role: 'assistant', model: 'claude-opus-5-5', stop_reason: stopReason, content: [{ type: 'text', text }] },
})
const launch = (id: string, agentId: string, description: string) => [
  toolUse(id, 'Agent', { description }),
  toolResult(id, 'Launched.', { toolUseResult: { isAsync: true, status: 'async_launched', agentId } }),
]
const notice = (taskId: string, toolUseId?: string, result = 'All done') => [
  '<task-notification>',
  `<task-id>${taskId}</task-id>`,
  ...(toolUseId ? [`<tool-use-id>${toolUseId}</tool-use-id>`] : []),
  '<status>completed</status>',
  `<result>${result}</result>`,
  '</task-notification>',
].join('\n')
const queued = (text: string, operation = 'enqueue') => ({ type: 'queue-operation', operation, content: text })
const attached = (text: string) => ({ type: 'attachment', attachment: { type: 'queued_command', prompt: text, commandMode: 'task-notification' } })
const interrupted = { type: 'user', uuid: 'i2', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }
const delivered = (text: string) => ({ type: 'user', uuid: 'n1', message: { role: 'user', content: text } })

const lines = (entries: unknown[]) => entries.map(e => JSON.stringify(e) + '\n').join('')

let root: string
let session: WatchedSession
let events: AgentEvent[]
let delegate: SubagentWatcherDelegate & TranscriptParserDelegate
let parser: TranscriptParser

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentradar-status-'))
  session = makeSession(root)
  events = []
  delegate = {
    emit: (event) => { events.push(event) },
    elapsed: () => 0,
    getSession: (id) => (id === SESSION_ID ? session : undefined),
    resetInactivityTimer: () => {},
    fireSessionLifecycle: () => {},
    emitContextUpdate: () => {},
    scanSubagents: (id) => catchUpSubagents(delegate, parser, id),
  }
  parser = new TranscriptParser(delegate)
})

afterEach(() => {
  mock.timers.reset()
  session.subagentsDirWatcher?.close()
  for (const state of session.subagentWatchers.values()) state.watcher?.close()
  fs.rmSync(root, { recursive: true, force: true })
})

function feed(...entries: unknown[]) {
  for (const entry of entries) {
    parser.processTranscriptLine(JSON.stringify(entry), 'orchestrator', session.pendingToolCalls, session.seenToolUseIds, SESSION_ID, session.seenMessageHashes)
  }
}

/** Append to a subagent transcript, without the watcher noticing yet. */
function appendAgent(rel: string, entries: unknown[], meta?: Record<string, unknown>): string {
  const file = path.join(session.subagentsDir!, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (meta) fs.writeFileSync(file.replace(/\.jsonl$/, '.meta.json'), JSON.stringify(meta))
  fs.appendFileSync(file, lines(entries))
  return file
}

const scan = () => scanSubagentsDir(delegate, parser, SESSION_ID)
const read = (file: string) => readSubagentNewLines(delegate, parser, file, SESSION_ID)
const ofType = (type: string) => events.filter(e => e.type === type)
const completed = () => ofType('agent_complete').map(e => e.payload.name)

describe('waiting for the user', () => {
  function subagentRunning(tool: string) {
    const file = appendAgent('agent-a1.jsonl', [says('Starting', 'tool_use')], { description: 'Build it' })
    scan()
    appendAgent('agent-a1.jsonl', [toolUse('t1', tool, { command: 'make all' })])
    read(file)
    return file
  }

  it('does not take a slow tool for a permission prompt', () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    subagentRunning('Bash')
    mock.timers.tick(60 * 60 * 1000)
    assert.deepEqual(ofType('permission_requested'), [])
  })

  it('reports tools that need an answer, again after other activity, and not once answered', () => {
    const file = subagentRunning('AskUserQuestion')
    assert.deepEqual(ofType('permission_requested').map(e => e.payload), [{ agent: 'Build it', message: 'Waiting for your answer' }])

    events.length = 0
    appendAgent('agent-a1.jsonl', [toolResult('t0', 'parallel call')])
    read(file)
    assert.equal(ofType('permission_requested').length, 1)

    events.length = 0
    appendAgent('agent-a1.jsonl', [toolResult('t1', 'Yes')])
    read(file)
    assert.equal(ofType('permission_requested').length, 0)
    assert.equal(ofType('tool_call_end').length, 1)
  })

  it('drops a call that was cut off once the conversation moves on', () => {
    feed(toolUse('t1', 'AskUserQuestion', {}, 'msg-1'), toolUse('t2', 'Read', {}, 'msg-1'))
    assert.equal(session.pendingToolCalls.size, 2)
    feed(says('Resumed'))
    assert.equal(session.pendingToolCalls.size, 0)
  })
})

describe('end of a turn', () => {
  it('makes the agent idle, also when the user interrupts it', () => {
    feed(says('Let me look', 'tool_use'))
    assert.equal(ofType('agent_idle').length, 0)
    feed(says('Done'))
    assert.deepEqual(ofType('agent_idle').map(e => e.payload), [{ name: 'orchestrator' }])
    feed({ type: 'user', uuid: 'i1', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
    assert.equal(ofType('agent_idle').length, 2)
  })

  it('is seen when attaching to a session that already finished its turn', () => {
    const history = [delivered('Fix login'), says('Done')]
    fs.writeFileSync(session.filePath, lines(history))
    parser.emitCatchUpEntries(parser.prescanExistingContent(session.filePath, fs.statSync(session.filePath).size, session), session, SESSION_ID)
    assert.equal(events.at(-1)?.type, 'agent_idle')
  })
})

describe('background agents', () => {
  it('completes the right agent once, at the queue entry, however often it is logged', () => {
    feed(...launch('t1', 'a1', 'Find callers'), ...launch('t2', 'a2', 'Write tests'))
    const text = notice('a2', 't2')
    feed(queued(text))
    assert.deepEqual(completed(), ['Write tests'])
    feed(queued(text, 'remove'), attached(text), delivered(text))
    assert.deepEqual(completed(), ['Write tests'])
    feed(attached(notice('a1', 't1')))
    assert.deepEqual(completed(), ['Write tests', 'Find callers'])
  })

  it('ignores progress events and other background tasks', () => {
    feed(...launch('t1', 'a1', 'Find callers'))
    feed(queued('<task-notification>\n<task-id>a1</task-id>\n<summary>still going</summary>\n</task-notification>'))
    feed(queued(notice('b7', 't-bash')))
    assert.deepEqual(completed(), [])
  })

  it('reads the last transcript lines before completing the agent', () => {
    const file = appendAgent('agent-a1.jsonl', [says('Starting', 'tool_use')], { description: 'Find callers' })
    feed(...launch('t1', 'a1', 'Find callers'))
    scan()
    appendAgent('agent-a1.jsonl', [toolUse('t9', 'Read'), toolResult('t9', 'x'), says('Found them')])
    feed(queued(notice('a1', 't1')))
    assert.equal(events.at(-1)?.type, 'agent_complete')
    events.length = 0
    read(file)
    assert.deepEqual(events, [])
  })

  it('brings a resumed agent back and completes it again by its task id', () => {
    const file = appendAgent('agent-a1.jsonl', [says('Starting', 'tool_use')], { description: 'Find callers' })
    feed(...launch('t1', 'a1', 'Find callers'))
    scan()
    feed(queued(notice('a1', 't1')))
    appendAgent('agent-a1.jsonl', [{ type: 'last-prompt' }])
    read(file)
    assert.equal(ofType('agent_spawn').length, 1, 'metadata does not resume it')

    appendAgent('agent-a1.jsonl', [delivered('One more thing')])
    read(file)
    assert.equal(ofType('agent_spawn').length, 2)
    feed(delivered(notice('a1', 't1'))) // the first notification, delivered late
    assert.equal(completed().length, 1)
    feed(queued(notice('a1', undefined, 'Done again')))
    assert.deepEqual(completed(), ['Find callers', 'Find callers'])
  })

  it('keeps a node shared by two agents of the same name until both finished', () => {
    feed(...launch('t1', 'a1', 'Review'), ...launch('t2', 'a2', 'Review'))
    feed(queued(notice('a1', 't1')))
    assert.deepEqual(completed(), [])
    feed(queued(notice('a2', 't2')))
    assert.deepEqual(completed(), ['Review'])
    feed(...launch('t3', 'a3', 'Review'))
    assert.equal(ofType('agent_spawn').length, 2, 'a later agent of that name gets a node again')
  })

  it('shows agents still running when attaching, not finished or long dead ones', () => {
    fs.writeFileSync(session.filePath, lines([
      ...launch('t1', 'a1', 'Finished'), queued(notice('a1', 't1')),
      ...launch('t2', 'a2', 'Running'), ...launch('t3', 'a3', 'Cut off'),
    ]))
    appendAgent('agent-a2.jsonl', [says('Working', 'tool_use')], { description: 'Running' })
    const dead = appendAgent('agent-a3.jsonl', [toolUse('t8', 'Bash')], { description: 'Cut off' })
    const yesterday = Date.now() / 1000 - 24 * 60 * 60
    fs.utimesSync(dead, yesterday, yesterday)
    parser.prescanExistingContent(session.filePath, fs.statSync(session.filePath).size, session)
    emitRunningSubagents(delegate, parser, session)
    scan()
    assert.deepEqual(ofType('agent_spawn').map(e => e.payload.name), ['Running'])
    assert.equal(parser.runningLaunches(SESSION_ID).length, 1)
  })
})

describe('the last lines of a finished agent, written after its finish was recorded', () => {
  const tail = [toolResult('t9', 'ok'), says('Found them'), interrupted]

  function startAgent(rel: string) {
    const file = appendAgent(rel, [says('Starting', 'tool_use')], { description: 'Helper' })
    scan()
    appendAgent(rel, [toolUse('t9', 'Read')])
    read(file)
    return () => {
      assert.deepEqual(completed(), ['Helper'])
      events.length = 0
      appendAgent(rel, tail)
      read(file)
      assert.deepEqual(events, [])
      assert.equal(parser.runningLaunches(SESSION_ID).length, 0)
    }
  }

  it('do not bring back a foreground agent', () => {
    feed(toolUse('t1', 'Agent', { description: 'Helper' }))
    const appendTail = startAgent('agent-a1.jsonl')
    feed(toolResult('t1', 'Result', { toolUseResult: { status: 'completed', agentId: 'a1' } }))
    appendTail()
  })

  it('do not bring back a background agent', () => {
    feed(...launch('t1', 'a1', 'Helper'))
    const appendTail = startAgent('agent-a1.jsonl')
    feed(queued(notice('a1', 't1')))
    appendTail()
  })

  it('do not bring back a Workflow agent', () => {
    const appendTail = startAgent('workflows/wf_one/agent-x1.jsonl')
    fs.writeFileSync(path.join(session.subagentsDir!, 'workflows/wf_one/journal.jsonl'), lines([{ type: 'result', agentId: 'x1' }]))
    scan()
    appendTail()
  })

  it('do bring back an agent that was only given up as abandoned', () => {
    feed(...launch('t1', 'a1', 'Helper'))
    const file = appendAgent('agent-a1.jsonl', [says('Starting', 'tool_use')], { description: 'Helper' })
    scan()
    parser.settleSession(session)
    events.length = 0
    appendAgent('agent-a1.jsonl', [says('Still here', 'tool_use')])
    read(file)
    assert.equal(ofType('agent_spawn').length, 1)
    assert.equal(parser.runningLaunches(SESSION_ID).length, 1)
  })
})

describe('background agents launched by a subagent', () => {
  const parentMeta = { description: 'Parent', toolUseId: 't1', spawnDepth: 1 }
  const childMeta = { description: 'Child', toolUseId: 't2', spawnDepth: 2 }
  // Subagent transcripts have no toolUseResult
  const childLaunch = [toolUse('t2', 'Agent', { description: 'Child', run_in_background: true }), toolResult('t2', 'Launched.')]
  // How a notification reaches a subagent whose turn had ended
  const wakeUp = (text: string) => ({ ...delivered(`Not typed by the user.\n\n${text}`), isMeta: true, origin: { kind: 'task-notification' } })
  // Named so that a plain directory listing has the child first
  const parentFile = 'agent-p1.jsonl'
  const childFile = 'agent-c1.jsonl'

  it('complete at their own finish, not at the launch', () => {
    feed(...launch('t1', 'p1', 'Parent'))
    const parent = appendAgent(parentFile, [says('Starting', 'tool_use')], parentMeta)
    scan()
    appendAgent(parentFile, childLaunch)
    read(parent)
    assert.deepEqual(completed(), [])

    const child = appendAgent(childFile, [delivered('Do it')], childMeta)
    scan()
    appendAgent(childFile, [says('Working', 'tool_use')])
    read(child)
    assert.deepEqual(completed(), [])
    assert.equal(ofType('agent_spawn').filter(e => e.payload.name === 'Child').length, 1)

    appendAgent(parentFile, [attached(notice('c1', 't2'))])
    read(parent)
    assert.deepEqual(completed(), ['Child'])
    assert.deepEqual(parser.runningLaunches(SESSION_ID).map(l => l.childName), ['Parent'])

    appendAgent(childFile, [delivered('One more thing')])
    read(child)
    assert.equal(parser.runningLaunches(SESSION_ID).length, 2)
    appendAgent(parentFile, [wakeUp(notice('c1', undefined, 'Done again'))])
    read(parent)
    assert.deepEqual(completed(), ['Child', 'Child'])
  })

  it('complete at the result when they ran in the foreground, or when the launch failed', () => {
    const parent = appendAgent(parentFile, [says('Starting', 'tool_use')], parentMeta)
    scan()
    appendAgent(parentFile, [
      toolUse('t2', 'Agent', { description: 'Child' }), toolResult('t2', 'All done'),
      toolUse('t3', 'Agent', { description: 'Other', run_in_background: true }), toolResult('t3', 'No such type', { is_error: true }),
    ])
    read(parent)
    assert.deepEqual(completed(), ['Child', 'Other'])
  })

  it('are shown under their parent when attaching, and can still complete', () => {
    fs.writeFileSync(session.filePath, lines(launch('t1', 'p1', 'Parent')))
    const parent = appendAgent(parentFile, childLaunch, parentMeta)
    appendAgent(childFile, [says('Working', 'tool_use')], childMeta)
    parser.prescanExistingContent(session.filePath, fs.statSync(session.filePath).size, session)
    emitRunningSubagents(delegate, parser, session)
    scan()
    assert.deepEqual(ofType('agent_spawn').map(e => [e.payload.name, e.payload.parent]), [['Parent', 'orchestrator'], ['Child', 'Parent']])
    appendAgent(parentFile, [attached(notice('c1', 't2'))])
    read(parent)
    assert.deepEqual(completed(), ['Child'])
  })
})

describe('attaching in the middle of the work', () => {
  function attach(...history: unknown[]) {
    fs.writeFileSync(session.filePath, lines(history))
    parser.prescanExistingContent(session.filePath, fs.statSync(session.filePath).size, session)
    emitRunningSubagents(delegate, parser, session)
    scan()
  }

  it('shows the tool a subagent is running and matches its result', () => {
    const file = appendAgent('agent-a1.jsonl', [toolUse('t7', 'Read'), toolResult('t7', 'x'), toolUse('t8', 'Bash', { command: 'make' })], { description: 'Build', toolUseId: 't1' })
    attach(...launch('t1', 'a1', 'Build'))
    assert.deepEqual(ofType('tool_call_start').map(e => [e.payload.agent, e.payload.toolUseId, e.payload.args]), [['Build', 't8', 'make']])
    appendAgent('agent-a1.jsonl', [toolResult('t8', 'Exit code 2', { is_error: true })])
    read(file)
    assert.deepEqual(ofType('tool_call_end').map(e => [e.payload.toolUseId, e.payload.isError]), [['t8', true]])
  })

  it('shows an agent that works on a second prompt after it had finished once', () => {
    const at = (minute: number, entry: object) => ({ ...entry, timestamp: `2026-01-02T03:0${minute}:00.000Z` })
    // An agent can start with several prompts, and end on a tool result
    const firstTurn = [at(1, delivered('Do it')), at(1, delivered('Some context')), at(2, toolUse('t7', 'Read')), at(2, toolResult('t7', 'x'))]
    appendAgent('agent-a1.jsonl', [...firstTurn, at(4, delivered('And this')), at(4, toolUse('t8', 'Bash'))], { description: 'Resumed', toolUseId: 't1' })
    appendAgent('agent-a2.jsonl', firstTurn, { description: 'Finished', toolUseId: 't2' })
    attach(...launch('t1', 'a1', 'Resumed'), ...launch('t2', 'a2', 'Finished'),
      at(3, queued(notice('a1', 't1'))), at(3, queued(notice('a2', 't2'))), at(5, attached(notice('a1', 't1'))))
    assert.deepEqual(ofType('agent_spawn').map(e => e.payload.name), ['Resumed'])
    feed(queued(notice('a1', undefined, 'Done again')))
    assert.deepEqual(completed(), ['Resumed'])
  })
})

describe('background Workflow runs', () => {
  const run = (runId: string, taskId: string) => ({ status: 'async_launched', taskId, runId })
  const agentIn = (runId: string, id: string, description: string) =>
    appendAgent(`workflows/${runId}/agent-${id}.jsonl`, [toolUse(`t-${id}`, 'Bash')], { agentType: 'workflow-subagent', description })
  const journal = (runId: string, entry: unknown) =>
    fs.appendFileSync(path.join(session.subagentsDir!, 'workflows', runId, 'journal.jsonl'), lines([entry]))

  it('completes each agent when the journal has its result, the rest when the run ends', () => {
    feed(toolUse('w1', 'Workflow'), toolUse('w2', 'Workflow', {}, 'msg-w1'))
    agentIn('wf_one', 'x1', 'Read docs')
    agentIn('wf_one', 'x2', 'Read code')
    agentIn('wf_two', 'y1', 'Other run')
    scan()
    feed(toolResult('w1', 'Launched.', { toolUseResult: run('wf_one', 'k1') }))
    feed(toolResult('w2', 'Launched.', { toolUseResult: run('wf_two', 'k2') }))
    assert.deepEqual(completed(), [], 'the launch is not the finish')

    journal('wf_one', { type: 'started', key: 'x', agentId: 'x1' })
    scan()
    assert.deepEqual(completed(), [])
    journal('wf_one', { type: 'result', key: 'x', agentId: 'x1', result: 'ok' })
    scan()
    assert.deepEqual(completed(), ['Read docs'])

    feed(queued(notice('k1', 'w1')), attached(notice('k1', 'w1')))
    assert.deepEqual(completed(), ['Read docs', 'Read code'])
  })

  const stop = (id: string, taskId: string) => [
    toolUse(id, 'TaskStop', { task_id: taskId }),
    toolResult(id, 'Stopped.', { toolUseResult: { task_id: taskId, task_type: 'local_workflow' } }),
  ]

  it('end when stopped, so that agents of the same name in the next run can complete', () => {
    feed(toolUse('w1', 'Workflow'), toolResult('w1', 'Launched.', { toolUseResult: run('wf_one', 'k1') }))
    agentIn('wf_one', 'x1', 'Read docs')
    scan()
    feed(toolUse('s0', 'TaskStop', { task_id: 'k1' }), toolResult('s0', 'No such task', { is_error: true }))
    assert.deepEqual(completed(), [], 'a failed stop ends nothing')
    feed(...stop('s1', 'k1'))
    assert.deepEqual(completed(), ['Read docs'])
    assert.equal(parser.runningLaunches(SESSION_ID).length, 0)

    feed(toolUse('w2', 'Workflow'), toolResult('w2', 'Launched.', { toolUseResult: run('wf_two', 'k2') }))
    agentIn('wf_two', 'y1', 'Read docs')
    scan()
    journal('wf_two', { type: 'result', key: 'y', agentId: 'y1', result: 'ok' })
    scan()
    assert.deepEqual(completed(), ['Read docs', 'Read docs'])
  })

  it('stopped before attaching are not taken for running', () => {
    fs.writeFileSync(session.filePath, lines([
      toolUse('w1', 'Workflow'), toolResult('w1', 'Launched.', { toolUseResult: run('wf_one', 'k1') }), ...stop('s1', 'k1'),
    ]))
    agentIn('wf_one', 'x1', 'Read docs')
    parser.prescanExistingContent(session.filePath, fs.statSync(session.filePath).size, session)
    scan()
    assert.equal(parser.runningLaunches(SESSION_ID).length, 0)
    assert.deepEqual(ofType('agent_spawn'), [])
  })
})

describe('tool errors', () => {
  const lastEnd = () => ofType('tool_call_end').at(-1)!.payload

  it('come from is_error, not from words in the output', () => {
    feed(toolUse('t1', 'Bash'), toolResult('t1', 'error: 0 failed, not found: 0', { is_error: false }))
    assert.equal(lastEnd().isError, undefined)
    feed(toolUse('t2', 'Read'), toolResult('t2', 'throw new Error("fatal: nope")'))
    assert.equal(lastEnd().isError, undefined)
    feed(toolUse('t3', 'Bash'), toolResult('t3', 'Exit code 1', { is_error: true }))
    assert.equal(lastEnd().isError, true)
    assert.equal(lastEnd().errorMessage, 'Exit code 1')
  })
})
