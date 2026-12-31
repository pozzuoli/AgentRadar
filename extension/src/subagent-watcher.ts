/**
 * Subagent file watching logic extracted from SessionWatcher.
 *
 * Manages per-session subagent JSONL file discovery, tailing, and event emission.
 *
 * When inline progress events are active for a subagent (tracked via
 * session.inlineProgressAgents), the file watcher still tracks file position
 * but skips event emission to avoid duplicates. This allows seamless fallback
 * to file-based watching on reconnection when inline progress is no longer flowing.
 */

import * as fs from 'fs'
import * as path from 'path'
import { AgentEventEmitter, SubagentState, TranscriptEntry, WatchedSession, emitSubagentSpawn } from './protocol'
import { ABANDONED_TIMEOUT_MS, SESSION_ID_DISPLAY, ORCHESTRATOR_NAME, SUBAGENT_ID_SUFFIX_LENGTH, generateSubagentFallbackName, resolveSubagentChildName } from './constants'
import { readNewFileLines } from './fs-utils'
import { TranscriptParser, isPrompt, subagentIdFromPath } from './transcript-parser'
import { reportWaitingForUser } from './permission-detection'
import { createLogger } from './logger'

const log = createLogger('SubagentWatcher')

export interface SubagentWatcherDelegate extends AgentEventEmitter {
  getSession(sessionId: string): WatchedSession | undefined
  resetInactivityTimer(sessionId: string): void
}

/** Read a transcript's .meta.json sidecar (older Claude Code versions write none). */
function readMeta(jsonlPath: string): Record<string, unknown> {
  try {
    const meta: unknown = JSON.parse(fs.readFileSync(jsonlPath.replace(/\.jsonl$/, '.meta.json'), 'utf-8'))
    return meta && typeof meta === 'object' ? meta as Record<string, unknown> : {}
  } catch { return {} }
}

/**
 * Resolve the subagent's name from its .meta.json sidecar file.
 * Falls back to generateSubagentFallbackName if the meta file is missing or unreadable.
 *
 * For agents that carry no descriptive name in their meta (e.g. Workflow
 * subagents, whose meta is just `{"agentType":"workflow-subagent"}`), we derive
 * a stable name from the transcript file's own id (agent-<hash>.jsonl) so each
 * one renders as a distinct node instead of colliding on a generic label.
 */
function resolveNameFromMeta(jsonlPath: string, meta: Record<string, unknown>, fallbackIndex: number): string {
  // Stable id from the filename, e.g. "agent-a0fb14872db487d5b" → "a0fb14872db487d5b"
  const fileId = path.basename(jsonlPath, '.jsonl')
  const agentId = fileId.replace(/^agent-/, '')
  const name = resolveSubagentChildName(meta)
  if (name && name !== 'subagent') return name
  // No descriptive name (e.g. Workflow subagents: {"agentType":"workflow-subagent"}).
  // Use the same `<agentType>-<id suffix>` convention as the SubagentStop hook
  // (hook-server.ts) so hook-emitted completion events resolve to this node.
  if (typeof meta.agentType === 'string' && meta.agentType) {
    return `${meta.agentType}-${agentId.slice(-SUBAGENT_ID_SUFFIX_LENGTH)}`
  }
  return generateSubagentFallbackName(agentId, fallbackIndex)
}

/** Recursively collect every agent-*.jsonl transcript under a subagents directory.
 *  Newer Claude Code nests Workflow subagents under
 *  `subagents/workflows/wf_<id>/agent-*.jsonl`, so a flat readdir misses them.
 *  Other .jsonl files in the tree (e.g. the workflow `journal.jsonl`) are not
 *  agent transcripts and would otherwise render as bogus subagent nodes. */
export function collectSubagentJsonlFiles(dir: string): string[] {
  const found: string[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch { return found }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...collectSubagentJsonlFiles(full))
    } else if (entry.isFile() && entry.name.startsWith('agent-') && entry.name.endsWith('.jsonl')) {
      found.push(full)
    }
  }
  return found
}

/** Newest mtime (ms) across every *.jsonl under a subagents directory, recursively.
 *  Used for session-liveness checks: a session whose main transcript is stale may
 *  still be running Workflow subagents that only write under
 *  `subagents/workflows/wf_<id>/`. Deliberately includes non-agent files like the
 *  workflow `journal.jsonl` — during a run it is often the most recently written
 *  file, and any write under the tree means the session is alive.
 *  Returns 0 if the directory is missing or has no .jsonl files. */
