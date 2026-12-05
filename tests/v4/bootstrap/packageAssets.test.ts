import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { verifyPackageAssets } = require('../../../scripts/verify-package-assets.cjs');
let root: string;

function write(relativePath: string, value: string): void {
  const file = path.join(root, relativePath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, value);
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'aiden-package-assets-'));
  write('bin/aiden-bootstrap.cjs', 'bootstrap');
  write('dist/cli/v4/aidenCLI.js', 'runtime');
  const html = '<script src="/_next/static/chunk.js"></script>';
  write('dashboard-next/out/index.html', html);
  write('dashboard-next/out/onboarding.html', html);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('npm package assets', () => {
  it('accepts built Workbench pages with all referenced chunks', () => {
    write('dashboard-next/out/_next/static/chunk.js', 'chunk');
    expect(() => verifyPackageAssets(root)).not.toThrow();
  });

  it('rejects an incomplete export with a missing JavaScript chunk', () => {
    expect(() => verifyPackageAssets(root)).toThrow('dashboard-next/out/_next/static/chunk.js');
  });

  it('rejects a CLI-only package', () => {
    rmSync(path.join(root, 'dashboard-next/out/index.html'));
    expect(() => verifyPackageAssets(root)).toThrow('dashboard-next/out/index.html');
  });
});
