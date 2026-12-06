/** Copyright (c) 2026 Shiva Deore (Taracod). Licensed under AGPL-3.0. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';

export interface DevelopmentPrerequisite {
  id: string; title: string; discovered: boolean; installed: boolean;
  configured: boolean | null; authenticated: null; compatible: boolean | null;
  ready: boolean; tested: boolean; detail: string; guidance: string | null;
}
export interface DevelopmentEnvironment {
  checkedAt: number; scope: 'PATH and registered build tools only';
  prerequisites: DevelopmentPrerequisite[];
}
type Runner = (file: string, args: string[]) => Promise<string>;
const run: Runner = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 5_000, maxBuffer: 64 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout));
});
/** No project evaluation, recursive scans, shell, credential reads, installations or model starts. */
export async function inspectDevelopmentEnvironment(options: {
  pathEnv?: string; platform?: string; runner?: Runner; exists?: (file: string) => Promise<boolean>;
  vswherePath?: string;
} = {}): Promise<DevelopmentEnvironment> {
  const platform = options.platform ?? process.platform;
  const pathForPlatform = platform === 'win32' ? path.win32 : path.posix;
  const runner = options.runner ?? run;
  const exists = options.exists ?? (async file => { try { return (await fs.stat(file)).isFile(); } catch { return false; } });
  const directories = (options.pathEnv ?? process.env.PATH ?? '').split(pathForPlatform.delimiter)
    .filter(dir => pathForPlatform.isAbsolute(dir));
  const find = async (name: string, extension = platform === 'win32' ? '.exe' : '') => {
    for (const directory of directories) {
      const file = pathForPlatform.join(directory, name + extension);
      if (await exists(file)) return file;
    }
    return null;
  };
  const [dotnet, git, ollama] = await Promise.all([find('dotnet'), find('git'), find('ollama')]);
  const [node, python3, python, npm, pnpm, yarn] = await Promise.all([
    find('node'), find('python3'), find('python'), find('npm', platform === 'win32' ? '.cmd' : ''),
    find('pnpm', platform === 'win32' ? '.cmd' : ''), find('yarn', platform === 'win32' ? '.cmd' : ''),
  ]);
  let msbuild = await find('MSBuild');
  if (!msbuild && platform === 'win32') {
    const vswhere = options.vswherePath ?? 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
    if (await exists(vswhere)) {
      try {
        const candidate = (await runner(vswhere, ['-latest', '-products', '*', '-find', 'MSBuild\\Current\\Bin\\MSBuild.exe'])).trim().split(/\r?\n/)[0];
        if (candidate && pathForPlatform.isAbsolute(candidate) && await exists(candidate)) msbuild = candidate;
      } catch { /* Installed does not imply a successful discovery probe. */ }
    }
  }
  let sdks: string[] = [], dotnetChecked = false;
  if (dotnet) try {
    sdks = (await runner(dotnet, ['--list-sdks'])).split(/\r?\n/).map(line => line.match(/^(\d+\.\d+\.\d+[^\s]*)\s+\[/)?.[1]).filter((v): v is string => Boolean(v));
    dotnetChecked = true;
  } catch { /* Timeout/failure remains unavailable. */ }
  const base = { configured: null, authenticated: null, compatible: null, ready: false, tested: false };
  const pythonPath = [python3, python].find(file => file && !/[\\/]WindowsApps[\\/]/i.test(file)) ?? null;
  const npmScript = platform === 'win32' && node ? pathForPlatform.join(pathForPlatform.dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js') : null;
  const probe = async (file: string | null, args: string[], pattern: RegExp) => {
    if (!file) return null;
    try { return (await runner(file, args)).trim().match(pattern)?.[1] ?? null; } catch { return null; }
  };
  const [nodeVersion, pythonVersion, npmVersion] = await Promise.all([
    probe(node, ['--version'], /^v(\d+\.\d+\.\d+)$/),
    probe(pythonPath, ['--version'], /^Python (\d+\.\d+\.\d+)$/i),
    platform === 'win32' ? (npm && node && pathForPlatform.dirname(npm) === pathForPlatform.dirname(node) && npmScript && await exists(npmScript)
      ? probe(node, [npmScript, '--version'], /^(\d+\.\d+\.\d+)$/) : null)
      : probe(npm, ['--version'], /^(\d+\.\d+\.\d+)$/),
  ]);
  const nodeCompatible = nodeVersion ? /^(20|22)\./.test(nodeVersion) : null;
  return { checkedAt: Date.now(), scope: 'PATH and registered build tools only', prerequisites: [
    { ...base, id: 'dotnet', title: '.NET SDK', discovered: Boolean(dotnet), installed: sdks.length > 0,
      detail: sdks.length ? `Installed SDKs: ${sdks.join(', ')}. Match the project's TargetFramework and global.json before building.`
        : dotnetChecked ? '.NET host/runtime found, but no SDK is installed. The runtime alone cannot build a project.'
          : dotnet ? '.NET host found, but the SDK check failed or timed out.' : '.NET SDK was not found on PATH.',
      guidance: 'Install the .NET SDK required by the project (not only the runtime). For Visual Studio projects, add the matching .NET workload and targeting pack in Visual Studio Installer. Then recheck. https://learn.microsoft.com/dotnet/core/install/windows' },
    { ...base, id: 'msbuild', title: 'Visual Studio / MSBuild', discovered: Boolean(msbuild), installed: Boolean(msbuild),
      detail: msbuild ? `Build tool found: ${msbuild}. The project workload and targeting packs still need verification; an MSBuild executable alone does not prove build compatibility.` : 'MSBuild was not found on PATH or in the registered Visual Studio Build Tools installation.',
      guidance: 'For a legacy .NET Framework project, use Visual Studio Installer to add the required workload and developer/targeting pack. For an SDK-style project, verify the required dotnet SDK first. https://learn.microsoft.com/visualstudio/install/modify-visual-studio' },
    { ...base, id: 'git', title: 'Git', discovered: Boolean(git), installed: Boolean(git),
      detail: git ? 'Git executable found. Repository access and credentials have not been checked.' : 'Git was not found on PATH.', guidance: git ? null : 'Install Git if your task needs repository operations, then reopen Aiden.' },
    { ...base, id: 'node', title: 'Node.js', discovered: Boolean(node), installed: Boolean(nodeVersion),
      compatible: nodeCompatible, tested: Boolean(nodeVersion), ready: nodeCompatible === true,
      detail: nodeVersion ? `Node.js ${nodeVersion} ran the version check. ${nodeCompatible ? 'This version can run Aiden.' : 'Aiden supports Node.js 20 and 22.'}`
        : node ? 'A Node.js executable was found, but its version could not be confirmed.' : 'Node.js was not found on PATH.',
      guidance: nodeCompatible === true ? null : 'Put a supported Node.js 20 or 22 executable on PATH, then recheck.' },
    { ...base, id: 'python', title: 'Python', discovered: Boolean(python3 || python), installed: Boolean(pythonVersion), tested: Boolean(pythonVersion),
      detail: pythonVersion ? `Python ${pythonVersion} ran the version check. Project dependencies and environments have not been tested.`
        : pythonPath ? 'A Python executable was found, but its version could not be confirmed.'
          : python3 || python ? 'Only a Windows app alias was found. No Python interpreter was run.' : 'Python was not found on PATH.',
      guidance: pythonVersion ? null : 'Use a toolchain with the Python version required by your project, then recheck.' },
    { ...base, id: 'npm', title: 'npm', discovered: Boolean(npm), installed: Boolean(npmVersion), tested: Boolean(npmVersion),
      detail: npmVersion ? `npm ${npmVersion} ran the version check. No packages were installed.`
        : npm ? 'An npm command was found, but it could not be verified without running a shell shim.' : 'npm was not found on PATH.',
      guidance: npmVersion ? null : 'Use the npm installation that belongs to the selected Node.js toolchain.' },
    ...([['pnpm', pnpm], ['Yarn', yarn]] as const).map(([title, file]) => ({ ...base, id: title.toLowerCase(), title,
      discovered: Boolean(file), installed: false,
      detail: file ? `${title} command found. Its tooling and project compatibility have not been verified.` : `${title} was not found on PATH.`,
      guidance: null })),
    { ...base, id: 'ollama', title: 'Local model runtime', discovered: Boolean(ollama), installed: Boolean(ollama),
      detail: ollama ? 'Ollama executable found. This check does not start it or infer model availability.' : 'Ollama was not found on PATH. A separately running local service may still be available.',
      guidance: 'In AI & Models, refresh local models and test the selected on-device model. No cloud fallback or model download is performed by this check.' },
  ] };
}
