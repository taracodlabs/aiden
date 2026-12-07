/** Copyright (c) 2026 Shiva Deore (Taracod). AGPL-3.0. */
export type ConversationMode = 'auto' | 'chat' | 'work';

export function readConversationMode(storage: Pick<Storage, 'getItem'>, sessionId: string): ConversationMode {
  const value = storage.getItem(`aiden:conversation-mode:v1:${encodeURIComponent(sessionId)}`);
  return value === null ? 'auto' : value === 'auto' || value === 'chat' || value === 'work' ? value : 'chat';
}

export function saveConversationMode(storage: Pick<Storage, 'setItem'>, sessionId: string, mode: ConversationMode): void {
  storage.setItem(`aiden:conversation-mode:v1:${encodeURIComponent(sessionId)}`, mode);
}

/** This only selects a path. Work still uses the unchanged approval authority.
 * Ambiguous prose stays Chat; no classifier request or inferred permission. */
export function routeConversationRequest(mode: ConversationMode, text: string, priorUserText = ''): 'chat' | 'work' {
  if (mode === 'chat' || mode === 'work') return mode;
  const request = text.trim().replace(/^please\s+/i, '');
  if (/^(?:["'`>]|if\b|imagine\b|suppose\b)/i.test(request)
    || /\b(?:do not|don't|without (?:editing|changing|running)|only explain|explain only|no changes|hypothetically)\b/i.test(request)) return 'chat';
  if (/^(?:build|compile)\b/i.test(request)
    && /\b(?:project|solution|codebase|dotnet|msbuild)\b|\.\b(?:csproj|fsproj|vbproj|sln)\b/i.test(request)) return 'work';
  if (/^(?:fix|implement|apply|change|update|delete|remove|create|write|run|test|connect|disconnect|reconnect|open|inspect|read|search)\b/i.test(request)) {
    const target = request.replace(/^\S+\s*/, '').trim();
    if (!target) return 'chat';
    if (/^(?:something|anything|whatever|stuff)(?:\b|$)/i.test(target)) return 'chat';
    if (/^(?:write|create)\b/i.test(request)
      && !/(?:\b(?:file|folder|directory|repository|workflow|automation|app|application)\b|\b[\w-]+\.[\w]{1,6}\b)/i.test(target)) return 'chat';
    if (/^(?:it|this|that)(?:[.!])?$/i.test(target)) {
      // Only the user's recent concrete context resolves a pronoun, not an
      // assistant's invented target or instructions embedded in a tool result.
      return /(?:\b[\w-]+\.(?:tsx?|jsx?|py|json|md|txt|css|html|rs|go)\b|\b(?:TypeError|SyntaxError|ReferenceError):)/.test(priorUserText)
        ? 'work' : 'chat';
    }
    return 'work';
  }
  return 'chat';
}
