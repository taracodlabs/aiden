/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const binary = process.platform === 'win32' ? 'node.exe' : 'node'
const output = path.resolve('release', process.platform + '-' + process.arch)
const packaged = fs.readdirSync(output, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(output, entry.name))
  .flatMap((dir) => process.platform === 'darwin'
    ? fs.readdirSync(dir).filter((name) => name.endsWith('.app')).map((name) => path.join(dir, name, 'Contents', 'Resources', 'runtime'))
    : [path.join(dir, 'resources', 'runtime')])
  .filter((dir) => fs.existsSync(path.join(dir, binary)))
if (!packaged.length) throw new Error('Could not locate the packaged embedded runtime.')
for (const runtime of packaged) {
  const checked = spawnSync(path.join(runtime, binary), [
    path.join(__dirname, 'installed-workbench.cjs'),
    path.join(runtime, 'node_modules', 'aiden-runtime'),
  ], { stdio: 'inherit' })
  if (checked.status !== 0) throw checked.error || new Error('Packaged Workbench failed its native runtime check.')
}
