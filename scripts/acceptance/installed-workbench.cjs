#!/usr/bin/env node
'use strict'

const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

async function main () {
  const installed = path.resolve(process.argv[2])
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'aiden-installed-'))
  const env = {
    ...process.env, AIDEN_HOME: profile, AIDEN_DAEMON: '0',
    AIDEN_DESKTOP_WORKBENCH: '1', AIDEN_DESKTOP_CREDENTIALS_IPC: '1', AIDEN_NO_UPDATE_CHECK: '1',
  }
  for (const name of ['AIDEN_MANAGED_TEST', 'AIDEN_BILLING_ORIGIN', 'NODE_OPTIONS', 'NODE_PATH', 'AIDEN_TOKEN_KEY', 'AIDEN_SECRET_KEY']) delete env[name]
  const entry = path.join(installed, 'dist', 'cli', 'v4', 'aidenCLI.js')
  const start = performance.now()
  const child = fork(entry, ['web', '--no-open', '--port', '0'], {
    cwd: profile, env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  try {
    const signal = AbortSignal.timeout(120_000)
    const [request] = await once(child, 'message', { signal })
    assert.equal(request.type, 'aiden-desktop-credentials-request')
    const ready = once(child, 'message', { signal })
    child.send({ type: 'aiden-desktop-credentials', token: '01'.repeat(32), integration: '02'.repeat(32) })
    const [message] = await ready
    assert.equal(message.type, 'aiden-workbench-ready')
    assert.ok(Number.isInteger(message.port) && message.port > 0 && message.port <= 65535)
    const origin = 'http://127.0.0.1:' + message.port
    const health = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(15_000) }).then(response => response.json())
    assert.equal(health.ok, true)
    const html = await fetch(origin, { signal: AbortSignal.timeout(15_000) })
    assert.equal(html.status, 200)
    const policy = html.headers.get('content-security-policy')
    assert.match(policy, /script-src 'self' 'sha256-/)
    assert.doesNotMatch(policy.split(';').find(directive => directive.trim().startsWith('script-src')), /unsafe-inline/)
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(20_000) })
    child.send({ type: 'aiden-workbench-shutdown' })
    const [code] = await exited
    assert.equal(code, 0)
    console.log(JSON.stringify({ version: health.version, platform: process.platform, arch: process.arch,
      startupAndShutdownMs: Math.round(performance.now() - start), csp: true, nativeSQLite: true }))
  } finally {
    if (child.exitCode === null) child.kill()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
