#!/usr/bin/env node
// Copyright (c) 2026 Taracod / White Lotus. All rights reserved.
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const pkg = require('../package.json')

const root = path.resolve(__dirname, '..')
const [archiveArg, flag = '--dir'] = process.argv.slice(2)
if (!archiveArg || !['--dir', '--win', '--mac', '--linux'].includes(flag)) {
  throw new Error('Usage: npm run dist -- <aiden-runtime.tgz> [--dir|--win|--mac|--linux]')
}
const archive = path.resolve(archiveArg)
if (!fs.statSync(archive).isFile()) throw new Error('Provide a packed Aiden Runtime archive.')
if (![20, 22].includes(Number(process.versions.node.split('.')[0]))) throw new Error('Use a supported Node 20 or Node 22 runtime.')
if (flag !== '--dir' && { '--win': 'win32', '--mac': 'darwin', '--linux': 'linux' }[flag] !== process.platform) {
  throw new Error('Build the installer on its target OS so bundled Node and SQLite match.')
}
const npm = process.env.npm_execpath
if (!npm || !fs.existsSync(npm)) throw new Error('Launch the desktop build through npm.')

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'aiden-desktop-'))
const runtime = path.join(stage, 'runtime')
fs.mkdirSync(runtime)
const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', PUPPETEER_SKIP_DOWNLOAD: '1' }
function run (args, cwd) {
  const result = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit' })
  if (result.status !== 0) throw result.error || new Error('Desktop preparation step failed.')
}
run([npm, 'install', '--prefix', runtime, '--omit=dev', '--no-audit', '--no-fund', archive], stage)
const installed = require(path.join(runtime, 'node_modules', 'aiden-runtime', 'package.json'))
if (installed.name !== pkg.name || installed.version !== pkg.version) throw new Error('Desktop/runtime version mismatch.')

for (const file of ['package.json', 'package-lock.json', 'node_modules/.package-lock.json',
  'node_modules/aiden-runtime/.aiden-install.json']) {
  fs.rmSync(path.join(runtime, file), { force: true })
}
const nodeName = process.platform === 'win32' ? 'node.exe' : 'node'
fs.copyFileSync(process.execPath, path.join(runtime, nodeName))
if (process.platform !== 'win32') fs.chmodSync(path.join(runtime, nodeName), 0o755)
const nodeLicense = [path.join(path.dirname(process.execPath), 'LICENSE'), path.join(path.dirname(process.execPath), '..', 'LICENSE')]
  .find(candidate => fs.existsSync(candidate))
if (!nodeLicense) throw new Error('Use an official Node distribution with its license.')
fs.copyFileSync(nodeLicense, path.join(runtime, 'NODE-LICENSE.txt'))
fs.mkdirSync(path.join(stage, 'electron'))
fs.mkdirSync(path.join(stage, 'assets'))
fs.copyFileSync(path.join(root, 'scripts', 'acceptance', 'verify-desktop-runtime.cjs'), path.join(stage, 'verify-desktop-runtime.cjs'))
for (const file of ['electron/main.js', 'electron/preload.js', 'electron/loading.html', 'assets/icon.png', 'assets/icon.ico', 'LICENSE']) {
  if (fs.existsSync(path.join(root, file))) fs.copyFileSync(path.join(root, file), path.join(stage, file))
}
const { win, mac, linux, nsis, appId, productName, copyright } = pkg.build
const { include, ...nsisSettings } = nsis
const build = {
  appId, productName, copyright, win, mac, linux, nsis: { ...nsisSettings, oneClick: true },
  files: ['electron/**/*', 'assets/**/*', 'package.json', 'LICENSE'],
  extraResources: [
    { from: 'runtime', to: 'runtime', filter: ['node.exe', 'node', 'NODE-LICENSE.txt'] },
    { from: 'runtime/node_modules', to: 'runtime/node_modules' },
  ],
  afterPack: './verify-desktop-runtime.cjs',
  directories: { output: path.join(root, 'release', process.platform + '-' + process.arch) },
  electronVersion: pkg.devDependencies.electron, asar: true, npmRebuild: false,
}
if (process.env.AIDEN_DESKTOP_ELECTRON_ZIP) {
  const zip = path.resolve(process.env.AIDEN_DESKTOP_ELECTRON_ZIP)
  const expectedName = 'electron-v' + build.electronVersion + '-' + process.platform + '-' + process.arch + '.zip'
  const checksums = require(path.join(root, 'node_modules/electron/checksums.json'))
  const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(zip)).digest('hex')
  if (path.basename(zip) !== expectedName || digest !== checksums[expectedName]) {
    throw new Error('Electron distribution does not match the official platform checksum.')
  }
  build.electronDist = zip
}
const appManifest = {
  name: 'aiden-desktop', version: pkg.version, description: pkg.description, author: pkg.author,
  license: pkg.license, homepage: pkg.homepage, packageManager: pkg.packageManager, main: 'electron/main.js', private: true, build,
}
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(appManifest, null, 2) + '\n')
console.log(JSON.stringify({ stage, runtimeVersion: installed.version, bundledNode: process.versions.node }))
run([require.resolve('electron-builder/cli.js'), flag, '--publish', 'never'], stage)
