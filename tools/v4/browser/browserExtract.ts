/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 *
 * Aiden — local-first agent.
 */
/**
 * tools/v4/browser/browserExtract.ts — `browser_extract` wrapper.
 *
 * Returns the visible text of the current page (Playwright's
 * `page.locator('body').innerText()`). Stale state is the agent's
 * problem — if the page hasn't been navigated, it returns whatever
 * was loaded last. Read-only as far as DOM and network go.
 *
 * Status: PHASE 7. Read-only.
 */

import type { ToolHandler } from '../../../core/v4/toolRegistry';
import { pwSnapshot } from '../../../core/playwrightBridge';
import { sanitizeExtracted } from './redactContent';
import { withBrowserState } from './_observer';

const _browserExtractTool: ToolHandler = {
  schema: {
    name: 'browser_extract',
    description:
      'Extract the visible text content of the current browser page. Requires the browser to be on a page (navigate first using a Phase-8 navigation tool, or via the search-then-click flow).',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  category: 'browser',
  mutates: false,
  toolset: 'browser',
  riskTier: 'safe',   // v4.4 Phase 1
  async execute() {
    const r = await pwSnapshot();
    // B5.1 — secrets redacted + fenced as untrusted before reaching the model.
    if (r.ok) return { success: true, text: sanitizeExtracted(r.text ?? '') };
    return { success: false, error: r.error };
  },
};

// v4.3 Phase 1 — observer HOC.
export const browserExtractTool = withBrowserState(_browserExtractTool);
