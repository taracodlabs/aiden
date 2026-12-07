import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, cp, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const VERSION = '8.30.1';
const RELEASES = {
  'linux-x64': ['gitleaks_8.30.1_linux_x64.tar.gz', '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb'],
  'linux-arm64': ['gitleaks_8.30.1_linux_arm64.tar.gz', 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080'],
  'darwin-x64': ['gitleaks_8.30.1_darwin_x64.tar.gz', 'dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709'],
  'darwin-arm64': ['gitleaks_8.30.1_darwin_arm64.tar.gz', 'b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5'],
  'win32-x64': ['gitleaks_8.30.1_windows_x64.zip', 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e'],
};

function run(binary, args, options = {}) {
  const result = spawnSync(binary, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Scanner process exited with status ${result.status ?? 1}`);
}

function quotePowerShell(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

async function findAsarFiles(root) {
  const result = [];
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(fullPath);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.asar')) result.push(fullPath);
    }
  }
  await visit(root);
  return result;
}

async function findTgzFiles(root) {
  const result = [];
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(fullPath);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.tgz')) result.push(fullPath);
    }
  }
  await visit(root);
  return result;
}

async function installGitleaks(tempRoot) {
  const key = `${process.platform}-${process.arch}`;
  const release = RELEASES[key];
  if (!release) throw new Error(`Unsupported Gitleaks runner: ${key}`);
  const [archiveName, expectedSha256] = release;
  const archivePath = path.join(tempRoot, archiveName);
  const url = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/${archiveName}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Gitleaks download failed: HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  const actualSha256 = createHash('sha256').update(archive).digest('hex');
  if (actualSha256 !== expectedSha256) throw new Error('Gitleaks archive checksum mismatch');
  await writeFile(archivePath, archive);

  if (process.platform === 'win32') {
    const command = `Expand-Archive -LiteralPath ${quotePowerShell(archivePath)} -DestinationPath ${quotePowerShell(tempRoot)} -Force`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { stdio: 'inherit' });
    return path.join(tempRoot, 'gitleaks.exe');
  }
  execFileSync('tar', ['-xzf', archivePath, '-C', tempRoot], { stdio: 'inherit' });
  return path.join(tempRoot, 'gitleaks');
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode !== 'git' && mode !== 'dir') {
    throw new Error('Usage: node scripts/security/scan-secrets.mjs git <base..head> | dir <path> [path ...]');
  }
  if (mode === 'git' && (args.length !== 1 || !/^[a-f0-9]{40}\.\.[a-f0-9]{40}$/i.test(args[0]))) {
    throw new Error('Git scan requires one full commit range.');
  }
  if (mode === 'dir' && args.length === 0) throw new Error('Directory scan requires at least one path.');

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aiden-gitleaks-'));
  try {
    const binary = await installGitleaks(tempRoot);
    const versionOutput = execFileSync(binary, ['version'], { encoding: 'utf8' }).trim();
    if (!versionOutput.includes(VERSION)) throw new Error('Unexpected Gitleaks binary version.');
    console.log(`Using checksum-verified Gitleaks ${VERSION}`);

    if (mode === 'git') {
      run(binary, ['git', '--config', path.resolve('scripts/security/gitleaks.toml'), '--log-opts', args[0], '--redact', '--exit-code', '1', '.']);
      return;
    }

    const asarCli = path.resolve('node_modules/@electron/asar/bin/asar.js');
    for (const [index, target] of args.entries()) {
      const absolute = path.resolve(target);
      const stats = await stat(absolute);
      // npm emits .tgz files, while Gitleaks' archive reader recognizes the
      // equivalent .tar.gz suffix. Copying to a scanner-owned temp path avoids
      // platform-specific extraction commands and keeps the source path opaque.
      const scanTarget = stats.isFile() && path.extname(absolute).toLowerCase() === '.tgz'
        ? path.join(tempRoot, `input-${index}.tar.gz`)
        : absolute;
      if (scanTarget !== absolute) await copyFile(absolute, scanTarget);
      if (stats.isDirectory()) {
        for (const archive of await findAsarFiles(absolute)) {
          const extracted = `${archive}.scan-extracted`;
          run(process.execPath, [asarCli, 'extract', archive, extracted]);
        }
        // Scan an isolated copy so workspace ignore rules cannot hide generated
        // distribution paths such as node_modules or dist from Gitleaks.
        const stagedDirectory = path.join(tempRoot, `directory-${index}`);
        await cp(absolute, stagedDirectory, { recursive: true, force: false, errorOnExist: true });
        run(binary, ['dir', '--config', path.resolve('scripts/security/gitleaks.toml'), '--redact', '--exit-code', '1', '--max-archive-depth', '5', '--max-target-megabytes', '2048', stagedDirectory], { cwd: tempRoot });
        for (const [archiveIndex, archive] of (await findTgzFiles(stagedDirectory)).entries()) {
          const normalizedArchive = path.join(tempRoot, `nested-${index}-${archiveIndex}.tar.gz`);
          await copyFile(archive, normalizedArchive);
          run(binary, ['dir', '--config', path.resolve('scripts/security/gitleaks.toml'), '--redact', '--exit-code', '1', '--max-archive-depth', '5', '--max-target-megabytes', '2048', normalizedArchive], { cwd: tempRoot });
        }
        continue;
      }
      run(binary, ['dir', '--config', path.resolve('scripts/security/gitleaks.toml'), '--redact', '--exit-code', '1', '--max-archive-depth', '5', '--max-target-megabytes', '2048', scanTarget], { cwd: tempRoot });
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`Secret scan failed safely: ${error.message}`);
  process.exitCode = 1;
});
