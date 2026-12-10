/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 *
 * Aiden — local-first agent.
 */
/**
 * cli/v4/commands/mcpCatalog.ts — v4.12 Slice 4
 *
 * A CURATED, STATIC catalog of MCP servers shipped in-repo — deliberately NOT a
 * live registry (supply-chain/trust, offline, local-first). It is display +
 * pre-fill only: `/mcp catalog add <slug>` funnels through the SAME `/mcp add`
 * confirm gate (see mcpManage.ts::addServer) and never bypasses it.
 *
 * Entries are official MCP servers that work today. stdio/no-auth ones connect
 * immediately; the OAuth/streamable one (GitHub remote) is usable via the
 * 3a–3c arc: `/mcp catalog add github` → `/mcp auth github` → ready.
 */

export type CatalogTransport = 'stdio' | 'streamable' | 'sse';
export type CatalogAuth = 'none' | 'oauth';

export interface CatalogEntry {
  /** Stable, slug-friendly key + default server name. */
  slug: string;
  name: string;
  description: string;
  transport: CatalogTransport;
  auth: CatalogAuth;
  /** stdio: the launcher command (e.g. 'npx' / 'uvx'). */
  command?: string;
  /** stdio: base args; user trailing args (e.g. a path) are appended on add. */
  args?: string[];
  /** http (streamable/sse): the single endpoint URL. */
  baseUrl?: string;
  /**
   * v4.14 — static OAuth client config for providers with NO Dynamic Client
   * Registration (e.g. GitHub). Carries the pre-registered PUBLIC client id
   * (device flow uses no secret) + the RFC 8628 device-authorization endpoint
   * (rarely published in AS metadata) + requested scopes. `clientId` may be
   * empty in the shipped catalog when Aiden hasn't registered an app yet —
   * it's then supplied at runtime via `AIDEN_MCP_<SLUG>_CLIENT_ID`.
   */
  oauth?: {
    clientId: string;
    deviceAuthorizationEndpoint: string;
    scopes?: string[];
  };
  /**
   * v4.14 — true ONLY once a real end-to-end OAuth connect has been proven for
   * this entry. Unverified OAuth entries are surfaced honestly (never
   * advertised as working). Defaults to false/absent.
   */
  oauthVerified?: boolean;
  /** Where the server comes from — shown so the user can vet it. */
  sourceUrl: string;
  /** Trust / footgun notes shown before the confirm gate. */
  securityNotes: string;
}

/**
 * The seed. Official servers only; uvx entries call out the `uv` (Python)
 * dependency so a missing toolchain fails legibly. Hosted URLs are pinned only
 * when verified (GitHub) — volatile ones are omitted rather than ship stale.
 */