export function newestSubagentMtime(dir: string): number {
  let newest = 0
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch { return newest }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = newestSubagentMtime(full)
      if (sub > newest) newest = sub
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const mt = fs.statSync(full).mtimeMs
        if (mt > newest) newest = mt
      } catch { /* file may vanish mid-scan */ }
    }
  }
  return newest
}

/** Scan the subagents directory for new JSONL files and start tailing them */
export function scanSubagentsDir(
  delegate: SubagentWatcherDelegate,
  parser: TranscriptParser,
  sessionId: string,
): void {
  const session = delegate.getSession(sessionId)
  if (!session || !session.subagentsDir) return

  // Start watching the directory tree once it exists. Try a recursive watch
  // first (supported on Windows/macOS) so nested workflow subagent files are
  // detected promptly; fall back to a flat watch on platforms without recursive
  // support (Linux). Either way the POLL_FALLBACK_MS poll re-scans recursively.
  if (!session.subagentsDirWatcher && fs.existsSync(session.subagentsDir)) {
    const onChange = () => scanSubagentsDir(delegate, parser, sessionId)
    try {
      session.subagentsDirWatcher = fs.watch(session.subagentsDir, { recursive: true }, onChange)
    } catch {
      try {
        session.subagentsDirWatcher = fs.watch(session.subagentsDir, onChange)
      } catch (err) { log.debug('Subagent dir watch failed:', err) }
    }
  }

  const subDir = session.subagentsDir
  if (!fs.existsSync(subDir)) return

  try {
    // Recurse — Workflow subagents live under subagents/workflows/wf_<id>/.
    const files = collectSubagentJsonlFiles(subDir)
    const runDirs = new Set(files.map(f => path.dirname(f)).filter(d => path.basename(path.dirname(d)) === 'workflows'))
    for (const runDir of runDirs) readWorkflowJournal(delegate, parser, runDir, sessionId)
    startWatchingNewFiles(delegate, parser, files, session)
  } catch (err) { log.debug('Subagent dir scan failed:', err) }
}

/** Start tailing the files not watched yet, an agent before the ones it launched. */
function startWatchingNewFiles(
  delegate: SubagentWatcherDelegate,
  parser: TranscriptParser,
  files: readonly string[],
  session: WatchedSession,
): void {
  const depth = (meta: Record<string, unknown>) => (typeof meta.spawnDepth === 'number' ? meta.spawnDepth : 0)
  const added = files.filter(filePath => !session.subagentWatchers.has(filePath))
    .map(filePath => ({ filePath, meta: readMeta(filePath) }))
    .sort((a, b) => depth(a.meta) - depth(b.meta))
  for (const { filePath, meta } of added) startWatchingSubagentFile(delegate, parser, filePath, meta, session)
}

/** Pick up new subagent transcripts and everything written to the known ones. */
export function catchUpSubagents(delegate: SubagentWatcherDelegate, parser: TranscriptParser, sessionId: string): void {
  scanSubagentsDir(delegate, parser, sessionId)
  const session = delegate.getSession(sessionId)
  for (const filePath of [...session?.subagentWatchers.keys() ?? []]) {
    readSubagentNewLines(delegate, parser, filePath, sessionId)
  }
}

/** Complete the Workflow agents whose result was added to the run's `journal.jsonl`.
 *  It records each agent's finish while the rest of the run goes on. */
function readWorkflowJournal(
  delegate: SubagentWatcherDelegate,
  parser: TranscriptParser,
  runDir: string,
  sessionId: string,
): void {
  const session = delegate.getSession(sessionId)
  if (!session) return
  const journalPath = path.join(runDir, 'journal.jsonl')
  const position = session.workflowJournals.get(journalPath) ?? { fileSize: 0, fileTail: '' }
  const result = readNewFileLines(journalPath, position.fileSize, position.fileTail)
  if (!result) return
  session.workflowJournals.set(journalPath, { fileSize: result.newSize, fileTail: result.tail })

  for (const line of result.lines) {
    let entry: { type?: unknown; agentId?: unknown }
    try { entry = JSON.parse(line) } catch { continue }
    if (entry?.type !== 'result' || typeof entry.agentId !== 'string') continue
    const filePath = path.join(runDir, `agent-${entry.agentId}.jsonl`)
    // Its last entries first, so they don't bring the completed node back
    readSubagentNewLines(delegate, parser, filePath, sessionId)
    const state = session.subagentWatchers.get(filePath)
    if (state) parser.completeWorkflowSubagent(filePath, state, session, ORCHESTRATOR_NAME)
    session.finishedSubagentIds.add(entry.agentId)
  }
}

