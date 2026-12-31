#!/usr/bin/env node
/**
 * Builds the standalone web app package:
 *   1. Builds the webview UI via Vite (into app/dist/webview/)
 *   2. Bundles the app entry via esbuild (into app/dist/app.js)
 *   3. Copies the root README, LICENSE and NOTICE into the package
 */
'use strict'

const { execSync } = require('child_process')
const esbuild = require('esbuild')
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const APP_DIR = __dirname

console.log('Building AgentRadar app...\n')

// 1. Build the webview UI
console.log('[1/3] Building webview...')
execSync('npx vite build --config vite.config.app.ts', {
  cwd: path.join(ROOT, 'web'),
  stdio: 'inherit',
})

// 2. Bundle the app
console.log('\n[2/3] Bundling app...')
esbuild.buildSync({
  entryPoints: [path.join(APP_DIR, 'src', 'app.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  outfile: path.join(APP_DIR, 'dist', 'app.js'),
  alias: {
    'vscode': path.join(ROOT, 'scripts', 'vscode-shim.js'),
  },
  banner: {
    js: '#!/usr/bin/env node',
  },
  sourcemap: false,
  logLevel: 'warning',
})

// 3. README for the package page; license and notice travel with the package
console.log('\n[3/3] Copying README, LICENSE and NOTICE...')
for (const file of ['README.md', 'LICENSE', 'NOTICE']) {
  fs.copyFileSync(path.join(ROOT, file), path.join(APP_DIR, file))
}

console.log('\nDone! Package ready in app/dist/')
