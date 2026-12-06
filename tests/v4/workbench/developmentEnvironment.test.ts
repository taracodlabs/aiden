import { describe, it, expect, vi } from 'vitest';
import { inspectDevelopmentEnvironment } from '../../../core/v4/workbench/developmentEnvironment';
import path from 'node:path';

describe('bounded development prerequisite discovery', () => {
  it('reports a runtime-only Visual Studio/.NET computer without claiming it can build', async () => {
    const dotnet = path.win32.join('C:\\tools', 'dotnet.exe');
    const msbuild = 'D:\\VS\\MSBuild\\Current\\Bin\\MSBuild.exe';
    const vswhere = 'C:\\installer\\vswhere.exe';
    const seen: string[][] = [];
    const result = await inspectDevelopmentEnvironment({ pathEnv: 'C:\\tools', platform: 'win32', vswherePath: vswhere,
      exists: async file => [dotnet, msbuild, vswhere, path.win32.join('C:\\tools', 'ollama.exe')].includes(file),
      runner: async (file, args) => { seen.push([file, ...args]); return file === vswhere ? msbuild : ''; },
    });
    expect(result.prerequisites.find(p => p.id === 'dotnet')).toMatchObject({ discovered: true, installed: false, ready: false, tested: false });
    expect(result.prerequisites.find(p => p.id === 'dotnet')?.detail).toMatch(/runtime alone cannot build/);
    expect(result.prerequisites.find(p => p.id === 'msbuild')).toMatchObject({ installed: true, compatible: null, ready: false });
    expect(seen).toEqual([[vswhere, '-latest', '-products', '*', '-find', 'MSBuild\\Current\\Bin\\MSBuild.exe'], [dotnet, '--list-sdks']]);
    expect(seen.flat().join(' ')).not.toContain('ollama');
  });
  it('does not turn SDK discovery into tested project compatibility or scan any project', async () => {
    const runner = vi.fn(async () => '8.0.414 [C:\\dotnet\\sdk]\r\n');
    const result = await inspectDevelopmentEnvironment({ pathEnv: 'C:\\tools', platform: 'win32',
      exists: async file => file === path.win32.join('C:\\tools', 'dotnet.exe'), runner });
    expect(result.prerequisites[0]).toMatchObject({ installed: true, compatible: null, ready: false, tested: false });
    expect(result.prerequisites[0].detail).toContain('8.0.414');
    expect(runner).toHaveBeenCalledTimes(1);
  });
  it('keeps timeouts and missing tools unready without throwing or starting a runtime', async () => {
    const result = await inspectDevelopmentEnvironment({ pathEnv: 'C:\\tools', platform: 'win32',
      exists: async file => file === path.win32.join('C:\\tools', 'dotnet.exe'), runner: async () => { throw Error('timeout'); } });
    expect(result.prerequisites[0].detail).toContain('timed out');
    expect(result.prerequisites.every(item => !item.ready && !item.tested)).toBe(true);
  });
  it('distinguishes a usable version probe from detection and project support', async () => {
    const bin = 'C:\\fixture-bin';
    const names = ['node.exe', 'python3.exe', 'npm.cmd', 'pnpm.cmd'];
    const invoked: string[] = [];
    const result = await inspectDevelopmentEnvironment({ pathEnv: bin, platform: 'win32',
      exists: async file => names.some(name => path.win32.join(bin, name) === file),
      runner: async file => {
        const name = path.win32.basename(file, '.exe'); invoked.push(name);
        if (name === 'node') return 'v24.1.0';
        if (name === 'python3') return 'Python 3.11.6';
        throw Error('version check failed');
      },
    });
    const state = Object.fromEntries(result.prerequisites.map(item => [item.id, item]));
    expect(state.node).toMatchObject({ installed: true, compatible: false, ready: false, tested: true });
    expect(state.python).toMatchObject({ installed: true, compatible: null, ready: false, tested: true });
    expect(state.npm).toMatchObject({ discovered: true, installed: false, tested: false });
    expect(state.pnpm).toMatchObject({ discovered: true, installed: false, tested: false });
    expect(invoked.sort()).toEqual(['node', 'python3']);
  });
});
