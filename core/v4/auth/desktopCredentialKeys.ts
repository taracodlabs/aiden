/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */

import { once } from 'node:events';

type DesktopCredentialKeys = Readonly<{ token: string; integration: string }>;

let keys: DesktopCredentialKeys | undefined;

/** Desktop credentials stay in this process and never enter tool environments. */
export async function receiveDesktopCredentialKeys(): Promise<void> {
  if (process.env.AIDEN_DESKTOP_CREDENTIALS_IPC !== '1') return;
  if (process.env.AIDEN_DESKTOP_WORKBENCH !== '1' || !process.send || !process.connected) {
    throw new Error('Desktop credential setup requires the trusted launcher.');
  }
  const reply = once(process, 'message', { signal: AbortSignal.timeout(15_000) });
  process.send({ type: 'aiden-desktop-credentials-request' });
  const [message] = await reply;
  if (
    message?.type !== 'aiden-desktop-credentials'
    || typeof message.token !== 'string' || !/^[0-9a-f]{64}$/.test(message.token)
    || typeof message.integration !== 'string' || !/^[0-9a-f]{64}$/.test(message.integration)
  ) {
    throw new Error('Desktop credential setup received invalid keys.');
  }
  keys = Object.freeze({ token: message.token, integration: message.integration });
}

export function desktopCredentialKey(name: keyof DesktopCredentialKeys): string | undefined {
  return keys?.[name];
}