/** Show the subagents already running when a session is attached. Launches whose
 *  transcript has been quiet for hours were cut off without a notification. */
export function emitRunningSubagents(delegate: SubagentWatcherDelegate, parser: TranscriptParser, session: WatchedSession): void {
  const subagentsDir = path.join(path.dirname(session.filePath), session.sessionId, 'subagents')
  for (const launch of parser.runningLaunches(session.sessionId)) {
    let lastWrite = Date.now()
    if (launch.runId) {
      lastWrite = newestSubagentMtime(path.join(subagentsDir, 'workflows', launch.runId))
    } else if (launch.taskId) {
      lastWrite = fileMtime(path.join(subagentsDir, `agent-${launch.taskId}.jsonl`))
    }
    if (Date.now() - lastWrite > ABANDONED_TIMEOUT_MS) {
      parser.settleLaunch(launch, session)
    } else if (launch.childName && !session.spawnedSubagents.has(launch.childName)) {
      session.spawnedSubagents.add(launch.childName)
      emitSubagentSpawn(delegate, launch.parent, launch.childName, launch.childName, session.sessionId)
    }
  }
}

function fileMtime(filePath: string): number {
  try { return fs.statSync(filePath).mtimeMs } catch { return 0 }
}

/** Whether a line shows that a finished agent is working again. Its last entries can
 *  be written shortly after its finish was recorded elsewhere, so it takes a new
 *  prompt. An agent only given up as abandoned can also just carry on. */
function resumesAgent(line: string, abandoned: boolean): boolean {
  try {
    const entry = JSON.parse(line) as TranscriptEntry
    return isPrompt(entry) || (abandoned && entry.type === 'assistant')
  } catch { return false }
}

/**
 * Watch agent transcripts in subagent folders other than `session.subagentsDir`.
 * Older Claude Code versions kept a session's transcript in place after it
 * entered a worktree but wrote its subagents under the worktree's project folder.
 */
export function scanExtraSubagentDirs(
  delegate: SubagentWatcherDelegate,
  parser: TranscriptParser,
  sessionId: string,
  dirs: readonly string[],
): void {
  const session = delegate.getSession(sessionId)
  if (!session) return
  for (const dir of dirs) {
    startWatchingNewFiles(delegate, parser, collectSubagentJsonlFiles(dir), session)
  }
}

/**
 * Re-key subagent watchers after their folder moved from `fromDir` to `toDir`,
 * keeping each one's read offset so nothing is skipped or replayed.
 */
export function moveSubagentWatchers(
  delegate: SubagentWatcherDelegate,
  parser: TranscriptParser,
  sessionId: string,
  fromDir: string,
  toDir: string,
): void {
  const session = delegate.getSession(sessionId)
  if (!session) return
  for (const [oldPath, state] of [...session.subagentWatchers]) {
    const rel = path.relative(fromDir, oldPath)
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue
    const newPath = path.join(toDir, rel)
    state.watcher?.close()
    state.watcher = null
    session.subagentWatchers.delete(oldPath)
    // Already picked up at its new path by a scan that ran mid-move
    if (session.subagentWatchers.has(newPath)) continue
    session.subagentWatchers.set(newPath, state)
    try {
      state.watcher = fs.watch(newPath, () => {
        readSubagentNewLines(delegate, parser, newPath, sessionId)
      })
    } catch (err) { log.debug('Subagent file watch failed:', err) }
  }
}

