/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 *
 * Aiden — local-first agent.
 */
/**
 * tools/v4/browser/browserScreenshot.ts — `browser_screenshot` wrapper.
 *
 * Captures a screenshot of the current Playwright page. The bridge
 * (`core/playwrightBridge.ts`) maintains one persistent Chromium
 * context across all browser tools — no fresh browser is launched
 * per call. The screenshot file lives in Aiden's runtime artifact storage.
 *
 * Capturing does not mutate the page, but it does persist an artifact.
 *
 * Status: PHASE 7. Read-only.
 */

import type { ToolHandler } from '../../../core/v4/toolRegistry';
import { pwScreenshot } from '../../../core/playwrightBridge';
import { currentBrowserExecutionScope } from '../../../core/v4/browser/browserExecutionScope';
import { withBrowserState } from './_observer';

const _browserScreenshotTool: ToolHandler = {
  schema: {
    name: 'browser_screenshot',
    description:
      'Take a screenshot of the current browser page (the page you previously navigated to). Saves to disk and returns the file path. Requires that the browser was opened earlier in this session.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  category: 'browser',
  mutates: true,
  toolset: 'browser',
  riskTier: 'safe',   // v4.4 Phase 1
  buildPreview() {
    return {
      tool: 'browser_screenshot', args: {}, riskTier: 'safe',
      sideEffects: [{ type: 'create_file', path: '<aiden-home>/artifacts/screenshots/<timestamp>.png', bytes: 0 }],
      detectedRisks: [], summary: 'Would capture the current page to Aiden artifact storage.',
    };
  },
  async execute() {
    const r = await pwScreenshot();
    if (r.ok) {
      const scope = currentBrowserExecutionScope();
      const session = scope?.authority.getSession(scope.session.browserSessionId);
      return {
        success: true,
        path: r.path,
        ...(scope ? { browserSessionId: scope.session.browserSessionId } : {}),
        ...(session?.controlledTabId ? { tabId: session.controlledTabId } : {}),
      };
    }
    return { success: false, error: r.error };
  },
};

// v4.3 Phase 1 — observer HOC.
export const browserScreenshotTool = withBrowserState(_browserScreenshotTool);
