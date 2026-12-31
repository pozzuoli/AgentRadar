import {
  type Agent,
  type TimelineEntry,
  emptyContextBreakdown,
} from '@/lib/agent-types'
import { COLORS } from '@/lib/colors'
import { AGENT_SPAWN_DISTANCE } from '@/lib/canvas-constants'
import { withTimelineModel } from '@/lib/timeline-models'
import { pushTimelineBlock, type ProcessEventContext, type MutableEventState } from './process-event'
import { edgeId, asString, asBoolean, findRunningTool, LABEL_LEN_TIMELINE } from './types'

export function handleAgentSpawn(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
  ctx: ProcessEventContext,
): void {
  const name = asString(payload.name)
  const parentId = typeof payload.parent === 'string' ? payload.parent : undefined
  const isMain = asBoolean(payload.isMain)
  const task = typeof payload.task === 'string' ? payload.task : undefined
  const model = typeof payload.model === 'string' ? payload.model : undefined
  const runtime = payload.runtime === 'codex' ? 'codex' as const : undefined

  // If the agent already exists (e.g. session resuming after inactivity),
  // reactivate it instead of replacing it, to keep its accumulated stats. One that
  // is still active goes on with what it was doing (hooks can report a spawn late).
  const existing = state.agents.get(name)
  if (existing) {
    state.agents.set(name, {
      ...existing,
      state: existing.state === 'complete' ? 'idle' : existing.state,
      ...(task ? { task } : {}),
      ...(model ? { model, tokensMax: ctx.getContextWindowSize(model) } : {}),
      ...(runtime ? { runtime } : {}),
    })
    if (model) recordTimelineModel(state, name, model)
    return
  }

  let x = 0, y = 0
  if (parentId) {
    const parent = state.agents.get(parentId)
    if (parent) {
      // Collect angles of existing siblings so we can avoid spawning too close
      const siblingAngles: number[] = []
      for (const a of state.agents.values()) {
        if (a.parentId === parentId && a.id !== name) {
          siblingAngles.push(Math.atan2(a.y - parent.y, a.x - parent.x))
        }
      }

      let angle: number
      if (siblingAngles.length === 0) {
        // First child: use hash-based angle
        const hash = name.split('').reduce((h, c) => ((h << 5) - h) + c.charCodeAt(0), 0)
        angle = (Math.abs(hash) % 360) * (Math.PI / 180)
      } else {
        // Find the largest angular gap between existing siblings and place in the middle
        siblingAngles.sort((a, b) => a - b)
        let bestGap = 0
        let bestMid = 0
        for (let i = 0; i < siblingAngles.length; i++) {
          const next = i + 1 < siblingAngles.length ? siblingAngles[i + 1] : siblingAngles[0] + Math.PI * 2
          const gap = next - siblingAngles[i]
          if (gap > bestGap) {
            bestGap = gap
            bestMid = siblingAngles[i] + gap / 2
          }
        }
        angle = bestMid
      }

      x = parent.x + Math.cos(angle) * AGENT_SPAWN_DISTANCE
      y = parent.y + Math.sin(angle) * AGENT_SPAWN_DISTANCE
    }
  }

  const agent: Agent = {
    id: name, name, state: 'idle',
    parentId: parentId || null,
    tokensUsed: 0, tokensMax: ctx.getContextWindowSize(model),
    contextBreakdown: emptyContextBreakdown(),
    toolCalls: 0, timeAlive: 0,
    x, y, vx: 0, vy: 0,
    pinned: false, isMain,
    ...(runtime ? { runtime } : {}),
    ...(model ? { model } : {}),
    task,
    spawnTime: currentTime,
    opacity: 0, scale: 0.3,
    messageBubbles: [],
  }
  state.agents.set(name, agent)

  if (parentId) {
    state.edges.push({ id: edgeId(parentId, name), from: parentId, to: name, type: 'parent-child', opacity: 0 })
  }

  // Keep models recorded by an earlier entry for this name (the agent itself
  // may have been cleaned up after fading out)
  const previousModels = state.timelineEntries.get(name)?.models
  const timelineEntry: TimelineEntry = {
    id: `timeline-${name}`,
    agentId: name,
    agentName: name,
    startTime: currentTime,
    blocks: [],
    ...(previousModels ? { models: previousModels } : {}),
  }
  pushTimelineBlock(timelineEntry, currentTime, { type: 'idle', label: 'Starting', color: COLORS.idle }, ctx)
  state.timelineEntries.set(name, timelineEntry)
  if (model) recordTimelineModel(state, name, model)

  state.conversations.set(name, [])

  if (!ctx.skipForceSync) {
    setTimeout(() => ctx.syncForceSimulation(state.agents, state.edges), 0)
  }
}

