/**
 * Transcript parsing logic extracted from SessionWatcher.
 *
 * Parses JSONL transcript lines and emits AgentEvents via a delegate,
 * keeping the parsing logic decoupled from file-watching concerns.
 */

import * as path from 'path'
import {
  AgentEvent, PendingToolCall, SubagentState, WatchedSession,
  TranscriptEntry, ToolUseBlock, ToolResultBlock,
  emitSubagentSpawn,
} from './protocol'
import { readFileChunk } from './fs-utils'
import {
  PREVIEW_MAX, ARGS_MAX, RESULT_MAX, MESSAGE_MAX,
  SESSION_LABEL_MAX, SESSION_LABEL_TRUNCATED,
  CHILD_NAME_MAX,
  HASH_PREFIX_MAX,
  ORCHESTRATOR_NAME,
  FAILED_RESULT_MAX,
  SYSTEM_CONTENT_PREFIXES,
  generateSubagentFallbackName,
  resolveSubagentChildName,
} from './constants'
import { summarizeInput, summarizeResult, extractInputData, buildDiscovery } from './tool-summarizer'
import { estimateTokensFromContent, estimateTokensFromText } from './token-estimator'
import { createLogger } from './logger'

const log = createLogger('TranscriptParser')

export interface TranscriptParserDelegate {
  emit(event: AgentEvent, sessionId?: string): void
  elapsed(sessionId?: string): number
  getSession(sessionId: string): WatchedSession | undefined
  fireSessionLifecycle(event: { type: 'started' | 'ended' | 'updated'; sessionId: string; label: string }): void
  emitContextUpdate(agentName: string, session: WatchedSession, sessionId?: string): void
  /** Catch up with the session's subagent transcripts (new files and new lines).
   *  Called before a subagent is completed, so its last entries don't arrive
   *  after its completion and bring it back. */
  scanSubagents?(sessionId: string): void
}

/** Type guard: check if a value is a non-null object */
function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object'
}

/** Safely extract trimmed text from a text block */
function safeText(block: unknown): string {
  if (!isRecord(block)) return ''
  return String(block.text || '').trim()
}

/** Safely extract trimmed thinking content from a thinking block */
function safeThinking(block: unknown): string {
  if (!isRecord(block)) return ''
  return String(block.thinking || '').trim()
}

/** Returns the signature string if a thinking block is redacted
 *  (plaintext stripped but signature present, as Opus 4.7+ does), else null. */
function redactedThinkingSignature(block: unknown): string | null {
  if (!isRecord(block)) return null
  if (String(block.thinking || '').trim()) return null
  const sig = block.signature
  return typeof sig === 'string' && sig.length > 0 ? sig : null
}

/** Build the dedup hash key for a thinking block. Prefers the transcript entry
 *  UUID; falls back to a prefix of the content (or signature, for redacted blocks). */
function thinkingHashKey(entryUuid: string | undefined, fallbackSource: string): string {
  return entryUuid
    ? `thinking:${entryUuid}`
    : `thinking:${fallbackSource.slice(0, HASH_PREFIX_MAX)}`
}

/** Placeholder shown for redacted thinking blocks (matches Claude Code's UI label). */
const REDACTED_THINKING_LABEL = 'Thinking...'

/** Claude Code writes placeholder model ids such as `<synthetic>` on locally
 *  generated assistant messages (API errors, interrupts). They are not models. */
function isRealModelId(model: unknown): model is string {
  return typeof model === 'string' && model.length > 0 && !model.startsWith('<')
}

/** What the parent transcript records about an Agent/Task launch in the
 *  entry-level `toolUseResult` field of the user entry carrying its tool_result. */
function parseAgentToolUseResult(toolUseResult: unknown): { isAsync: boolean; model?: string; agentId?: string } {
  if (!isRecord(toolUseResult)) return { isAsync: false }
  return {
    isAsync: toolUseResult.status === 'async_launched' || toolUseResult.isAsync === true,
    model: isRealModelId(toolUseResult.resolvedModel) ? toolUseResult.resolvedModel : undefined,
    agentId: typeof toolUseResult.agentId === 'string' ? toolUseResult.agentId : undefined,
  }
}

/** Start of the tool_result text of a background Agent launch. */
const ASYNC_LAUNCH_PREFIX = 'Async agent launched'

/** The run a Workflow call started in the background, or null if its result
 *  does not say so (older versions, or a run that finished with the call). */
function parseWorkflowLaunch(toolUseResult: unknown): { runId: string; taskId?: string } | null {
  if (!isRecord(toolUseResult) || toolUseResult.status !== 'async_launched') return null
  if (typeof toolUseResult.runId !== 'string') return null
  return {
    runId: toolUseResult.runId,
    taskId: typeof toolUseResult.taskId === 'string' ? toolUseResult.taskId : undefined,
  }
}

/** One Agent/Task or Workflow call, followed from its tool_use to its real finish.
 *  For a background launch that is its task notification, not its tool_result. */
export interface SubagentLaunch {
  sessionId?: string
  parent: string
  /** Node name. Unset for Workflow runs: their agents each have a node of their own. */
  childName?: string
  running: boolean
  /** The call asked for a background agent (`run_in_background`). */
  inBackground?: boolean
  /** Agent id (`agent-<id>.jsonl`) or Workflow task id; notifications carry it as task-id. */
  taskId?: string
  /** Workflow run folder name under `subagents/workflows/`. */
  runId?: string
  /** Text of the last notification acted on: Claude Code logs each one up to three times. */
  lastNotification?: string
  /** Timestamp of the finish, if it was already in the transcript when we attached. */
  finishedAt?: string
}

/** Agent id of a subagent transcript, from its `agent-<id>.jsonl` file name. */
export function subagentIdFromPath(filePath: string): string {
  return path.basename(filePath, '.jsonl').replace(/^agent-/, '')
}

