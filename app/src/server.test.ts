import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'

import { listenErrorMessage } from './listen-error'

const ROOT = path.resolve(__dirname, '..', '..')

test('listenErrorMessage names the port and the way out', () => {
  const taken = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' })
  assert.match(listenErrorMessage(taken, 3001), /Port 3001 is already in use.*--port/)
  const denied = Object.assign(new Error('listen EACCES'), { code: 'EACCES' })
  assert.match(listenErrorMessage(denied, 80), /port 80: listen EACCES/)
})

test('the app exits non-zero with a clear message when the port is taken', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentradar-port-'))
  const blocker = http.createServer()
  await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
  const { port } = blocker.address() as { port: number }

  // Run the real startServer in a child, with the vscode shim the app build uses.
  const script = path.join(home, 'start.cjs')
  fs.writeFileSync(script, `
    const Module = require('module')
    const original = Module._resolveFilename
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'vscode') return ${JSON.stringify(path.join(ROOT, 'scripts', 'vscode-shim.js'))}
      return original.call(this, request, ...rest)
    }
    const { startServer } = require(${JSON.stringify(path.join(ROOT, 'app', 'src', 'server.ts'))})
    startServer({ port: ${port}, openBrowser: false, workspace: ${JSON.stringify(home)} })
  `)

  try {
    const child = spawn(process.execPath, ['--import', 'tsx', script], {
      cwd: ROOT,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      timeout: 30_000,
    })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    const code = await new Promise<number | null>(resolve => child.on('close', resolve))

    assert.equal(code, 1, stderr)
    assert.match(stderr, new RegExp(`Port ${port} is already in use`))
    // The discovery file is removed, so the hook script will not find a dead app.
    const discovery = path.join(home, '.claude', 'agentradar')
    assert.deepEqual(fs.readdirSync(discovery).filter(f => f.endsWith('.json')), [])
  } finally {
    blocker.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
