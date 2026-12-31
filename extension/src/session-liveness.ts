/**
 * When a quiet session counts as finished. Shared by the session watchers and
 * the standalone relay.
 *
 * A quiet transcript alone does not mean the work is over: a build can run for
 * an hour, and background agents outlive the turn that started them. Such a
 * session stays open until ABANDONED_TIMEOUT_MS without any activity.
 */

import { ABANDONED_TIMEOUT_MS, INACTIVITY_TIMEOUT_MS } from './constants'
import type { WatchedSession } from './protocol'
import type { TranscriptParser } from './transcript-parser'

/** Whether the session still has a pending tool call or a running background agent. */
export function hasOpenWork(session: WatchedSession, parser: TranscriptParser): boolean {
  if (session.pendingToolCalls.size > 0) return true
  for (const state of session.subagentWatchers.values()) {
    if (!state.completed && state.pendingToolCalls.size > 0) return true
  }
  return parser.runningLaunches(session.sessionId).length > 0
}

/** The session's process ended (SessionEnd hook): nothing it left open can still
 *  finish, so it must not keep the session open. */
export function closeEndedSession(session: WatchedSession, parser: TranscriptParser): void {
  session.pendingToolCalls.clear()
  parser.settleSession(session)
}

/**
 * (Re)start a session's inactivity timer. Calls `onInactive` after
 * INACTIVITY_TIMEOUT_MS of quiet, or, while `isBusy` holds, only once
 * ABANDONED_TIMEOUT_MS passed since the last activity (`abandoned` is then true).
 */
export function restartInactivityTimer(
  session: { inactivityTimer: NodeJS.Timeout | null; lastActivityTime: number },
  isBusy: () => boolean,
  onInactive: (abandoned: boolean) => void,
): void {
  if (session.inactivityTimer) clearTimeout(session.inactivityTimer)
  session.inactivityTimer = setTimeout(() => {
    const busy = isBusy()
    if (busy && Date.now() - session.lastActivityTime < ABANDONED_TIMEOUT_MS) {
      restartInactivityTimer(session, isBusy, onInactive)
      return
    }
    onInactive(busy)
  }, INACTIVITY_TIMEOUT_MS)
}
