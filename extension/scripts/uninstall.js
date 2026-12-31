#!/usr/bin/env node
/**
 * vscode:uninstall script — runs when the extension is uninstalled.
 * Removes AgentRadar hooks from ALL known Claude Code settings files,
 * then deletes the entire ~/.claude/agentradar/ directory.
 *
 * Sources for workspace discovery (checked in order, deduplicated):
 * 1. workspaces.json manifest — persists across crashes/restarts
 * 2. Discovery files ({hash}-{pid}.json) — fallback for older versions
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const HOOK_COMMAND_MARKER = 'agentradar/hook.js';
// Only our own command hook is removed. Other tools' hooks, upstream Agent Flow's
// included, must be left alone. Mirrors src/hook-entries.ts.
const DISCOVERY_DIR = path.join(os.homedir(), '.claude', 'agentradar');
const MANIFEST_PATH = path.join(DISCOVERY_DIR, 'workspaces.json');

// ─── Remove hooks from a settings file ─────────────────────────────────────

function removeHooksFromFile(settingsPath) {
  try {
    if (!fs.existsSync(settingsPath)) { return; }
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    const hooks = settings.hooks;
    if (!hooks || typeof hooks !== 'object') { return; }

    let changed = false;
    for (const [event, entries] of Object.entries(hooks)) {
      if (!Array.isArray(entries)) { continue; }
      let removed = false;
      const filtered = entries.flatMap(entry => {
        const others = entry.hooks?.filter(h => !h.command?.replace(/\\/g, '/').includes(HOOK_COMMAND_MARKER));
        if (!others || others.length === entry.hooks.length) { return [entry]; }
        removed = true;
        return others.length ? [{ ...entry, hooks: others }] : [];
      });
      if (removed) {
        changed = true;
        if (filtered.length === 0) {
          delete hooks[event];
        } else {
          hooks[event] = filtered;
        }
      }
    }

    if (!changed) { return; }

    if (Object.keys(hooks).length === 0) { delete settings.hooks; }

    if (Object.keys(settings).length === 0) {
      fs.unlinkSync(settingsPath);
    } else {
      const tmpPath = `${settingsPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2) + '\n');
      fs.renameSync(tmpPath, settingsPath);
    }
  } catch { /* best effort */ }
}

// ─── Collect all known workspace paths ──────────────────────────────────────

function collectWorkspaces() {
  const workspaces = new Set();

  // Source 1: workspaces.json manifest
  try {
    if (fs.existsSync(MANIFEST_PATH)) {
      const data = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf-8'));
      if (Array.isArray(data)) {
        for (const w of data) { workspaces.add(w); }
      }
    }
  } catch { /* skip */ }

  // Source 2: discovery files (fallback — covers versions before the manifest existed)
  try {
    if (fs.existsSync(DISCOVERY_DIR)) {
      const files = fs.readdirSync(DISCOVERY_DIR).filter(f => f.endsWith('.json') && f !== 'workspaces.json');
      for (const file of files) {
        try {
          const d = JSON.parse(fs.readFileSync(path.join(DISCOVERY_DIR, file), 'utf-8'));
          if (d.workspace) { workspaces.add(d.workspace); }
        } catch { /* skip */ }
      }
    }
  } catch { /* skip */ }

  return workspaces;
}

// ─── Main ───────────────────────────────────────────────────────────────────

// 1. Global settings
removeHooksFromFile(path.join(os.homedir(), '.claude', 'settings.json'));

// 2. All known project-level settings
for (const workspace of collectWorkspaces()) {
  removeHooksFromFile(path.join(workspace, '.claude', 'settings.local.json'));
}

// 3. Delete entire agentradar directory (manifest, discovery files, hook script)
try { fs.rmSync(DISCOVERY_DIR, { recursive: true, force: true }); } catch { /* best effort */ }