/** Whether a subagent transcript belongs to the given Workflow run. */
function isInWorkflowRun(filePath: string, runId: string): boolean {
  return filePath.includes(`${path.sep}workflows${path.sep}${runId}${path.sep}`)
}

/** stop_reason values of an assistant message that ends the turn. */
const TURN_END_REASONS = new Set(['end_turn', 'stop_sequence', 'refusal'])

/** User entry Claude Code writes when the user interrupts a turn (no Stop hook fires then). */
const INTERRUPT_PREFIX = '[Request interrupted by user'

/** Whether the agent is idle after this entry: it finished its turn or was interrupted. */
function endsTurn(entry: TranscriptEntry): boolean {
  if (entry.type === 'assistant') return TURN_END_REASONS.has(entry.message.stop_reason ?? '')
  return userContentText(entry.message.content).startsWith(INTERRUPT_PREFIX)
}

/** Whether the entry gives the agent something new to do, as opposed to a tool
 *  result or the marker of an interrupted turn. */
export function isPrompt(entry: TranscriptEntry): boolean {
  if (entry.type !== 'user' || !entry.message) return false
  const { content } = entry.message
  if (Array.isArray(content) && content.some(block => block.type === 'tool_result')) return false
  const text = userContentText(content)
  return text !== '' && !text.startsWith(INTERRUPT_PREFIX)
}

const TASK_NOTIFICATION_PREFIX = '<task-notification'

/** Text of a user entry's content, whether a plain string or text blocks. */
function userContentText(content: TranscriptEntry['message']['content']): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content.map(safeText).filter(Boolean).join('\n')
}

function xmlTag(text: string, tag: string): string | undefined {
  const match = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))
  if (!match) return undefined
  return match[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim()
}

/** Parse a `<task-notification>` block (sent when a background task stops). */
export function parseTaskNotification(text: string): TaskNotification | null {
  if (!text.startsWith(TASK_NOTIFICATION_PREFIX)) return null
  const toolUseId = xmlTag(text, 'tool-use-id')
  const taskId = xmlTag(text, 'task-id')
  const status = xmlTag(text, 'status')
  // Without a tool use id it may be a progress event, which has no status
  if (!toolUseId && !(taskId && status)) return null
  return {
    toolUseId,
    taskId,
    status: status || 'completed',
    summary: xmlTag(text, 'result') || xmlTag(text, 'summary') || '',
  }
}

export interface TaskNotification {
  toolUseId?: string
  taskId?: string
  status: string
  summary: string
}

/** The task notification text a transcript entry carries, or null. Claude Code logs
 *  one when it is queued (`queue-operation`, the moment the task finished) and when
 *  it reaches the model (a user entry, or a `queued_command` attachment mid-turn). */
function taskNotificationText(entry: Record<string, unknown>): string | null {
  let content: unknown
  if (entry.type === 'queue-operation') {
    content = entry.content
  } else if (entry.type === 'attachment' && isRecord(entry.attachment) && entry.attachment.type === 'queued_command') {
    content = entry.attachment.prompt
  } else if (entry.type === 'user' && isRecord(entry.message)) {
    content = entry.message.content
  }
  const text = userContentText(content as TranscriptEntry['message']['content'])
  if (text.startsWith(TASK_NOTIFICATION_PREFIX)) return text
  // One that wakes a subagent comes after a few lines of explanation
  const isNotification = isRecord(entry.origin) && entry.origin.kind === 'task-notification'
  const start = isNotification ? text.indexOf(`${TASK_NOTIFICATION_PREFIX}>`) : -1
  return start >= 0 ? text.slice(start) : null
}

/** What is remembered of a tool call until its result arrives. */
function toPendingCall(block: ToolUseBlock, messageId?: string): PendingToolCall {
  const { name, input } = block
  const rawPath = input.file_path || input.path
  return {
    name,
    args: summarizeInput(name, input),
    filePath: typeof rawPath === 'string' ? rawPath : undefined,
    startTime: Date.now(),
    inputData: extractInputData(name, input),
    messageId,
    taskId: name === 'TaskStop' && typeof input.task_id === 'string' ? input.task_id : undefined,
  }
}

export class TranscriptParser {
  /** Per-subagent dedup state for inline progress events, keyed by parentToolUseID */
  private inlineSubagentState = new Map<string, {
    agentName: string
    pending: Map<string, PendingToolCall>
    seen: Set<string>
    seenMessages: Set<string>
  }>()
  /** Agent/Task and background Workflow launches, keyed by tool_use ID */
  private launches = new Map<string, SubagentLaunch>()

  constructor(private delegate: TranscriptParserDelegate) {}

  /** Clean up state associated with a completed session to prevent unbounded Map growth.
   *  Pass the session's pending tool_use_ids so we can remove orphaned entries. */
  clearSessionState(pendingToolUseIds: Iterable<string>, sessionId?: string): void {
    for (const toolUseId of pendingToolUseIds) {
      this.inlineSubagentState.delete(toolUseId)
      this.launches.delete(toolUseId)
    }
    if (sessionId) {
      for (const [toolUseId, launch] of this.launches) {
        if (launch.sessionId !== sessionId) continue
        this.launches.delete(toolUseId)
        this.inlineSubagentState.delete(toolUseId)
      }
    }
  }

