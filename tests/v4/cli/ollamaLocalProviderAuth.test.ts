import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveAidenPaths } from '../../../core/v4/paths';
import {
  detectAvailableProviders,
  shouldRunWizard,
} from '../../../core/v4/firstRun/providerDetection';
import { checkOllamaReachable, runDoctor } from '../../../cli/v4/doctor';

describe('Ollama local provider auth detection', () => {
  it('recognizes explicitly configured Ollama in config.yaml without cloud credentials', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aiden-ollama-local-'));
    const paths = resolveAidenPaths(tmp);
    await fs.mkdir(paths.root, { recursive: true });
    await fs.writeFile(
      paths.configYaml,
      'model:\n  provider: ollama\n  modelId: qwen3.5:latest\n',
      'utf8',
    );

    const fetchStub = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;

    const detection = await detectAvailableProviders({
      paths,
      env: {},
      fetchImpl: fetchStub,
    });

    expect(detection.configProvider).toBe('ollama');
    expect(detection.configModel).toBe('qwen3.5:latest');
    expect(detection.hasAnyProvider).toBe(true);
    expect(detection.configuredProviderHasCredentials).toBe(true);
    expect(shouldRunWizard(detection, { forceSetup: false, configEmpty: true })).toBe(false);
  });

  it('honors OLLAMA_HOST in detectAvailableProviders and checkOllamaReachable', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aiden-ollama-host-'));
    const paths = resolveAidenPaths(tmp);
    await fs.mkdir(paths.root, { recursive: true });
    const requested: string[] = [];
    const fetchStub = (async (url: string | URL) => {
      requested.push(String(url));
      return { ok: true, status: 200 } as Response;
    }) as unknown as typeof fetch;

    const customHost = ['http:', '', 'localhost:11435'].join('/');
    const env = { OLLAMA_HOST: `${customHost}/` };
    const detection = await detectAvailableProviders({
      paths,
      env,
      fetchImpl: fetchStub,
    });
    expect(detection.ollamaReachable).toBe(true);
    expect(requested).toContain(`${customHost}/api/tags`);

    const doctorCheck = await checkOllamaReachable({
      fetchImpl: fetchStub,
      timeoutMs: 1000,
      env,
    });
    expect(doctorCheck.passed).toBe(true);
    expect(doctorCheck.message).toContain(customHost);
  });

  it('passes provider auth in runDoctor when Ollama is configured locally', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aiden-ollama-doc-'));
    const paths = resolveAidenPaths(tmp);
    await fs.mkdir(paths.root, { recursive: true });
    await fs.writeFile(
      paths.configYaml,
      'model:\n  provider: ollama\n  modelId: qwen3.5:latest\n',
      'utf8',
    );
    const fetchStub = (async () => ({ ok: true, status: 200 }) as Response) as unknown as typeof fetch;
    const report = await runDoctor({
      paths,
      env: {},
      fetchImpl: fetchStub,
      timeoutMs: 1000,
    });
    const auth = report.results.find((r) => r.name === 'provider auth');
    expect(auth?.passed).toBe(true);
  });
});