export const MCP_CATALOG: readonly CatalogEntry[] = [
  {
    slug: 'filesystem',
    name: 'Filesystem',
    description: 'Read/write files under a directory you choose.',
    transport: 'stdio',
    auth: 'none',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem'],
    sourceUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem',
    securityNotes: 'Append a directory path: `/mcp catalog add filesystem <dir>`. Full read/write to that dir — scope it narrowly.',
  },
  {
    slug: 'memory',
    name: 'Memory',
    description: 'Knowledge-graph persistent memory.',
    transport: 'stdio',
    auth: 'none',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    sourceUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
    securityNotes: 'No arguments. Stores data locally.',
  },
  {
    slug: 'sequentialthinking',
    name: 'Sequential Thinking',
    description: 'Structured, reflective multi-step reasoning.',
    transport: 'stdio',
    auth: 'none',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    sourceUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking',
    securityNotes: 'No arguments. Pure reasoning tool, no I/O.',
  },
  {
    slug: 'everything',
    name: 'Everything (reference)',
    description: 'Reference/test server exercising all MCP features.',
    transport: 'stdio',
    auth: 'none',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-everything'],
    sourceUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/everything',
    securityNotes: 'No arguments. Demo server — for trying MCP, not production.',
  },
  {
    slug: 'git',
    name: 'Git',
    description: 'Read, search, and manipulate Git repositories.',
    transport: 'stdio',
    auth: 'none',
    command: 'uvx',
    args: ['mcp-server-git'],
    sourceUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/git',
    securityNotes: 'Requires `uv` (Python). Append `--repository <path>`; can modify the repo.',
  },
  {
    slug: 'time',
    name: 'Time',
    description: 'Current time and timezone conversion.',
    transport: 'stdio',
    auth: 'none',
    command: 'uvx',
    args: ['mcp-server-time'],
    sourceUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/time',
    securityNotes: 'Requires `uv` (Python). No arguments.',
  },
  {
    slug: 'fetch',
    name: 'Fetch',
    description: 'Fetch a URL and convert it to markdown.',
    transport: 'stdio',
    auth: 'none',
    command: 'uvx',
    args: ['mcp-server-fetch'],
    sourceUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/fetch',
    securityNotes: 'Requires `uv` (Python). Fetches arbitrary URLs the model picks — SSRF surface; avoid on hosts with sensitive internal endpoints.',
  },
  {
    slug: 'sqlite',
    name: 'SQLite',
    description: 'Query and inspect a SQLite database.',
    transport: 'stdio',
    auth: 'none',
    command: 'uvx',
    args: ['mcp-server-sqlite'],
    sourceUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/sqlite',
    securityNotes: 'Requires `uv` (Python). Append `--db-path <file>`; can read/modify that database.',
  },
  {
    slug: 'github',
    name: 'GitHub (remote)',
    description: 'GitHub repos, issues, PRs via the official remote server.',
    transport: 'streamable',
    auth: 'oauth',
    baseUrl: 'https://api.githubcopilot.com/mcp/',
    // GitHub's authorization server has NO Dynamic Client Registration, so we
    // use the RFC 8628 device flow with a pre-registered public client id. The
    // device endpoint isn't in GitHub's metadata, so it's carried here. The
    // client id ships empty until Aiden registers an official OAuth App; the
    // user supplies their own app's PUBLIC client id (device flow — no secret)
    // once via `/mcp connect github` (prompted, then persisted) or --client-id.
    oauth: {
      clientId: '',
      deviceAuthorizationEndpoint: 'https://github.com/login/device/code',
      scopes: ['repo', 'read:org', 'read:user'],
    },
    // Device flow proven end-to-end against real GitHub (live connect, tools
    // listed) — so one-tap `/mcp connect github` is offered. The user still
    // supplies their own public client id (no official Aiden OAuth app ships).
    oauthVerified: true,
    sourceUrl: 'https://github.com/github/github-mcp-server',
    securityNotes: 'Browser device-code OAuth (no PAT, no secret). Grants access to your GitHub per the scopes you approve. After adding, run `/mcp auth github`.',
  },
  {
    slug: 'floo',
    name: 'Floo (remote)',
    description: 'Build and run production web apps with your agent: hosting, Postgres, auth, scheduled jobs and storage, managed through MCP (40 tools).',
    transport: 'streamable',
    auth: 'oauth',
    baseUrl: 'https://api.getfloo.com/mcp',
    // No static OAuth client block: unlike GitHub, Floo carries no
    // pre-registered device-flow client here, so `/mcp auth floo` uses the
    // standard discovery flow. Floo also accepts a Floo API key as a Bearer
    // token (env var FLOO_KEY) for manual `/mcp add` setups.
    // Not yet proven end-to-end from Aiden, so this entry is honestly
    // unverified: it is never offered as one-tap `/mcp connect`; use the
    // manual catalog add + auth path.
    oauthVerified: false,
    sourceUrl: 'https://getfloo.com/docs/guides/mcp',
    securityNotes: 'Remote server. After adding, run `/mcp auth floo`, or use a Floo API key as a Bearer token (FLOO_KEY). Its tools can create, deploy and manage production apps and their data on your Floo account, so add it only if you want the agent to do that.',
  },
] as const;

/** Look up a catalog entry by slug (case-insensitive). */
export function findCatalogEntry(slug: string): CatalogEntry | undefined {
  const s = slug.toLowerCase();
  return MCP_CATALOG.find((e) => e.slug === s);
}

/**
 * Honest catalog — one-tap `/mcp connect` is offered ONLY for entries whose
 * connect path is PROVEN. Non-oauth entries connect directly; an oauth entry
 * must be `oauthVerified` (its device/loopback flow demonstrated end-to-end
 * against the real server). An unverified oauth entry is never advertised as
 * one-tap-connectable — the user is pointed at the manual add + auth path.
 */
export function isConnectable(entry: CatalogEntry): boolean {
  if (entry.auth !== 'oauth') return true;
  return entry.oauthVerified === true;
}

/** Static OAuth client config persisted under `mcp.servers.<name>.http.oauth`. */
export interface McpServerOAuth {
  clientId: string;
  deviceAuthorizationEndpoint: string;
  scopes?: string[];
}

/** Raw `mcp.servers.<name>` config from a catalog entry (+ user trailing args for stdio). */
export function catalogEntryToRawConfig(
  entry: CatalogEntry,
  extraArgs: string[] = [],
):
  | { type: 'stdio'; stdio: { command: string; args: string[] } }
  | { type: 'http'; http: { baseUrl: string; transport: 'streamable' | 'sse'; oauth?: McpServerOAuth } } {
  if (entry.transport === 'stdio') {
    if (!entry.command) throw new Error(`Catalog entry '${entry.slug}' is stdio but has no command`);
    return { type: 'stdio', stdio: { command: entry.command, args: [...(entry.args ?? []), ...extraArgs] } };
  }
  if (!entry.baseUrl) throw new Error(`Catalog entry '${entry.slug}' is ${entry.transport} but has no baseUrl`);
  return {
    type: 'http',
    http: {
      baseUrl: entry.baseUrl,
      transport: entry.transport === 'sse' ? 'sse' : 'streamable',
      // Carry the static OAuth client through to the server config so /mcp auth
      // can drive the device flow without re-reading the catalog.
      ...(entry.oauth ? { oauth: { ...entry.oauth } } : {}),
    },
  };
}
