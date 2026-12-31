/**
 * Pure helpers for reading and rewriting Claude Code settings.json hook entries.
 *
 * Kept free of `vscode` so they can be unit tested. scripts/setup.js and
 * extension/scripts/uninstall.js are plain JS and mirror the matching rules;
 * keep the three in sync.
 */

import * as fs from 'fs'
import * as path from 'path'
import { ClaudeHookDef, ClaudeHookEntry } from './protocol'
import { HOOK_COMMAND_MARKER } from './discovery'

/**
 * Only the command hook that runs our own script is ours. Loopback HTTP hooks,
 * bare origin included, belong to other tools (upstream Agent Flow among them).
 */
function isOwnHookDef(h: ClaudeHookDef): boolean {
  // Normalize backslashes so Windows paths (C:\...\agentradar\hook.js) match.
  return !!h.command?.replace(/\\/g, '/').includes(HOOK_COMMAND_MARKER)
}

/** Check whether a single hook entry holds an AgentRadar hook */
export function isAgentRadarHook(entry: ClaudeHookEntry): boolean {
  return !!entry?.hooks?.some(isOwnHookDef)
}

/** Drop our hooks from `entries`. Hooks of other tools sharing an entry stay. */
function withoutOwnHooks(entries: ClaudeHookEntry[]): ClaudeHookEntry[] {
  return entries.flatMap(entry => {
    if (!isAgentRadarHook(entry)) { return [entry] }
    const others = entry.hooks!.filter(h => !isOwnHookDef(h))
    return others.length ? [{ ...entry, hooks: others }] : []
  })
}

export type SettingsReadResult =
  | { ok: true; settings: Record<string, unknown> }
  | { ok: false; error: string }

/**
 * Read a settings file. A missing file reads as `{}`. A file that exists but
 * can't be parsed is reported as an error so callers never overwrite it.
 */
export function readSettingsFile(settingsPath: string): SettingsReadResult {
  let raw: string
  try {
    raw = fs.readFileSync(settingsPath, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return { ok: true, settings: {} } }
    return { ok: false, error: (err as Error).message }
  }
  if (raw.trim() === '') { return { ok: true, settings: {} } }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'top-level value is not an object' }
    }
    return { ok: true, settings: parsed }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}

/** Write JSON via temp file + rename so a crash mid-write can't truncate the file. */
export function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2) + '\n')
  fs.renameSync(tmpPath, filePath)
}

/**
 * Replace AgentRadar's hooks for each event with `hookEntry`, leaving every
 * other tool's hooks untouched. Mutates and returns `settings`.
 */
export function mergeAgentRadarHooks(
  settings: Record<string, unknown>,
  hookEntry: ClaudeHookEntry,
  events: readonly string[],
): Record<string, unknown> {
  const hooks = (settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {}) as Record<string, unknown>
  for (const event of events) {
    const existing = Array.isArray(hooks[event]) ? hooks[event] as ClaudeHookEntry[] : []
    hooks[event] = [...withoutOwnHooks(existing), hookEntry]
  }
  settings.hooks = hooks
  return settings
}

/** True if any event in `settings` has an AgentRadar hook. */
export function hasAgentRadarHook(settings: Record<string, unknown>): boolean {
  const hooks = settings.hooks
  if (!hooks || typeof hooks !== 'object') { return false }
  return Object.values(hooks).some(entries =>
    Array.isArray(entries) && entries.some(entry => isAgentRadarHook(entry as ClaudeHookEntry)),
  )
}
