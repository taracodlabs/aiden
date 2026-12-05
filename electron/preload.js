// Copyright (c) 2026 Taracod / White Lotus. All rights reserved.
'use strict'

const { contextBridge } = require('electron')

contextBridge.exposeInMainWorld('aidenElectron', Object.freeze({
  isElectron: true,
  platform: process.platform,
}))