export function handleAgentComplete(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
  ctx: ProcessEventContext,
): void {
  const name = asString(payload.name)
  const agent = state.agents.get(name)
  if (agent && agent.state !== 'complete') {
    state.agents.set(name, { ...agent, state: 'complete', completeTime: currentTime })

    const entry = state.timelineEntries.get(name)
    if (entry) {
      pushTimelineBlock(entry, currentTime, { type: 'complete', label: 'Done', color: COLORS.complete, endTime: currentTime }, ctx)
      entry.endTime = currentTime
    }

    // The main agent completes when its session ends, and everything ends with it.
    // A subagent can finish before the background agents it launched.
    const agentsToComplete = [name]
    for (const [childId, childAgent] of state.agents) {
      if (agent.isMain && childId !== name && childAgent.state !== 'complete') {
        state.agents.set(childId, { ...childAgent, state: 'complete', completeTime: currentTime })
        agentsToComplete.push(childId)
        const childEntry = state.timelineEntries.get(childId)
        if (childEntry) {
          pushTimelineBlock(childEntry, currentTime, { type: 'complete', label: 'Done', color: COLORS.complete, endTime: currentTime }, ctx)
          childEntry.endTime = currentTime
        }
      }
    }

    for (const [tcId, tc] of state.toolCalls) {
      if (agentsToComplete.includes(tc.agentId) && tc.state === 'running') {
        state.toolCalls.set(tcId, { ...tc, state: 'complete', completeTime: currentTime })
      }
    }
  }
}

export function handlePermissionRequested(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
  ctx: ProcessEventContext,
): void {
  const agentName = asString(payload.agent, 'Orchestrator')
  const agent = state.agents.get(agentName)
  // Reported by both hooks and transcript, and again while the prompt stays open
  if (agent && agent.state !== 'complete' && agent.state !== 'waiting_permission') {
    state.agents.set(agentName, {
      ...agent,
      state: 'waiting_permission',
      idleBeforePrompt: agent.state === 'idle',
    })

    const entry = state.timelineEntries.get(agentName)
    if (entry) {
      pushTimelineBlock(entry, currentTime, { type: 'idle', label: asString(payload.message, 'Permission'), color: COLORS.waiting_permission }, ctx)
    }
  }
}

/** Tools that hand over to subagents, whose own calls may need the user. */
const SUBAGENT_TOOLS = new Set(['Agent', 'Task', 'Workflow'])

/** Prompts are reported for the main agent, whichever agent raised them. If the main
 *  agent runs no tool of its own the prompt came from a subagent, so a subagent's
 *  result or completion means it was answered. */
export function clearAnsweredSubagentPrompt(
  subagentName: string,
  currentTime: number,
  state: MutableEventState,
  ctx: ProcessEventContext,
): void {
  for (const [name, agent] of state.agents) {
    if (!agent.isMain || agent.state !== 'waiting_permission' || name === subagentName) continue
    const ownToolRunning = Array.from(state.toolCalls.values())
      .some(tc => tc.agentId === name && tc.state === 'running' && !SUBAGENT_TOOLS.has(tc.toolName))
    if (ownToolRunning) continue
    if (agent.idleBeforePrompt) setIdle(agent, currentTime, state, ctx)
    else resumeAgent(name, currentTime, state, ctx)
  }
}

function setIdle(agent: Agent, currentTime: number, state: MutableEventState, ctx: ProcessEventContext): void {
  state.agents.set(agent.id, { ...agent, state: 'idle', currentTool: undefined })
  const entry = state.timelineEntries.get(agent.id)
  if (entry) {
    pushTimelineBlock(entry, currentTime, { type: 'idle', label: 'Idle', color: COLORS.idle }, ctx)
  }
}

/** Put an agent back to work: on its running tool if it has one, thinking otherwise. */
export function resumeAgent(
  agentName: string,
  currentTime: number,
  state: MutableEventState,
  ctx: ProcessEventContext,
): void {
  const agent = state.agents.get(agentName)
  if (!agent) return
  const running = findRunningTool(state, agentName)
  state.agents.set(agentName, { ...agent, state: running ? 'tool_calling' : 'thinking', currentTool: running?.toolName })
  const entry = state.timelineEntries.get(agentName)
  if (!entry) return
  pushTimelineBlock(entry, currentTime, running
    ? { type: 'tool_call', label: `${running.toolName}: ${running.args}`.slice(0, LABEL_LEN_TIMELINE), color: COLORS.tool }
    : { type: 'thinking', label: 'Thinking...', color: COLORS.thinking }, ctx)
}

/** The agent's turn is over and it waits for the next prompt. Its subagents are
 *  left alone: background ones keep running past the end of the turn. */
export function handleAgentIdle(
  payload: Record<string, unknown>,
  currentTime: number,
  state: MutableEventState,
  ctx: ProcessEventContext,
): void {
  const idleName = asString(payload.name)
  const idleAgent = state.agents.get(idleName)
  if (!idleAgent || idleAgent.state === 'complete') return

  // A turn only ends once its tools have: these ended without a result event
  for (const [tcId, tc] of state.toolCalls) {
    if (tc.agentId === idleName && tc.state === 'running') {
      state.toolCalls.set(tcId, { ...tc, state: 'complete', completeTime: currentTime })
    }
  }
  if (idleAgent.state !== 'idle') setIdle(idleAgent, currentTime, state, ctx)
}

export function handleModelDetected(
  payload: Record<string, unknown>,
  state: MutableEventState,
  ctx: ProcessEventContext,
): void {
  const agentName = asString(payload.agent)
  const model = asString(payload.model)
  const agent = state.agents.get(agentName)
  if (agent) {
    state.agents.set(agentName, {
      ...agent,
      model,
      tokensMax: ctx.getContextWindowSize(model),
    })
  }
  recordTimelineModel(state, agentName, model)
}

/** Add a model to the agent's timeline entry, which outlives the agent node. */
function recordTimelineModel(state: MutableEventState, agentName: string, model: string): void {
  const entry = state.timelineEntries.get(agentName)
  if (!entry) return
  const updated = withTimelineModel(entry, model)
  if (updated !== entry) state.timelineEntries.set(agentName, updated)
}
