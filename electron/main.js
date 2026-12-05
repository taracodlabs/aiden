// Copyright (c) 2026 Taracod / White Lotus. All rights reserved.
'use strict'

const { app, BrowserWindow, Menu, Tray, nativeImage, session, dialog, safeStorage, shell } = require('electron')
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

let child
let window
let tray
let origin
let keepRunning = false
let quitting = false
let gracefulExit = false
let stopping = false
let profile
let testBilling

// Resolve before locking or creating any Chromium session.
function configureProfile () {
  const options = process.argv.slice(1)
  function option (name) {
    const matches = options.filter(arg => arg === name || arg.startsWith(name + '='))
    if (matches.length === 0) return
    if (matches.length !== 1 || !matches[0].startsWith(name + '=') || !matches[0].slice(name.length + 1)) {
      throw new Error('Use exactly one ' + name + '=VALUE argument.')
    }
    return matches[0].slice(name.length + 1)
  }

  const requested = option('--user-data-dir')
  const billing = option('--aiden-test-billing')
  const certificate = option('--aiden-test-ca')
  if (requested) {
    if (!path.isAbsolute(requested)) throw new Error('The desktop profile path must be absolute.')
    fs.mkdirSync(requested, { recursive: true, mode: 0o700 })
    profile = fs.realpathSync(requested)
    app.setPath('userData', profile)
    for (const [name, directory] of [['sessionData', 'session'], ['temp', 'temp']]) {
      const target = profileDirectory(directory)
      app.setPath(name, target)
    }
  } else {
    profile = app.getPath('userData')
  }

  if (billing || certificate) {
    if (!requested || !billing || !certificate || !path.isAbsolute(certificate)) {
      throw new Error('TEST billing requires an explicit profile, an HTTPS loopback origin, and an absolute CA certificate path.')
    }
    const url = new URL(billing)
    if (url.hostname !== '127.0.0.1' || url.protocol !== 'https:' || !url.port || url.origin !== billing) {
      throw new Error('TEST billing requires an explicit https://127.0.0.1:PORT origin.')
    }
    const ca = fs.realpathSync(certificate)
    const pem = fs.readFileSync(ca, 'utf8').trim()
    if (!/^-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/.test(pem)) {
      throw new Error('TEST billing requires a public PEM certificate.')
    }
    testBilling = { origin: billing, ca }
  }
  return Boolean(requested)
}

function profileDirectory (directory) {
  const target = path.join(profile, directory)
  fs.mkdirSync(target, { recursive: true, mode: 0o700 })
  const real = fs.realpathSync(target)
  if (path.relative(profile, real) !== directory) throw new Error('Desktop profile directory must stay inside the selected profile.')
  return real
}

function startupEvent (event, fields = {}) {
  if (!profile) return
  try {
    fs.appendFileSync(path.join(profileDirectory('logs'), 'desktop-startup.jsonl'),
      JSON.stringify({ time: new Date().toISOString(), event, ...fields }) + '\n', { mode: 0o600 })
  } catch {}
}

function createWindow () {
  window = new BrowserWindow({
    title: testBilling ? 'Aiden — TEST billing' : 'Aiden', width: 1280, height: 900, show: true, backgroundColor: '#0e0e0e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
    },
  })
  const contents = window.webContents
  contents.setWindowOpenHandler(({ url: target }) => {
    if (origin) {
      try {
        const source = new URL(contents.getURL())
        const destination = new URL(target)
        const testPortal = testBilling && destination.origin === testBilling.origin &&
            !destination.username && !destination.password && destination.pathname === '/' &&
            !destination.search && /^(|#privacy|#connect=[A-Za-z0-9-]{1,64})$/.test(destination.hash)
        const consent = destination.origin === 'https://connect.composio.dev' &&
          !destination.username && !destination.password && !destination.search && !destination.hash &&
          /^\/link\/[A-Za-z0-9_-]{1,256}$/.test(destination.pathname)
        const setup = destination.href === 'https://dashboard.composio.dev/' ||
          destination.href === 'https://docs.composio.dev/reference/authenticating-to-composio/project-api-key-permissions'
        const deviceSignIn = destination.href === 'https://auth.openai.com/codex/device'
        if (source.origin === origin && (testPortal || consent || setup || deviceSignIn)) {
          void shell.openExternal(destination.href).catch(() => startupEvent('external-browser-open-failed'))
        }
      } catch {}
    }
    return { action: 'deny' }
  })
  contents.on('will-attach-webview', event => event.preventDefault())
  for (const name of ['will-navigate', 'will-redirect']) {
    contents.on(name, (event, value) => {
      try {
        if (new URL(typeof value === 'string' ? value : value.url).origin === origin) return
      } catch {}
      event.preventDefault()
    })
  }
  window.on('close', event => {
    if (!quitting && keepRunning && tray) {
      event.preventDefault()
      window.hide()
    }
  })
  window.on('closed', () => { window = undefined })
  return window
}

