/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 *
 * Aiden — local-first agent.
 */
/**
 * cli/v4/commands/skills.ts — Phase 14b
 *
 * `/skills [list|view <name>|install <id>]` — minimal CLI surface to
 * Phase 10's SkillLoader + Phase 14a's SkillsHub. Default subcommand: list.
 */
import { promises as fsp, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import type { SlashCommand } from '../commandRegistry';
import { truncateVisibleAtWord } from '../box';
import { renderTable } from '../table';
import { isQuarantineCandidate } from '../../../core/v4/reliability';
import { computeSkillFreshness, freshnessCell, loadManifestForFreshness } from '../../../core/v4/skillFreshness';
import { CandidateStore } from '../../../core/v4/skillMining/candidateStore';
import { resolveAidenPaths } from '../../../core/v4/paths';
import { parseSkillContent } from '../../../core/v4/skillSpec';
// v4.9.5 Slice 1 — static import (vitest CJS resolver doesn't auto-
// resolve `.ts` files via lazy require — same v4.9.3 Slice 1b lesson).
import { runCuratedSetupFlow } from '../skills/curatedSetupFlow';

const SKILL_LIST_PAGE_SIZE = 12;

interface SkillListItem {
  name: string;
  description?: string;
  author?: string;
  trustLevel?: string;
}

function skillSourceLabel(skill: SkillListItem): string {
  if (skill.trustLevel === 'builtin') return 'Bundled';
  if (skill.author?.trim()) return `By ${skill.author.trim()}`;
  if (skill.trustLevel === 'community') return 'Community';
  return 'Installed';
}

function parseSkillListRequest(args: readonly string[]): { query: string; page: number } {
  const sub = (args[0] ?? 'list').toLowerCase();
  const tail = sub === 'list' || sub === 'search' ? args.slice(1) : args;
  const queryParts: string[] = [];
  let page = 1;
  for (let index = 0; index < tail.length; index += 1) {
    const token = tail[index];
    if ((token === '--page' || token === 'page') && /^\d+$/u.test(tail[index + 1] ?? '')) {
      page = Math.max(1, Number(tail[index + 1]));
      index += 1;
      continue;
    }
    if (sub === 'list' && tail.length === 1 && /^\d+$/u.test(token)) {
      page = Math.max(1, Number(token));
      continue;
    }
    queryParts.push(token);
  }
  return { query: queryParts.join(' ').trim(), page };
}

export function renderCompactSkillList(
  installed: readonly SkillListItem[],
  columns: number,
  request: { query: string; page: number },
): string {
  const query = request.query.toLocaleLowerCase();
  const filtered = query
    ? installed.filter((skill) => [skill.name, skill.description ?? '', skill.author ?? '', skillSourceLabel(skill)]
      .some((value) => value.toLocaleLowerCase().includes(query)))
    : [...installed];
  const totalPages = Math.max(1, Math.ceil(filtered.length / SKILL_LIST_PAGE_SIZE));
  const page = Math.min(Math.max(1, request.page), totalPages);
  const pageItems = filtered.slice((page - 1) * SKILL_LIST_PAGE_SIZE, page * SKILL_LIST_PAGE_SIZE);
  const width = Math.max(24, columns - 2);
  const matchLabel = query
    ? `${filtered.length} ${filtered.length === 1 ? 'match' : 'matches'}`
    : `${filtered.length} installed`;
  const lines = [`Skills · ${matchLabel} · page ${page}/${totalPages}`];
  if (pageItems.length === 0) {
    lines.push(query ? `  No skills match “${request.query}”.` : '  No skills installed.');
  } else {
    for (const skill of pageItems) {
      const source = skillSourceLabel(skill);
      const description = (skill.description ?? '').replace(/\s+/gu, ' ').trim();
      if (columns < 60) {
        lines.push(truncateVisibleAtWord(`  ${skill.name} · ${source}`, width));
        if (description) lines.push(truncateVisibleAtWord(`    ${description}`, width));
      } else {
        const suffix = description ? ` · ${description}` : '';
        lines.push(truncateVisibleAtWord(`  ${skill.name} · ${source}${suffix}`, width));
      }
    }
  }
  lines.push('Use /skills search <text> · /skills list [query] page N · /skills view <name>.');
  return lines.map((line) => truncateVisibleAtWord(line, width)).join('\n') + '\n';
}

export const skills: SlashCommand = {
  name: 'skills',
  description: 'List, view, or install skills.',
  category: 'system',
  icon: '⚡',
  handler: async (ctx) => {
    const sub = (ctx.args[0] ?? 'list').toLowerCase();
    if (sub === 'list' || sub === 'search') {
      if (!ctx.skillLoader) {
        ctx.display.warn('Skill loader not wired.');
        return {};
      }
      const installed = await ctx.skillLoader.list();
      const columns = (ctx.display as typeof ctx.display & { terminalColumns?: () => number })
        .terminalColumns?.() ?? process.stdout.columns ?? 80;
      ctx.display.write(renderCompactSkillList(installed, columns, parseSkillListRequest(ctx.args)));
      return {};
    }

    // v4.14 Pillar 6 Slice A — /skills health. The precondition gate: which
    // skills can actually run HERE (env vars present, binaries on PATH, OS
    // matches) vs. which need setup or aren't available. No execution — pure
    // declared-precondition check. A "needs setup" skill still LOADS; it's just
    // honestly flagged so it's not silently advertised as ready.
    if (sub === 'health') {
      if (!ctx.skillLoader) {
        ctx.display.warn('Skill loader not wired.');
        return {};
      }
      const skills = await ctx.skillLoader.list();
      const label: Record<string, string> = {
        ready: 'ready', needs_setup: 'needs setup', unavailable: 'unavailable',
      };
      // v4.14 Pillar 6 Slice B — trust from the reliability record (advisory).
      const trust = new Map(
        (ctx.agent?.skillOutcomeTracker?.snapshot() ?? []).map((o) => [o.skillName, o]),
      );
      // v4.14 Pillar 6 Slice C — freshness vs the upstream manifest (advisory,
      // cached + resilient; offline just reads "? offline", never an error).
      const manifest = await loadManifestForFreshness().catch(
        () => ({ available: false, entries: new Map() } as Awaited<ReturnType<typeof loadManifestForFreshness>>),
      );
      let flaky = 0;
      let updates = 0;
      const rows = skills.map((s) => {
        const r = s.readiness ?? { status: 'ready' as const, missing: [] };
        const needs = r.status === 'ready'
          ? '—'
          : r.missing.map((m) => (m.kind === 'env' ? m.name : `${m.kind}:${m.name}`)).join(', ');
        const rec = trust.get(s.name);
        const rel = rec?.reliability;
        const quarantine = rel ? isQuarantineCandidate(rel) : false;
        if (quarantine) flaky += 1;
        const trustCell = !rel || rel.rollingPassRate === null
          ? '—'
          : `${Math.round(rel.rollingPassRate * 100)}%${quarantine ? ' ⚠ flaky' : ''}`;
        const fresh = computeSkillFreshness(
          { version: s.version },
          manifest.entries.get(s.name) ?? null,
          { manifestUnavailable: !manifest.available },
        );
        if (fresh.status === 'update_available') updates += 1;
        return {
          name: s.name, status: label[r.status] ?? r.status, needs, trust: trustCell,
          freshness: freshnessCell(fresh),
          _status: r.status, _flaky: quarantine, _fresh: fresh.status,
        };
      });
      const counts = rows.reduce(
        (a, r) => { a[r._status] = (a[r._status] ?? 0) + 1; return a; },
        {} as Record<string, number>,
      );
      ctx.display.write(
        renderTable(
          rows.map(({ name, status, needs, trust: t, freshness }) => ({ name, status, trust: t, freshness, needs })),
          [
            { key: 'name',   header: 'Name',   align: 'left', minWidth: 16 },
            { key: 'status', header: 'Status', align: 'left', minWidth: 12,
              color: (_v, row) => {
                const st = (row as { status: string }).status;
                if (st === 'ready')       return 'success';
                if (st === 'unavailable') return 'muted';
                return 'warn';   // needs setup
              } },
            { key: 'trust',  header: 'Trust',  align: 'left', minWidth: 10,
              color: (v) => (typeof v === 'string' && v.includes('flaky') ? 'warn' : undefined) },
            { key: 'freshness', header: 'Freshness', align: 'left', minWidth: 12,
              color: (v) => {
                const f = typeof v === 'string' ? v : '';
                if (f.startsWith('⬆')) return 'warn';
                if (f === 'current')   return 'success';
                return 'muted';   // local / ? offline
              } },
            { key: 'needs',  header: 'Needs',  align: 'left', flex: true },
          ],
          {
            title:        'Skill health',
            totalCount:   `${counts.ready ?? 0} ready · ${counts.needs_setup ?? 0} need setup · ${counts.unavailable ?? 0} unavailable` +
              (flaky > 0 ? ` · ${flaky} flaky` : '') + (updates > 0 ? ` · ${updates} updatable` : ''),
            emptyMessage: 'no skills installed',
          },
        ),
      );
      if (updates > 0) {
        ctx.display.dim(`  ${updates} skill${updates === 1 ? '' : 's'} ${updates === 1 ? 'has' : 'have'} an update available — run \`aiden skills update <name>\`.`);
      }
      return {};
    }

    // v4.9.5 Slice 1 — /skills setup. Re-invokes the curated install
    // flow used by the onboarding wizard. Per Phase B Q3 (cut #2):
    // ships additive — installs missing skills, no reconciliation /
    // update semantics (those land in v4.10's /skills update).
    if (sub === 'setup') {
      if (!ctx.skillsHub) {
        ctx.display.warn('SkillsHub not wired.');
        return {};
      }
      // v4.9.5 Slice 1.5 — the flow now drives its own three-tier
      // prompt + checkbox picker via ctx.prompt (raw text input),
      // not ctx.confirm. The chat-session promptApi exposes
      // readLine via ctx.prompt; we adapt it to the input(msg)
      // shape CuratedSetupPrompts expects.
      if (!ctx.prompt) {
        ctx.display.printError('Cannot prompt in this context.');
        return {};
      }
      await runCuratedSetupFlow({
        hub:     ctx.skillsHub,
        display: {
          write:      (s) => ctx.display.write(s),
          dim:        (s) => ctx.display.dim(s),
          warn:       (s) => ctx.display.warn(s),
          success:    (s) => ctx.display.success(s),
          printError: (s, hint) => ctx.display.printError(s, hint),
          paint:      (s, kind) => ctx.display.paint(s, kind),
        },
        prompts: {
          input: (msg) => ctx.prompt!(msg),
        },
      });
      return {};
    }
    if (sub === 'view') {
      const name = ctx.args[1];
      if (!name) {
        ctx.display.printError('Usage: /skills view <name>');
        return {};
      }
      if (!ctx.skillLoader) {
        ctx.display.warn('Skill loader not wired.');
        return {};
      }
      const parsed = await ctx.skillLoader.load(name);
      if (!parsed) {
        ctx.display.printError(`Skill '${name}' not found.`);
        return {};
      }
      ctx.display.info(`${parsed.frontmatter.name} v${parsed.frontmatter.version}`);
      ctx.display.dim(parsed.frontmatter.description ?? '(no description)');
      ctx.display.write('\n');
      ctx.display.write(parsed.body.slice(0, 1200));
      if (parsed.body.length > 1200) ctx.display.dim('… (truncated)');
      ctx.display.write('\n');
      return {};
    }
    if (sub === 'install') {
      const id = ctx.args.slice(1).join(' ').trim();
      if (!id) {
        ctx.display.printError('Usage: /skills install <identifier>');
        return {};
      }
      if (!ctx.skillsHub) {
        ctx.display.warn('SkillsHub not wired.');
        return {};
      }
      const spinner = ctx.display.startSpinner(`Installing ${id}…`);
      const res = await ctx.skillsHub.install(id);
      spinner.stop();
      if (res.ok) {
        ctx.display.success(`Installed at ${res.installPath ?? '(?)'}`);
      } else {
        ctx.display.printError(`Install failed: ${res.reason ?? 'unknown'}`);
      }
      return {};
    }

    // ── Phase v4.1-skill-mining ──────────────────────────────────
    // /skills review              — list pending mined candidates
    // /skills view-candidate <id> — preview a candidate's SKILL.md
    // /skills accept <id>         — promote candidate to live skill
    // /skills reject <id> [reason]— record rejection (dedup-aware)
    // /skills propose             — explanation of the mining hook
    const store = new CandidateStore();

    if (sub === 'review') {
      const candidates = await store.list();
      ctx.display.write(
        renderTable(
          candidates.map((c) => {
            let name = '(unparsed)';
            let description = '';
            try {
              const parsed = parseSkillContent(c.skillContent);
              name = parsed.frontmatter.name ?? name;
              description = parsed.frontmatter.description ?? '';
            } catch { /* fall through to defaults */ }
            return {
              id:         c.id.slice(0, 8),
              name,
              confidence: c.candidateConfidence.toFixed(2),
              session:    c.sourceSessionId.slice(0, 8),
              created:    c.createdAt.slice(0, 19).replace('T', ' '),
              description,
            };
          }),
          [
            { key: 'id',          header: 'ID',          align: 'left'  },
            { key: 'name',        header: 'Name',        align: 'left'  },
            { key: 'confidence',  header: 'Conf',        align: 'right' },
            { key: 'session',     header: 'Session',     align: 'left'  },
            { key: 'created',     header: 'Created',     align: 'left'  },
            { key: 'description', header: 'Description', align: 'left', flex: true },
          ],
          {
            title:        'Pending skill candidates',
            totalCount:   `${candidates.length} pending`,
            emptyMessage: 'no pending candidates — mined skills appear here after a successful 3+ tool turn',
          },
        ),
      );
      if (candidates.length === 0) return {};
      ctx.display.dim('Use `/skills view-candidate <id-prefix>` to preview, `/skills accept <id>` to promote, `/skills reject <id> [reason]` to dismiss.');
      return {};
    }

    if (sub === 'view-candidate') {
      const idPrefix = ctx.args[1];
      if (!idPrefix) {
        ctx.display.printError('Usage: /skills view-candidate <id>');
        return {};
      }
      const all = await store.list();
      const match = all.find((c) => c.id.startsWith(idPrefix));
      if (!match) {
        ctx.display.printError(`No candidate matches id prefix '${idPrefix}'.`);
        return {};
      }
      ctx.display.info(`Candidate ${match.id} (confidence ${match.candidateConfidence.toFixed(2)}):`);
      ctx.display.write('\n');
      ctx.display.write(match.skillContent);
      ctx.display.write('\n');
      return {};
    }

    if (sub === 'accept') {
      const idPrefix = ctx.args[1];
      if (!idPrefix) {
        ctx.display.printError('Usage: /skills accept <id>');
        return {};
      }
      const all = await store.list();
      const match = all.find((c) => c.id.startsWith(idPrefix));
      if (!match) {
        ctx.display.printError(`No candidate matches id prefix '${idPrefix}'.`);
        return {};
      }
      let parsed;
      try {
        parsed = parseSkillContent(match.skillContent);
      } catch (err) {
        ctx.display.printError(`Candidate did not round-trip through the parser: ${(err as Error).message}`);
        return {};
      }
      const skillName = parsed.frontmatter.name;
      if (!skillName) {
        ctx.display.printError('Candidate missing required `name` frontmatter field.');
        return {};
      }
      const paths = resolveAidenPaths();
      const targetDir = path.join(paths.skillsDir, skillName);
      if (!existsSync(paths.skillsDir)) mkdirSync(paths.skillsDir, { recursive: true });
      if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });
      const targetFile = path.join(targetDir, 'SKILL.md');
      try {
        await fsp.writeFile(targetFile, match.skillContent, 'utf8');
      } catch (err) {
        ctx.display.printError(`Failed to write skill: ${(err as Error).message}`);
        return {};
      }
      await store.remove(match.id);
      // Invalidate the loader cache so the new skill is visible
      // on the next /skills list call without a session restart.
      try {
        ctx.skillLoader?.invalidate?.();
      } catch { /* best-effort */ }
      ctx.display.success(`Promoted '${skillName}' to ${targetFile}.`);
      return {};
    }

    if (sub === 'reject') {
      const idPrefix = ctx.args[1];
      if (!idPrefix) {
        ctx.display.printError('Usage: /skills reject <id> [reason]');
        return {};
      }
      const reason = ctx.args.slice(2).join(' ').trim() || undefined;
      const all = await store.list();
      const match = all.find((c) => c.id.startsWith(idPrefix));
      if (!match) {
        ctx.display.printError(`No candidate matches id prefix '${idPrefix}'.`);
        return {};
      }
      await store.recordRejection(match.fingerprint, reason);
      await store.remove(match.id);
      ctx.display.success(
        `Rejected candidate '${match.id.slice(0, 8)}'.` +
        (reason ? ` Reason recorded: "${reason}"` : ''),
      );
      return {};
    }

    if (sub === 'propose') {
      // Manual mining fires automatically post-turn via aidenAgent;
      // this subcommand surfaces what's currently pending so the
      // user understands the hook without needing to remember
      // /skills review.
      const candidates = await store.list();
      ctx.display.info(`Skill mining is active — successful 3+ tool turns auto-stage candidates.`);
      ctx.display.dim(`Pending: ${candidates.length}. Run /skills review to inspect.`);
      return {};
    }

    ctx.display.printError(
      `Unknown subcommand: ${sub}`,
      'Try: /skills list | view <name> | install <id> | review | view-candidate <id> | accept <id> | reject <id> [reason] | propose',
    );
    return {};
  },
};