function startWatchingSubagentFile(
  delegate: SubagentWatcherDelegate,
  parser: TranscriptParser,
  filePath: string,
  meta: Record<string, unknown>,
  session: WatchedSession,
): void {
  const { sessionId } = session
  const toolUseId = typeof meta.toolUseId === 'string' ? meta.toolUseId : undefined
  const launch = parser.linkLaunch(filePath, toolUseId, session)

  // Resolve name from the launch or meta file (deterministic, no queue race)
  const agentName = launch?.childName ?? resolveNameFromMeta(filePath, meta, session.subagentWatchers.size + 1)
  log.info(`Tailing subagent: ${path.basename(filePath)} as "${agentName}" (session ${sessionId.slice(0, SESSION_ID_DISPLAY)})`)

  const state: SubagentState = {
    watcher: null,
    fileSize: 0,
    fileTail: '',
    agentName,
    pendingToolCalls: new Map(),
    seenToolUseIds: new Set(),
    spawnEmitted: false,
    completed: parser.isFinishedSubagent(filePath, session),
    toolUseId,
  }
  session.subagentWatchers.set(filePath, state)

  // Pre-scan existing content for dedup IDs, the calls still pending and the
  // agents launched from here.
  let lastPromptAt: string | undefined
  try {
    const existing = readNewFileLines(filePath, 0)
    for (const line of existing?.lines ?? []) {
      try {
        const entry = JSON.parse(line) as TranscriptEntry
        parser.prescanToolActivity(entry, agentName, state.pendingToolCalls, state.seenToolUseIds, session)
        if (isPrompt(entry)) lastPromptAt = entry.timestamp
      } catch { /* skip unparseable subagent transcript lines */ }
    }
    if (existing) {
      state.fileSize = existing.newSize
      state.fileTail = existing.tail
    }
  } catch (err) { log.debug('Subagent initial read failed:', err) }

  // An agent that finished, or was cut off hours ago, can still have an unmatched call
  const isStale = Date.now() - fileMtime(filePath) >= ABANDONED_TIMEOUT_MS
  if (state.completed && !isStale && launch?.finishedAt && lastPromptAt && Date.parse(lastPromptAt) > Date.parse(launch.finishedAt)) {
    // Resumed after its last recorded finish
    state.completed = false
    parser.markSubagentResumed(filePath, session)
  }
  if (isStale && launch?.running) parser.settleLaunch(launch, session)
  if (state.completed || isStale) state.pendingToolCalls.clear()

  // Only emit spawn for subagents that are still active AND haven't already
  // been spawned by the transcript parser.
  const alreadySpawned = session.spawnedSubagents.has(agentName)
  const isRunning = !state.completed && !isStale && (state.pendingToolCalls.size > 0 || launch?.running === true)
  state.spawnEmitted = isRunning || alreadySpawned
  if (isRunning && !alreadySpawned) {
    session.spawnedSubagents.add(agentName)
    emitSubagentSpawn(delegate, launch?.parent ?? ORCHESTRATOR_NAME, agentName, agentName, sessionId)
  }
  if (isRunning && !session.inlineProgressAgents.has(agentName)) {
    parser.emitPendingToolCalls(agentName, state.pendingToolCalls, sessionId)
    reportWaitingForUser(delegate, agentName, state.pendingToolCalls, sessionId)
  }

  // Watch for new content
  try {
    state.watcher = fs.watch(filePath, () => {
      readSubagentNewLines(delegate, parser, filePath, sessionId)
    })
  } catch (err) { log.debug('Subagent file watch failed:', err) }
}

export function readSubagentNewLines(
  delegate: SubagentWatcherDelegate,
  parser: TranscriptParser,
  filePath: string,
  sessionId: string,
): void {
  const session = delegate.getSession(sessionId)
  if (!session) return
  const state = session.subagentWatchers.get(filePath)
  if (!state) return

  const result = readNewFileLines(filePath, state.fileSize, state.fileTail)
  if (!result) return
  state.fileSize = result.newSize
  state.fileTail = result.tail

  // Keep the main session alive while subagents are working
  delegate.resetInactivityTimer(sessionId)

  // If inline progress events are handling this subagent, skip event emission
  // from the file watcher to avoid duplicates. We still advance fileSize above
  // so that if inline progress stops (e.g. reconnection), we resume from the
  // correct position without re-emitting old events.
  if (session.inlineProgressAgents.has(state.agentName)) return

  // The agent had finished but its transcript is being written again. If it was
  // resumed, revive its node, mirroring how the orchestrator node is resurrected
  // in resetInactivityTimer.
  let { lines } = result
  if (state.completed) {
    const resumedAt = lines.findIndex(line => resumesAgent(line, state.abandoned === true))
    const trailing = resumedAt < 0 ? lines : lines.slice(0, resumedAt)
    for (const line of trailing) parser.processTrailingLine(line, sessionId)
    if (resumedAt < 0) return
    lines = lines.slice(resumedAt)
    state.completed = false
    state.abandoned = false
    state.spawnEmitted = false
    parser.markSubagentResumed(filePath, session)
  }

  // Lazily emit spawn on first new content if not already emitted
  if (!state.spawnEmitted) {
    state.spawnEmitted = true
    if (!session.spawnedSubagents.has(state.agentName)) {
      session.spawnedSubagents.add(state.agentName)
      emitSubagentSpawn(delegate, ORCHESTRATOR_NAME, state.agentName, state.agentName, sessionId)
    }
  }

  for (const line of lines) {
    parser.processTranscriptLine(line, state.agentName, state.pendingToolCalls, state.seenToolUseIds, sessionId)
  }

  reportWaitingForUser(delegate, state.agentName, state.pendingToolCalls, sessionId)
}