function refreshTray () {
  if (!tray) return
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Aiden', click: showWindow },
    { label: 'Keep running when window closes', type: 'checkbox', checked: keepRunning,
      click: item => { keepRunning = item.checked; refreshTray() } },
    { type: 'separator' },
    { label: 'Quit Aiden', click: () => app.quit() },
  ]))
}

function showWindow () {
  if (quitting) return
  if (window) { window.show(); window.focus(); return }
  if (origin) void createWindow().loadURL(origin).catch(() => app.quit())
}

function credentials (profile) {
  if (!safeStorage.isEncryptionAvailable() ||
      (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error('Aiden needs an available OS keyring to protect this desktop profile.')
  }
  const filename = path.join(profile, 'credential-envelope.bin')
  let value
  try {
    value = JSON.parse(safeStorage.decryptString(fs.readFileSync(filename)))
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Aiden could not unlock this desktop profile.')
    value = { token: randomBytes(32).toString('hex'), integration: randomBytes(32).toString('hex') }
    fs.writeFileSync(filename, safeStorage.encryptString(JSON.stringify(value)), { flag: 'wx', mode: 0o600 })
  }
  if (!/^[a-f0-9]{64}$/.test(value.token) || !/^[a-f0-9]{64}$/.test(value.integration)) {
    throw new Error('Aiden could not unlock this desktop profile.')
  }
  return value
}


function startWorkbench (workspace, home, keys) {
  const resources = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'desktop-stage')
  const runtime = path.join(resources, 'runtime')
  const executable = path.join(runtime, process.platform === 'win32' ? 'node.exe' : 'node')
  const entry = path.join(runtime, 'node_modules', 'aiden-runtime', 'dist', 'cli', 'v4', 'aidenCLI.js')
  const env = {}
  const inherited = new Set([
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA',
    'LANG', 'LC_ALL', 'TZ', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
  ])
  for (const [name, value] of Object.entries(process.env)) {
    if (inherited.has(name.toUpperCase())) env[name] = value
  }
  if (process.platform === 'win32' && process.env.SystemRoot) {
    const pathKey = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH'
    const windowsPowerShell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0')
    env[pathKey] = [windowsPowerShell, env[pathKey]].filter(Boolean).join(path.delimiter)
  }
  const temp = isolatedProfile ? profileDirectory('temp') : app.getPath('temp')
  const subprocessHome = isolatedProfile ? profileDirectory('subprocess-home') : app.getPath('home')
  Object.assign(env, {
    HOME: subprocessHome, USERPROFILE: subprocessHome,
    APPDATA: isolatedProfile ? profileDirectory('roaming') : app.getPath('appData'),
    LOCALAPPDATA: isolatedProfile ? profileDirectory('local') : process.env.LOCALAPPDATA,
    XDG_CONFIG_HOME: isolatedProfile ? profileDirectory('config') : process.env.XDG_CONFIG_HOME,
    XDG_CACHE_HOME: isolatedProfile ? profileDirectory('cache') : process.env.XDG_CACHE_HOME,
    TMPDIR: temp, TEMP: temp, TMP: temp,
    AIDEN_HOME: home, AIDEN_DAEMON: '0', AIDEN_NO_UPDATE_CHECK: '1',
    AIDEN_DESKTOP_WORKBENCH: '1', AIDEN_DESKTOP_CREDENTIALS_IPC: '1',
    NODE_COMPILE_CACHE: profileDirectory('node-compile-cache'),
  })
  if (testBilling) Object.assign(env, {
    AIDEN_MANAGED_TEST: '1', AIDEN_BILLING_ORIGIN: testBilling.origin, NODE_EXTRA_CA_CERTS: testBilling.ca,
  })
  startupEvent('spawn', { testBilling: Boolean(testBilling) })
  return new Promise((resolve, reject) => {
    child = spawn(executable, [entry, 'web', '--no-open', '--port', '0'], {
      cwd: workspace, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    let phase = 'starting embedded Node'
    let stderrBytes = 0
    child.stderr.on('data', data => { stderrBytes += data.length })
    const timer = setTimeout(() => {
      startupEvent('timeout', { phase, stderrBytes })
      reject(new Error('Workbench timed out while ' + phase + '. See logs/desktop-startup.jsonl in your Aiden profile.'))
    }, 120_000)
    child.once('error', error => {
      clearTimeout(timer)
      startupEvent('spawn-error', { code: error.code })
      reject(new Error('Could not start embedded Node (' + (error.code || 'unknown error') + ').'))
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      startupEvent('exit', { code, signal, phase, stderrBytes })
      if (!origin) reject(new Error('Workbench stopped while ' + phase + ' (exit ' + (code ?? signal) + ').'))
      else if (!quitting) app.quit()
    })
    let credentialsSent = false
    const onMessage = message => {
      if (message?.type === 'aiden-desktop-credentials-request' && !credentialsSent) {
        credentialsSent = true
        phase = 'initializing the Workbench'
        startupEvent('credential-request')
        child.send({ type: 'aiden-desktop-credentials', token: keys.token, integration: keys.integration }, error => {
          if (error) {
            clearTimeout(timer)
            reject(new Error('The embedded Workbench could not receive its credential keys.'))
          }
        })
        return
      }
      clearTimeout(timer)
      child.off('message', onMessage)
      if (!credentialsSent || message?.type !== 'aiden-workbench-ready' || !Number.isInteger(message.port) || message.port < 1 || message.port > 65535) {
        reject(new Error('The embedded Workbench returned an invalid startup message.'))
        return
      }
      startupEvent('listener-ready', { port: message.port })
      resolve('http://127.0.0.1:' + message.port)
    }
    child.on('message', onMessage)
  })
}

let isolatedProfile
let configured = false
try {
  isolatedProfile = configureProfile()
  configured = true
} catch (error) {
  void app.whenReady().then(async () => {
    await dialog.showMessageBox({ type: 'error', title: 'Aiden profile setup failed',
      message: 'Aiden could not use the requested profile.', detail: error.message, buttons: ['Quit'] })
    app.quit()
  })
}

if (configured && !app.requestSingleInstanceLock()) app.quit()
else if (configured) {
  app.on('second-instance', showWindow)
  app.on('activate', showWindow)
  app.on('window-all-closed', () => { if (!keepRunning) app.quit() })
  app.on('before-quit', event => {
    quitting = true
    if (!child || child.exitCode !== null || child.signalCode !== null || gracefulExit) return
    event.preventDefault()
    if (stopping) return
    stopping = true
    child.once('exit', () => { gracefulExit = true; app.quit() })
    if (!child.connected) { child.kill(); return }
    child.send({ type: 'aiden-workbench-shutdown' }, error => { if (error) child.kill() })
    setTimeout(() => { if (child.exitCode === null) child.kill() }, 10_000).unref()
  })

  void app.whenReady().then(async () => {
    const workspace = profileDirectory('workspace')
    const home = profileDirectory('runtime')
    startupEvent('profile-ready', { isolated: isolatedProfile, testBilling: Boolean(testBilling) })
    const localSession = session.defaultSession
    const canNotify = (permission, url) => {
      try { return permission === 'notifications' && new URL(url).origin === origin }
      catch { return false }
    }
    localSession.setPermissionCheckHandler((_contents, permission, url) => canNotify(permission, url))
    localSession.setPermissionRequestHandler((_contents, permission, callback, details) =>
      callback(details.isMainFrame === true && canNotify(permission, details.requestingUrl)))
    const desktop = createWindow()
    const loading = desktop.loadFile(path.join(__dirname, 'loading.html'))
    const [workbenchOrigin] = await Promise.all([startWorkbench(workspace, home, credentials(profile)), loading])
    if (quitting || desktop.isDestroyed()) return
    origin = workbenchOrigin
    await desktop.loadURL(origin)
    const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png'))
    if (!icon.isEmpty()) {
      tray = new Tray(icon.resize({ width: 16, height: 16 }))
      tray.setToolTip('Aiden')
      tray.on('click', showWindow)
      refreshTray()
    }
  }).catch(async error => {
    startupEvent('startup-failed')
    if (quitting) return
    if (window && !window.isDestroyed()) {
      window.show()
      await dialog.showMessageBox(window, { type: 'error', title: 'Aiden could not start',
        message: 'Workbench failed to start', detail: error.message, buttons: ['Quit'] })
    } else {
      dialog.showErrorBox('Aiden could not start', error.message)
    }
    app.quit()
  })
}
