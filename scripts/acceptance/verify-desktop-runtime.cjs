/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')

module.exports = function verifyDesktopRuntime ({ appOutDir, electronPlatformName, packager }) {
  const runtime = path.join(packager.getResourcesDir(appOutDir), 'runtime')
  const app = path.join(runtime, 'node_modules', 'aiden-runtime')
  const binary = electronPlatformName === 'win32' ? 'node.exe' : 'node'
  for (const file of [
    path.join(runtime, binary),
    path.join(runtime, 'NODE-LICENSE.txt'),
    path.join(app, 'dist', 'cli', 'v4', 'aidenCLI.js'),
    path.join(app, 'dashboard-next', 'out', 'index.html'),
  ]) {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Required packaged desktop resource is missing: ' + path.relative(runtime, file))
    }
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'))
  if (manifest.name !== 'aiden-runtime' || manifest.version !== packager.appInfo.version) {
    throw new Error('Packaged desktop runtime version does not match the installer.')
  }
}