  processTranscriptLine(
    line: string,
    agentName = ORCHESTRATOR_NAME,
    ctxPending: Map<string, PendingToolCall>,
    ctxSeen: Set<string>,
    sessionId?: string,
    ctxSeenMessages?: Set<string>,
  ): void {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line.trim()) as Record<string, unknown>
    } catch (err) {
      log.debug('Skipping unparseable line:', err)
      return
    }

    // Handle inline subagent progress events (newer Claude Code versions)
    if (parsed.type === 'progress') {
      this.handleProgressEvent(parsed, sessionId)
      return
    }

    // A background task finished. Only launches we're tracking are acted on;
    // background Bash and other tasks send the same block. The text itself is
    // still filtered below as system-injected content.
    const notification = taskNotificationText(parsed)
    if (notification) { this.handleTaskNotification(notification, sessionId) }

    // Only process actual conversation entries (user/assistant turns)
    if (parsed.type !== 'user' && parsed.type !== 'assistant') {
      return
    }

    const msg = parsed.message as TranscriptEntry['message'] | undefined
    if (!msg) { return }

    // Now we know this is a valid transcript entry
    const entry: TranscriptEntry = {
      sessionId: parsed.sessionId as string,
      type: parsed.type as string,
      uuid: parsed.uuid as string | undefined,
      message: msg,
    }

    if (entry.type === 'assistant') {
      for (const toolUseId of this.dropStalePendingCalls(msg, ctxPending)) {
        this.finishLaunch(toolUseId, 'interrupted', sessionId)
      }
    }

    // Try to set session label from first user message (for live events after session start)
    if (sessionId) {
      this.maybeSetSessionLabel(entry, sessionId)
    }

    const role = msg.role // 'assistant', 'user', 'human'

    const session = sessionId ? this.delegate.getSession(sessionId) : undefined

    // Extract model from assistant messages (updates tokensMax on the frontend).
    // Per-agent tracking: re-emit when the model changes (e.g. /model switch).
    if (session && entry.type === 'assistant' && isRealModelId(msg.model) && session.modelDetectedAgents.get(agentName) !== msg.model) {
      session.modelDetectedAgents.set(agentName, msg.model)
      if (!session.model) session.model = msg.model
      this.delegate.emit({
        time: this.delegate.elapsed(sessionId),
        type: 'model_detected',
        payload: { agent: agentName, model: msg.model },
      }, sessionId)
    }

    // Dedup set for messages (context compression replays old messages)
    const seenMsgs = ctxSeenMessages ?? session?.seenMessageHashes

    // Handle string content (user messages are often just strings)
    if (typeof msg.content === 'string' && msg.content.trim()) {
      if (role === 'user' || role === 'human') {
        const text = msg.content.trim()
        // Skip system-injected context (continuation summaries, IDE context, etc.)
        if (!this.isSystemInjectedContent(text)) {
          const hash = entry.uuid ? `user:${entry.uuid}` : `user:${text.slice(0, HASH_PREFIX_MAX)}`
          if (seenMsgs && seenMsgs.has(hash)) { /* skip duplicate */ }
          else {
            seenMsgs?.add(hash)
            if (session) { session.contextBreakdown.userMessages += estimateTokensFromText(text) }
            this.delegate.emit({
              time: this.delegate.elapsed(sessionId),
              type: 'message',
              payload: { agent: agentName, role: 'user', content: text.slice(0, MESSAGE_MAX) },
            }, sessionId)
          }
        }
      }
      if (session) { this.delegate.emitContextUpdate(agentName, session, sessionId) }
      if (endsTurn(entry)) { this.emitIdle(agentName, sessionId) }
      return
    }

    if (!Array.isArray(msg.content)) { return }

    // Determine the emitted role from the JSONL entry role
    const emitRole = (role === 'user' || role === 'human') ? 'user' : 'assistant'

    for (const block of msg.content) {
      if (block.type === 'tool_use') {
        const toolBlock = block as ToolUseBlock
        if (ctxSeen.has(toolBlock.id)) { continue }
        ctxSeen.add(toolBlock.id)
        this.handleToolUse(toolBlock, agentName, ctxPending, sessionId, msg.id)
      } else if (block.type === 'tool_result') {
        this.handleToolResult(block as ToolResultBlock, agentName, ctxPending, sessionId, parsed.toolUseResult)
      } else if (block.type === 'text' && 'text' in block) {
        this.handleTextBlock(block, emitRole, entry.uuid, agentName, seenMsgs, session, sessionId)
      } else if (block.type === 'thinking' && 'thinking' in block) {
        this.handleThinkingBlock(block, entry.uuid, agentName, seenMsgs, session, sessionId)
      }
    }

    if (session) { this.delegate.emitContextUpdate(agentName, session, sessionId) }
    if (endsTurn(entry)) { this.emitIdle(agentName, sessionId) }
  }

  /** The agent's turn is over: it is neither thinking nor running a tool. */
  private emitIdle(agentName: string, sessionId?: string): void {
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'agent_idle',
      payload: { name: agentName },
    }, sessionId)
  }

  /** Forget pending calls that can no longer get a result. The model only writes its
   *  next message once every call of the previous one has a result, so calls from an
   *  earlier message were cut off (e.g. the CLI was killed and the session resumed).
   *  Returns their tool_use ids. */
  private dropStalePendingCalls(msg: TranscriptEntry['message'], ctxPending: Map<string, PendingToolCall>): string[] {
    // Locally generated placeholders are not a step of the conversation
    if (!msg.id || (msg.model !== undefined && !isRealModelId(msg.model))) return []
    const dropped: string[] = []
    for (const [toolUseId, pending] of ctxPending) {
      if (!pending.messageId || pending.messageId === msg.id) continue
      ctxPending.delete(toolUseId)
      dropped.push(toolUseId)
    }
    return dropped
  }

  /** Process a text block — dedup, track tokens, emit message event */
  private handleTextBlock(
    block: unknown,
    emitRole: 'user' | 'assistant',
    entryUuid: string | undefined,
    agentName: string,
    seenMsgs: Set<string> | undefined,
    session: WatchedSession | undefined,
    sessionId?: string,
  ): void {
    const text = safeText(block)
    if (!text) return
    // Skip system/IDE context injected into user turns
    if (emitRole === 'user' && this.isSystemInjectedContent(text)) return

    const hash = entryUuid ? `${emitRole}:${entryUuid}` : `${emitRole}:${text.slice(0, HASH_PREFIX_MAX)}`
    if (seenMsgs?.has(hash)) return
    seenMsgs?.add(hash)

    if (session) {
      if (emitRole === 'user') { session.contextBreakdown.userMessages += estimateTokensFromText(text) }
      else { session.contextBreakdown.reasoning += estimateTokensFromText(text) }
    }
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'message',
      payload: { agent: agentName, role: emitRole, content: text.slice(0, MESSAGE_MAX) },
    }, sessionId)
  }

  /** Process a thinking block — dedup, track tokens, emit message event.
   *  Redacted thinking (Opus 4.7+) is shown as a "Thinking..." placeholder. */
  private handleThinkingBlock(
    block: unknown,
    entryUuid: string | undefined,
    agentName: string,
    seenMsgs: Set<string> | undefined,
    session: WatchedSession | undefined,
    sessionId?: string,
  ): void {
    const thinking = safeThinking(block)
    const redactedSig = thinking ? null : redactedThinkingSignature(block)
    if (!thinking && !redactedSig) return

    const hash = thinkingHashKey(entryUuid, thinking || redactedSig || '')
    if (seenMsgs?.has(hash)) return
    seenMsgs?.add(hash)

    // Reasoning tokens are unknown for redacted blocks — skip breakdown update
    if (session && thinking) { session.contextBreakdown.reasoning += estimateTokensFromText(thinking) }
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'message',
      payload: {
        agent: agentName,
        role: 'thinking',
        content: thinking ? thinking.slice(0, MESSAGE_MAX) : REDACTED_THINKING_LABEL,
      },
    }, sessionId)
  }

  handleToolUse(
    block: ToolUseBlock,
    agentName: string,
    ctxPending: Map<string, PendingToolCall>,
    sessionId?: string,
    messageId?: string,
  ): void {
    const toolName = block.name
    const pending = toPendingCall(block, messageId)
    ctxPending.set(block.id, pending)

    // Check if this is a subagent call (Task in older Claude Code, Agent in newer versions)
    if (toolName === 'Task' || toolName === 'Agent') {
      const childName = this.trackLaunch(block, agentName, sessionId)
      // Only emit spawn once per subagent name (file watcher may have already spawned it)
      const session = sessionId ? this.delegate.getSession(sessionId) : undefined
      if (!session?.spawnedSubagents.has(childName)) {
        session?.spawnedSubagents.add(childName)
        emitSubagentSpawn(this.delegate, agentName, childName, pending.args, sessionId)
      }
    }

    this.emitToolCallStart(agentName, block.id, pending, sessionId)
  }

  private emitToolCallStart(agentName: string, toolUseId: string, call: PendingToolCall, sessionId?: string): void {
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'tool_call_start',
      payload: {
        agent: agentName,
        tool: call.name,
        toolUseId,
        args: call.args,
        preview: `${call.name}: ${call.args}`.slice(0, PREVIEW_MAX),
        inputData: call.inputData,
      },
    }, sessionId)
  }

  /** Show the calls an agent is in the middle of, when its transcript is first read
   *  or replayed. Their toolUseId keeps a hook's report from showing them twice. */
  emitPendingToolCalls(agentName: string, pendingToolCalls: Map<string, PendingToolCall>, sessionId?: string): void {
    for (const [toolUseId, call] of pendingToolCalls) { this.emitToolCallStart(agentName, toolUseId, call, sessionId) }
  }

  /** Follow an Agent/Task call to its finish. Returns the name of its node. */
  private trackLaunch(block: ToolUseBlock, parent: string, sessionId?: string): string {
    const childName = resolveSubagentChildName(block.input)
    const session = sessionId ? this.delegate.getSession(sessionId) : undefined
    // The agent's transcript may have been found before the call was read
    const transcript = [...session?.subagentWatchers ?? []].find(([, state]) => state.toolUseId === block.id)
    this.launches.set(block.id, {
      sessionId, parent, childName, running: true,
      inBackground: block.input.run_in_background === true,
      taskId: transcript && subagentIdFromPath(transcript[0]),
    })
    return childName
  }

  /** Record what an Agent/Task result says about its launch.
   *  Returns whether the agent goes on in the background. */
  private readLaunchResult(launch: SubagentLaunch, block: ToolResultBlock, toolUseResult: unknown): boolean {
    const { isAsync, agentId } = parseAgentToolUseResult(toolUseResult)
    launch.taskId = agentId ?? launch.taskId
    if (toolUseResult !== undefined) return isAsync
    // Launched by a subagent: its transcript has no toolUseResult
    return block.is_error !== true
      && (launch.inBackground === true || summarizeResult(block.content).startsWith(ASYNC_LAUNCH_PREFIX))
  }

  /** The launch a successful TaskStop call ended. Claude Code sends no task
   *  notification for a stopped Workflow run. */
  private findStoppedLaunch(
    call: PendingToolCall, block: ToolResultBlock, toolUseResult: unknown, sessionId?: string,
  ): [string, SubagentLaunch] | null {
    if (call.name !== 'TaskStop' || block.is_error === true) return null
    const reported = isRecord(toolUseResult) ? toolUseResult.task_id : undefined
    return this.findLaunch({ taskId: typeof reported === 'string' ? reported : call.taskId }, sessionId)
  }

  handleToolResult(
    block: ToolResultBlock,
    agentName: string,
    ctxPending: Map<string, PendingToolCall>,
    sessionId?: string,
    toolUseResult?: unknown,
  ): void {
    const pending = ctxPending.get(block.tool_use_id)
    // Skip orphaned tool_results (their tool_use was deduped during catch-up)
    if (!pending) { return }
    const toolName = pending.name
    const result = summarizeResult(block.content)
    const tokenCost = estimateTokensFromContent(block.content)

    // Update context breakdown
    if (sessionId) {
      const session = this.delegate.getSession(sessionId)
      if (session) {
        if (toolName === 'Task' || toolName === 'Agent') {
          session.contextBreakdown.subagentResults += tokenCost
        } else {
          session.contextBreakdown.toolResults += tokenCost
        }
      }
    }

    ctxPending.delete(block.tool_use_id)

    // Build discovery for file-related tools
    const discovery = buildDiscovery(toolName, pending?.filePath || '', result)

    if (toolName === 'Task' || toolName === 'Agent') {
      const launch = this.launches.get(block.tool_use_id)
        ?? { sessionId, parent: agentName, childName: pending.args.slice(0, CHILD_NAME_MAX) || 'subagent', running: true }
      this.launches.set(block.tool_use_id, launch)
      const { model } = parseAgentToolUseResult(toolUseResult)
      if (model && launch.childName) { this.emitSubagentModel(launch.childName, model, sessionId) }

      // A background launch keeps running. It finishes when its
      // <task-notification> arrives (see handleTaskNotification).
      if (!this.readLaunchResult(launch, block, toolUseResult)) { this.finishLaunch(block.tool_use_id, result, sessionId) }
    }

    const stopped = this.findStoppedLaunch(pending, block, toolUseResult, sessionId)
    if (stopped) { this.finishLaunch(stopped[0], '[stopped]', sessionId) }

    // A Workflow's subagents live under subagents/workflows/ and never produce
    // Task/Agent tool_results. A background run ends with its task notification;
    // otherwise the run is over now, so complete their nodes.
    if (toolName === 'Workflow') {
      const run = parseWorkflowLaunch(toolUseResult)
      if (run) {
        this.launches.set(block.tool_use_id, { sessionId, parent: agentName, running: true, ...run })
      } else {
        this.completeWorkflowSubagents(agentName, sessionId)
      }
    }

    const isError = block.is_error === true
    const errorMessage = isError ? result.slice(0, FAILED_RESULT_MAX) : undefined

    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'tool_call_end',
      payload: {
        agent: agentName,
        tool: toolName,
        toolUseId: block.tool_use_id,
        result: result.slice(0, RESULT_MAX),
        tokenCost,
        ...(discovery ? { discovery } : {}),
        ...(isError ? { isError, errorMessage } : {}),
      },
    }, sessionId)

    // Emit updated context breakdown
    if (sessionId) {
      const session = this.delegate.getSession(sessionId)
      if (session) { this.delegate.emitContextUpdate(agentName, session, sessionId) }
    }
  }

  /** Report a finished subagent. Its node completes unless another launch with
   *  the same name, which shares the node, is still running. */
  private emitSubagentFinished(childName: string, parent: string, summary: string, sessionId?: string): void {
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'subagent_return',
      payload: { child: childName, parent, summary: summary.slice(0, ARGS_MAX) },
    }, sessionId)
    if (this.isNameRunning(childName, sessionId)) return
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'agent_complete',
      payload: { name: childName },
    }, sessionId)
  }

  /** Whether a launch or a watched transcript with this node name is still running. */
  private isNameRunning(childName: string, sessionId?: string): boolean {
    for (const launch of this.launches.values()) {
      if (launch.running && launch.childName === childName && launch.sessionId === sessionId) return true
    }
    const session = sessionId ? this.delegate.getSession(sessionId) : undefined
    for (const state of session?.subagentWatchers.values() ?? []) {
      if (state.agentName === childName && state.spawnEmitted && !state.completed) return true
    }
    return false
  }

  /** Launches of a session that have not finished yet. */
  runningLaunches(sessionId: string): SubagentLaunch[] {
    return [...this.launches.values()].filter(l => l.running && l.sessionId === sessionId)
  }

  /** Record that a launch is over, without emitting anything. */
  settleLaunch(launch: SubagentLaunch, session: WatchedSession | undefined): void {
    launch.running = false
    if (!session || !launch.childName) return
    if (launch.taskId) { session.finishedSubagentIds.add(launch.taskId) }
    if (!this.isNameRunning(launch.childName, launch.sessionId)) { session.spawnedSubagents.delete(launch.childName) }
  }

  /** Complete a launch's subagent, or every subagent of a Workflow run. */
  private finishLaunch(toolUseId: string, summary: string, sessionId?: string): void {
    const launch = this.launches.get(toolUseId)
    if (!launch?.running) return
    // Settle first: catching up below can read the same notification again
    launch.running = false
    this.inlineSubagentState.delete(toolUseId)
    if (sessionId) { this.delegate.scanSubagents?.(sessionId) }
    const session = sessionId ? this.delegate.getSession(sessionId) : undefined

    if (launch.childName) {
      for (const [filePath, state] of session?.subagentWatchers ?? []) {
        const isThis = launch.taskId ? subagentIdFromPath(filePath) === launch.taskId : state.agentName === launch.childName
        if (isThis) { this.markSubagentFinished(state) }
      }
      this.settleLaunch(launch, session)
      this.emitSubagentFinished(launch.childName, launch.parent, summary, sessionId)
    } else if (session && launch.runId) {
      for (const [filePath, state] of session.subagentWatchers) {
        if (isInWorkflowRun(filePath, launch.runId)) { this.completeWorkflowSubagent(filePath, state, session, launch.parent) }
      }
    }
  }

  private markSubagentFinished(state: SubagentState): void {
    state.completed = true
    state.pendingToolCalls.clear()
  }

  /** Whether a subagent transcript belongs to an agent known to have finished. */
  isFinishedSubagent(filePath: string, session: WatchedSession): boolean {
    if (session.finishedSubagentIds.has(subagentIdFromPath(filePath))) return true
    // A run can be launched again under the same id
    const runs = [...this.launches.values()].filter(l => l.runId && isInWorkflowRun(filePath, l.runId))
    return runs.length > 0 && runs.every(l => !l.running)
  }

  /** Tie a subagent transcript to the call that launched it. The parent transcript
   *  names the agent itself only if the parent is the main agent. */
  linkLaunch(filePath: string, toolUseId: string | undefined, session: WatchedSession): SubagentLaunch | undefined {
    const agentId = subagentIdFromPath(filePath)
    const launch = this.findLaunch({ toolUseId, taskId: agentId }, session.sessionId)?.[1]
    if (!launch) return undefined
    launch.taskId ??= agentId
    if (!launch.running) { session.finishedSubagentIds.add(agentId) }
    return launch
  }

  /** A finished subagent's transcript grows again: it was resumed with a new message. */
  markSubagentResumed(filePath: string, session: WatchedSession): void {
    const agentId = subagentIdFromPath(filePath)
    session.finishedSubagentIds.delete(agentId)
    for (const launch of this.launches.values()) {
      if (launch.taskId === agentId && launch.sessionId === session.sessionId) { launch.running = true }
    }
  }

  /** The session's process ended, or nothing was heard from it for hours:
   *  no subagent of it is running anymore. Emits nothing. */
  settleSession(session: WatchedSession): void {
    for (const [filePath, state] of session.subagentWatchers) {
      session.finishedSubagentIds.add(subagentIdFromPath(filePath))
      if (!state.completed) { state.abandoned = true }
      this.markSubagentFinished(state)
    }
    for (const launch of this.runningLaunches(session.sessionId)) { this.settleLaunch(launch, session) }
    session.spawnedSubagents.clear()
  }

  /** Report a subagent's model from the parent transcript, unless its own
   *  transcript already did. Covers subagents whose file is never tailed. */
  private emitSubagentModel(childName: string, model: string, sessionId?: string): void {
    const session = sessionId ? this.delegate.getSession(sessionId) : undefined
    if (!session || session.modelDetectedAgents.has(childName)) return
    session.modelDetectedAgents.set(childName, model)
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'model_detected',
      payload: { agent: childName, model },
    }, sessionId)
  }

  /** The launch a notification is about. An agent resumed by a later message is
   *  only identified by its task id: the tool_use id, if any, is that message's. */
  private findLaunch(notification: Pick<TaskNotification, 'toolUseId' | 'taskId'>, sessionId?: string): [string, SubagentLaunch] | null {
    const { toolUseId, taskId } = notification
    const exact = toolUseId ? this.launches.get(toolUseId) : undefined
    if (toolUseId && exact && exact.sessionId === sessionId) return [toolUseId, exact]
    if (!taskId) return null
    return [...this.launches].find(([, l]) => l.taskId === taskId && l.sessionId === sessionId) ?? null
  }

  /** Act on a line of a finished agent's transcript that is otherwise ignored:
   *  it can still report the finish of an agent it had launched. */
  processTrailingLine(line: string, sessionId?: string): void {
    try {
      const notification = taskNotificationText(JSON.parse(line) as Record<string, unknown>)
      if (notification) { this.handleTaskNotification(notification, sessionId) }
    } catch (err) { log.debug('Skipping unparseable line:', err) }
  }

  private handleTaskNotification(text: string, sessionId?: string): void {
    const notification = parseTaskNotification(text)
    const found = notification && this.findLaunch(notification, sessionId)
    if (!found) return
    const [toolUseId, launch] = found
    if (launch.lastNotification === text) return
    launch.lastNotification = text
    const summary = notification.status === 'completed'
      ? notification.summary
      : `[${notification.status}] ${notification.summary}`.trim()
    this.finishLaunch(toolUseId, summary, sessionId)
  }

  /**
   * Emit subagent_return + agent_complete for file-tailed Workflow subagents
   * once their Workflow tool call returns. Workflow runs don't spawn via the
   * Task/Agent tools, so the tool_result completion path above never fires for
   * them and their nodes would otherwise stay "running" for the whole session.
   *
   * This path is for results that don't name their run, so it completes every
   * workflow-path subagent that is idle. Agents belonging to a still-running
   * concurrent Workflow are left alone: their run is a known background launch,
   * or they are mid-tool and hold unmatched pending tool calls.
   */
  private completeWorkflowSubagents(parentName: string, sessionId?: string): void {
    if (!sessionId) return
    // Pick up nested transcripts written since the last directory scan — the
    // flat fs.watch fallback (Linux/Node 18 hosts) can't see writes below
    // workflows/, so discovery may lag behind the Workflow's completion.
    this.delegate.scanSubagents?.(sessionId)
    const session = this.delegate.getSession(sessionId)
    if (!session) return
    const marker = `${path.sep}workflows${path.sep}`
    const runningRuns = this.runningLaunches(sessionId).flatMap(l => l.runId ?? [])
    for (const [filePath, state] of session.subagentWatchers) {
      if (!filePath.includes(marker)) continue
      if (state.pendingToolCalls.size > 0) continue
      if (runningRuns.some(runId => isInWorkflowRun(filePath, runId))) continue
      this.completeWorkflowSubagent(filePath, state, session, parentName)
    }
  }

  /** Complete one Workflow subagent, once. */
  completeWorkflowSubagent(filePath: string, state: SubagentState, session: WatchedSession, parentName: string): void {
    if (state.completed) return
    this.markSubagentFinished(state)
    session.finishedSubagentIds.add(subagentIdFromPath(filePath))
    if (!state.spawnEmitted) return // no visible node
    if (!this.isNameRunning(state.agentName, session.sessionId)) { session.spawnedSubagents.delete(state.agentName) }
    this.emitSubagentFinished(state.agentName, parentName, 'workflow run finished', session.sessionId)
  }

  /**
   * Handle inline progress events from newer Claude Code versions.
   * These carry subagent transcript entries directly in the main JSONL,
   * keyed by parentToolUseID (the Agent tool_use that spawned the subagent).
   */
  private handleProgressEvent(
    parsed: Record<string, unknown>,
    sessionId?: string,
  ): void {
    const data = parsed.data
    if (!isRecord(data) || data.type !== 'agent_progress') { return }

    const innerEntry = data.message as TranscriptEntry | undefined
    if (!innerEntry?.message) { return }

    const parentToolUseID = typeof parsed.parentToolUseID === 'string' ? parsed.parentToolUseID : undefined
    if (!parentToolUseID) { return }

    // Get or create per-subagent dedup state
    let subState = this.inlineSubagentState.get(parentToolUseID)
    if (!subState) {
      // Resolve agent name from the stored child name (set when the Agent tool_use was parsed)
      const childName = this.launches.get(parentToolUseID)?.childName || generateSubagentFallbackName('', this.inlineSubagentState.size + 1)
      subState = {
        agentName: childName,
        pending: new Map(),
        seen: new Set(),
        seenMessages: new Set(),
      }
      this.inlineSubagentState.set(parentToolUseID, subState)

      // Mark this subagent as receiving inline progress — file watcher should skip events
      if (sessionId) {
        const session = this.delegate.getSession(sessionId)
        session?.inlineProgressAgents.add(childName)
      }
    }

    // Re-wrap as a JSONL line and process through the normal pipeline
    const innerLine = JSON.stringify(innerEntry)
    this.processTranscriptLine(innerLine, subState.agentName, subState.pending, subState.seen, sessionId, subState.seenMessages)
  }

  /**
   * Record the tool calls and launches of an entry that was in the transcript
   * before we watched it, without emitting anything. What is left in `ctxPending`
   * and in the running launches after the last entry is still going on.
   */
  prescanToolActivity(
    entry: TranscriptEntry & { toolUseResult?: unknown },
    agentName: string,
    ctxPending: Map<string, PendingToolCall>,
    ctxSeen: Set<string>,
    session: WatchedSession,
  ): void {
    const notificationText = taskNotificationText(entry as unknown as Record<string, unknown>)
    const notification = notificationText && parseTaskNotification(notificationText)
    const finished = notification && this.findLaunch(notification, session.sessionId)
    if (finished) {
      if (finished[1].lastNotification !== notificationText) { finished[1].finishedAt = entry.timestamp }
      finished[1].lastNotification = notificationText
      this.settleLaunch(finished[1], session)
    }
    if (entry.type === 'assistant' && entry.message) {
      for (const toolUseId of this.dropStalePendingCalls(entry.message, ctxPending)) {
        const launch = this.launches.get(toolUseId)
        if (launch) { this.settleLaunch(launch, session) }
      }
    }
    if (!Array.isArray(entry.message?.content)) return
    for (const block of entry.message.content) {
      if (block.type === 'tool_use' && (block as ToolUseBlock).id) {
        const toolBlock = block as ToolUseBlock
        ctxSeen.add(toolBlock.id)
        if (toolBlock.name === 'Agent' || toolBlock.name === 'Task') { this.trackLaunch(toolBlock, agentName, session.sessionId) }
        ctxPending.set(toolBlock.id, toPendingCall(toolBlock, entry.message.id))
      } else if (block.type === 'tool_result') {
        const resultBlock = block as ToolResultBlock
        const launch = this.launches.get(resultBlock.tool_use_id)
        const run = parseWorkflowLaunch(entry.toolUseResult)
        if (launch) {
          if (!this.readLaunchResult(launch, resultBlock, entry.toolUseResult)) {
            launch.finishedAt = entry.timestamp
            this.settleLaunch(launch, session)
          }
        } else if (run) {
          this.launches.set(resultBlock.tool_use_id, { sessionId: session.sessionId, parent: agentName, running: true, ...run })
        }
        const call = ctxPending.get(resultBlock.tool_use_id)
        const stopped = call && this.findStoppedLaunch(call, resultBlock, entry.toolUseResult, session.sessionId)
        if (stopped) { this.settleLaunch(stopped[1], session) }
        ctxPending.delete(resultBlock.tool_use_id)
      }
    }
  }

  /**
   * Pre-scan existing file content:
   * 1. Build seenToolUseIds dedup set (prevents re-emitting old tool calls)
   * 2. Return all entries for catch-up emission
   */
  prescanExistingContent(filePath: string, size: number, session: WatchedSession): TranscriptEntry[] {
    if (size === 0) { return [] }
    const catchUpEntries: TranscriptEntry[] = []
    try {
      // Read only up to `size` bytes — the file may have grown since stat.
      // Reading beyond would add tool_use IDs to the dedup set that haven't
      // been accounted for in fileSize, causing readNewLines to silently skip them.
      const content = readFileChunk(filePath, 0, size)
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) { continue }
        try {
          const entry = JSON.parse(line.trim()) as TranscriptEntry & { toolUseResult?: unknown }
          // Calls and background subagents still running at attach time, so that
          // their results and notifications can be matched when they arrive.
          this.prescanToolActivity(entry, ORCHESTRATOR_NAME, session.pendingToolCalls, session.seenToolUseIds, session)
          // Build the dedup set for messages + accumulate token counts
          const isUser = entry.message?.role === 'user' || entry.message?.role === 'human'
          if (entry.message && Array.isArray(entry.message.content)) {
            for (const block of entry.message.content) {
              if (block.type === 'tool_result') {
                session.contextBreakdown.toolResults += estimateTokensFromContent((block as ToolResultBlock).content)
              } else if (block.type === 'text' && 'text' in block) {
                const text = safeText(block)
                if (text) {
                  const emitRole = isUser ? 'user' : 'assistant'
                  const hashKey = entry.uuid ? `${emitRole}:${entry.uuid}` : `${emitRole}:${text.slice(0, HASH_PREFIX_MAX)}`
                  session.seenMessageHashes.add(hashKey)
                  // Accumulate text tokens
                  if (isUser) { session.contextBreakdown.userMessages += estimateTokensFromText(text) }
                  else { session.contextBreakdown.reasoning += estimateTokensFromText(text) }
                }
              } else if (block.type === 'thinking' && 'thinking' in block) {
                const thinking = safeThinking(block)
                const redactedSig = thinking ? null : redactedThinkingSignature(block)
                if (thinking || redactedSig) {
                  session.seenMessageHashes.add(thinkingHashKey(entry.uuid, thinking || redactedSig || ''))
                  if (thinking) { session.contextBreakdown.reasoning += estimateTokensFromText(thinking) }
                }
              }
            }
          } else if (entry.type === 'user' && typeof entry.message?.content === 'string') {
            const text = entry.message.content.trim()
            if (text) {
              const hashKey = entry.uuid ? `user:${entry.uuid}` : `user:${text.slice(0, HASH_PREFIX_MAX)}`
              session.seenMessageHashes.add(hashKey)
              session.contextBreakdown.userMessages += estimateTokensFromText(text)
            }
          }
          // Extract model from first assistant message
          if (entry.type === 'assistant' && isRealModelId(entry.message?.model) && !session.model) {
            session.model = entry.message.model
          }
          // Collect emittable entries (user and assistant turns)
          if (entry.type === 'user' || entry.type === 'assistant') {
            catchUpEntries.push(entry)
          }
        } catch (err) { log.debug('Skipping unparseable transcript line:', err) }
      }
      log.info(`Pre-scanned ${session.seenToolUseIds.size} existing tool_use IDs, ${catchUpEntries.length} entries total`)

      return catchUpEntries
    } catch (err) {
      log.error('Pre-scan failed:', err)
      return []
    }
  }

  /** Emit message events for pre-existing transcript entries (catch-up on session detection).
   *  Only emits the last user message (the current turn), not the full history. */
  emitCatchUpEntries(entries: TranscriptEntry[], session: WatchedSession, sessionId: string): void {
    // Find the last user entry — that's the current turn
    let lastUserIndex = -1
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].type === 'user') { lastUserIndex = i; break }
    }
    if (lastUserIndex === -1) { return }
    const recentEntries = entries.slice(lastUserIndex)

    for (const entry of recentEntries) {
      const role = entry.type === 'user' ? 'user' : 'assistant'
      const msg = entry.message
      if (!msg) { continue }

      // String content (common for user messages)
      if (typeof msg.content === 'string' && msg.content.trim()) {
        const text = msg.content.trim()
        if (this.isSystemInjectedContent(text)) { continue }
        this.delegate.emit({
          time: 0,
          type: 'message',
          payload: { agent: ORCHESTRATOR_NAME, role, content: text.slice(0, MESSAGE_MAX) },
        }, sessionId)
        continue
      }

      // Array content (text blocks, thinking blocks, tool_use blocks)
      if (!Array.isArray(msg.content)) { continue }
      for (const block of msg.content) {
        if (block.type === 'text' && 'text' in block) {
          const text = safeText(block)
          if (text && !this.isSystemInjectedContent(text)) {
            this.delegate.emit({
              time: 0,
              type: 'message',
              payload: { agent: ORCHESTRATOR_NAME, role, content: text.slice(0, MESSAGE_MAX) },
            }, sessionId)
          }
        }
      }
    }

    // Joined after the turn ended: the agent waits for the next prompt
    const last = recentEntries[recentEntries.length - 1]
    if (last.message && endsTurn(last)) {
      this.delegate.emit({ time: 0, type: 'agent_idle', payload: { name: ORCHESTRATOR_NAME } }, sessionId)
    }
  }

  /** Extract a human-readable label from the first user message in transcript entries */
  extractSessionLabel(entries: TranscriptEntry[], session: WatchedSession): void {
    if (session.labelSet) return
    for (const entry of entries) {
      if (entry.type !== 'user') continue
      const text = this.extractUserMessageText(entry)
      if (text) {
        session.label = this.truncateLabel(text)
        session.labelSet = true
        return
      }
    }
  }

  /** Extract text content from a user transcript entry, skipping system-injected tags */
  extractUserMessageText(entry: TranscriptEntry): string | null {
    const msg = entry.message
    if (!msg) return null
    if (typeof msg.content === 'string' && msg.content.trim()) {
      const text = msg.content.trim()
      if (!this.isSystemInjectedContent(text)) return text
      return null
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'text' && 'text' in block) {
          const text = safeText(block)
          if (text && !this.isSystemInjectedContent(text)) return text
        }
      }
    }
    return null
  }

  /** Check if text is system-injected context (not a real user/assistant message) */
  isSystemInjectedContent(text: string): boolean {
    return SYSTEM_CONTENT_PREFIXES.some(prefix => text.startsWith(prefix))
  }

  /** Truncate to first line, max chars — fits in a tab */
  truncateLabel(text: string): string {
    const firstLine = text.split('\n')[0].trim()
    if (firstLine.length <= SESSION_LABEL_MAX) return firstLine
    return firstLine.slice(0, SESSION_LABEL_TRUNCATED) + '..'
  }

  /** Update session label on first user message and notify the webview */
  maybeSetSessionLabel(entry: TranscriptEntry, sessionId: string): void {
    const session = this.delegate.getSession(sessionId)
    if (!session || session.labelSet) return
    if (entry.type !== 'user') return
    const text = this.extractUserMessageText(entry)
    if (!text) return
    session.label = this.truncateLabel(text)
    session.labelSet = true
    this.delegate.fireSessionLifecycle({ type: 'updated', sessionId, label: session.label })
  }
}
