/**
 * Reports agents that are waiting for the user, shared by main sessions and subagents.
 *
 * Only tools that cannot finish without the user count here. Any other pending
 * tool is simply running, however long it takes: a real permission prompt is
 * reported by Claude Code's Notification hook (see hook-server.ts).
 */

import { AgentEventEmitter, PendingToolCall } from './protocol'
import { USER_INPUT_TOOLS } from './constants'

/** Emit `permission_requested` for a pending call that waits for the user, if there is one.
 *  Call it after each batch of transcript lines: activity in the batch (e.g. the result
 *  of a parallel call) clears the waiting state in the web view, this raises it again. */
export function reportWaitingForUser(
  emitter: AgentEventEmitter,
  agentName: string,
  pendingToolCalls: Map<string, PendingToolCall>,
  sessionId?: string,
): void {
  for (const pending of pendingToolCalls.values()) {
    const message = USER_INPUT_TOOLS.get(pending.name)
    if (!message) continue
    emitter.emit({
      time: emitter.elapsed(sessionId),
      type: 'permission_requested',
      payload: { agent: agentName, message },
    }, sessionId)
    return
  }
}
