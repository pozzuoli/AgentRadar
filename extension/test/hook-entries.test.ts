/**
 * Unit tests for settings.json hook handling.
 *
 * The invariant: AgentRadar only ever touches its own hooks. Other tools
 * register loopback HTTP hooks too (#73), and a settings file we can't parse
 * must never be overwritten.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  isAgentRadarHook, hasAgentRadarHook,
  mergeAgentRadarHooks,
  readSettingsFile, writeJsonAtomic,
} from '../src/hook-entries'

const HOOK_CMD = '"/usr/bin/node" "/home/u/.claude/agentradar/hook.js"'
const foreignHttp = () => ({ hooks: [{ type: 'http', url: 'http://127.0.0.1:19847/hook/9207692e/session-start' }] })

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentradar-hooks-'))
}

describe('isAgentRadarHook', () => {
  it('matches our command hook on POSIX and Windows paths', () => {
    assert.equal(isAgentRadarHook({ hooks: [{ command: HOOK_CMD }] }), true)
    assert.equal(isAgentRadarHook({ hooks: [{ command: '"C:\\node.exe" "C:\\Users\\u\\.claude\\agentradar\\hook.js"' }] }), true)
  })

  it("does not match other tools' hooks", () => {
    assert.equal(isAgentRadarHook(foreignHttp()), false)
    assert.equal(isAgentRadarHook({ hooks: [{ command: 'other-tool notify' }] }), false)
    assert.equal(isAgentRadarHook({}), false)
  })
})

describe('mergeAgentRadarHooks', () => {
  it('replaces our entries and keeps everything else', () => {
    const settings: Record<string, unknown> = {
      permissions: { allow: ['Bash(ls)'] },
      hooks: {
        SessionStart: [foreignHttp()],
        Stop: [{ hooks: [{ type: 'command', command: '"/old/node" "/x/.claude/agentradar/hook.js"' }] }],
        UserPromptSubmit: [foreignHttp()],
      },
    }
    const entry = { hooks: [{ type: 'command', command: HOOK_CMD, timeout: 2 }] }
    mergeAgentRadarHooks(settings, entry, ['SessionStart', 'Stop'])
    mergeAgentRadarHooks(settings, entry, ['SessionStart', 'Stop'])

    const hooks = settings.hooks as Record<string, unknown[]>
    assert.deepEqual(hooks.SessionStart, [foreignHttp(), entry])
    assert.deepEqual(hooks.Stop, [entry])
    assert.deepEqual(hooks.UserPromptSubmit, [foreignHttp()])
    assert.deepEqual(settings.permissions, { allow: ['Bash(ls)'] })
  })
})

describe('hasAgentRadarHook', () => {
  it('is false when only another tool has loopback hooks', () => {
    assert.equal(hasAgentRadarHook({ hooks: { SessionStart: [foreignHttp()] } }), false)
    assert.equal(hasAgentRadarHook({ hooks: { SessionStart: [{ hooks: [{ command: HOOK_CMD }] }] } }), true)
    assert.equal(hasAgentRadarHook({}), false)
  })
})

describe('coexistence with upstream Agent Flow', () => {
  const upstreamCmd = { type: 'command', command: '"/usr/bin/node" "/home/u/.claude/agent-flow/hook.js"' }
  const upstreamHttp = { type: 'http', url: 'http://127.0.0.1:52341' }

  it('does not treat upstream hooks as ours', () => {
    assert.equal(isAgentRadarHook({ hooks: [upstreamCmd] }), false)
    assert.equal(isAgentRadarHook({ hooks: [upstreamHttp] }), false)
  })

  it('adds our hook beside theirs, also when both share an entry', () => {
    const ours = { type: 'command', command: HOOK_CMD }
    const entry = { hooks: [{ type: 'command', command: HOOK_CMD, timeout: 2 }] }
    const settings: Record<string, unknown> = {
      hooks: { Stop: [{ hooks: [upstreamCmd] }, { hooks: [upstreamHttp] }, { hooks: [upstreamCmd, ours] }] },
    }
    mergeAgentRadarHooks(settings, entry, ['Stop'])

    assert.deepEqual((settings.hooks as Record<string, unknown[]>).Stop, [
      { hooks: [upstreamCmd] }, { hooks: [upstreamHttp] }, { hooks: [upstreamCmd] }, entry,
    ])
  })
})

describe('readSettingsFile', () => {
  it('treats a missing or empty file as empty settings', () => {
    const dir = tmpDir()
    assert.deepEqual(readSettingsFile(path.join(dir, 'missing.json')), { ok: true, settings: {} })
    fs.writeFileSync(path.join(dir, 'empty.json'), '  \n')
    assert.deepEqual(readSettingsFile(path.join(dir, 'empty.json')), { ok: true, settings: {} })
  })

  it('reports invalid JSON and non-object values as errors', () => {
    const dir = tmpDir()
    fs.writeFileSync(path.join(dir, 'trailing-comma.json'), '{ "a": 1, }')
    fs.writeFileSync(path.join(dir, 'array.json'), '[]')
    assert.equal(readSettingsFile(path.join(dir, 'trailing-comma.json')).ok, false)
    assert.equal(readSettingsFile(path.join(dir, 'array.json')).ok, false)
  })
})

describe('writeJsonAtomic', () => {
  it('writes the file, creating parent dirs, and leaves no temp file behind', () => {
    const dir = tmpDir()
    const file = path.join(dir, 'nested', 'settings.json')
    writeJsonAtomic(file, { a: 1 })
    assert.equal(fs.readFileSync(file, 'utf-8'), '{\n  "a": 1\n}\n')
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json'])
  })
})
