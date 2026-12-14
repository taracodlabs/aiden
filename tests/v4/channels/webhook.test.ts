import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import { WebhookAdapter } from '../../../core/channels/webhook';

const ENV_KEY = ['WEBHOOK', 'SECRET'].join('_');

function makeMockApp() {
  const routes: Record<string, (req: any, res: any) => any> = {};
  const app = {
    post: (route: string, handler: (req: any, res: any) => any) => {
      routes[route] = handler;
    },
  };
  return { app: app as any, routes };
}

function makeMockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headersSent: false,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      this.headersSent = true;
      return this;
    },
  };
  return res;
}

describe('WebhookAdapter secret validation (#152)', () => {
  const original = process.env[ENV_KEY];

  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = original;
  });

  it('logs a startup warning and returns 503 when secret is unset or whitespace-only', async () => {
    for (const value of ['', '   \t  ']) {
      process.env[ENV_KEY] = value;
      const { app, routes } = makeMockApp();
      const warn = vi.fn();
      const adapter = new WebhookAdapter(app);
      adapter.attachLogger({
        debug: vi.fn(),
        info: vi.fn(),
        warn,
        error: vi.fn(),
      } as any);

      await adapter.start();

      expect(adapter.isHealthy()).toBe(false);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0][0]).toContain(ENV_KEY);

      const res = makeMockRes();
      routes['/api/webhook']({ headers: {}, body: { message: 'hello' } }, res);
      expect(res.statusCode).toBe(503);
    }
  });

  it('rejects unsigned requests with 401 when secret is configured', async () => {
    const signingValue = 'unit-test-hmac-value';
    process.env[ENV_KEY] = `  ${signingValue}  `;
    const { app, routes } = makeMockApp();
    const adapter = new WebhookAdapter(app);
    await adapter.start();

    expect(adapter.isHealthy()).toBe(true);

    const resMissing = makeMockRes();
    await routes['/api/webhook'](
      { headers: {}, body: { message: 'hello' }, socket: { remoteAddress: '127.0.0.1' } },
      resMissing,
    );
    expect(resMissing.statusCode).toBe(401);

    const payload = { message: 'hello' };
    const badSig = 'sha256=' + crypto.createHmac('sha256', 'wrong').update(JSON.stringify(payload)).digest('hex');
    const resBad = makeMockRes();
    await routes['/api/webhook'](
      {
        headers: { 'x-aiden-signature': badSig },
        body: payload,
        socket: { remoteAddress: '127.0.0.1' },
      },
      resBad,
    );
    expect(resBad.statusCode).toBe(401);
  });
});
