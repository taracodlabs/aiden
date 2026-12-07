/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../../..');

describe('stable release identity', () => {
  it('aligns stable release metadata across the manifest, lockfile and docs', () => {
    const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
    };
    const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as {
      version: string;
      packages: Record<string, { version?: string }>;
    };
    const readme = readFileSync(path.join(root, 'README.md'), 'utf8');
    const changelog = readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
    const { version } = manifest;

    expect(manifest.name).toBe('aiden-runtime');
    expect(version).toMatch(/^4\.\d+\.\d+$/);
    expect(lock.version).toBe(version);
    expect(lock.packages['']?.version).toBe(version);
    expect(lock.packages['packages/aiden-os']?.version).toBe('4.18.0');
    expect(readme).toContain(`**Stable:** \`v${version}\` through npm \`latest\``);
    expect(readme).toContain(`npm latest → ${version}`);
    expect(readme).not.toContain(`**Local release candidate:** \`v${version}\``);
    expect(changelog.match(/^## v[^\r\n ]+/m)?.[0]).toBe(`## v${version}`);
  });
});
