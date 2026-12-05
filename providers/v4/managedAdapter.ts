/**
 * Copyright (c) 2026 Shiva Deore (Taracod).
 * Licensed under AGPL-3.0. See LICENSE for details.
 */
import { randomUUID } from 'node:crypto';
import type { ProviderAdapter, ProviderCallInput, ProviderCallOutput, StreamEvent, ToolCallRequest } from './types';
import { beginPhysicalProviderAttempt, currentProviderUsageContext } from './providerAttemptAccounting';
import { safeAccountPortal } from '../../core/v4/product/accountPortal';

export interface ManagedRouteBinding {
  id: string; supplier: string; model: string; profile: string; effort: string | null; pricingVersion: string;
  maxOutputTokens: number;
  qualification: 'test_fixture' | 'approved';
}
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

/** Native transport only. The server owns entitlement, spend admission and settlement.
 * No supplier key, alternate provider, retry or local balance authorizes a request. */
export class ManagedProviderAdapter implements ProviderAdapter {
  readonly apiMode = 'chat_completions' as const;
  private readonly origin: string;
  private readonly route: Readonly<ManagedRouteBinding>;
  constructor(private readonly options: { origin: string; route: ManagedRouteBinding;
    prepaidPaymentId?: string; credential(): Promise<string>; taskId?(): string; fetch?: typeof fetch }) {
    const origin = safeAccountPortal(options.origin);
    if (!origin || options.prepaidPaymentId !== undefined && !identifier(options.prepaidPaymentId) || ![options.route.id, options.route.supplier, options.route.model, options.route.profile, options.route.pricingVersion].every(identifier)
      || options.route.effort !== null && !identifier(options.route.effort)
      || !integer(options.route.maxOutputTokens) || options.route.maxOutputTokens < 1 || options.route.maxOutputTokens > 65536
      || !['test_fixture','approved'].includes(options.route.qualification)) throw new Error('Managed route configuration unavailable');
    this.origin = origin; this.route = Object.freeze({ ...options.route });
  }
  async call(input: ProviderCallInput): Promise<ProviderCallOutput> {
    for await (const event of this.callStream(input)) if (event.type === 'done') return event.output;
    throw new Error('Managed response incomplete; inspect usage before retrying');
  }
  async *callStream(input: ProviderCallInput): AsyncGenerator<StreamEvent, void, void> {
    if (input.signal?.aborted) throw new Error('Managed request cancelled before dispatch');
    const maxOutputTokens = Math.min(input.maxTokens ?? this.route.maxOutputTokens, this.route.maxOutputTokens);
    if (!integer(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > this.route.maxOutputTokens) throw new Error('Managed output budget exceeds the selected route');
    if (input.temperature !== undefined || input.messages.some(m => m.role === 'user' && m.images?.length)) throw new Error('Selected managed route does not support these input options');
    const extra = input.extraBody ?? {};
    if (Object.keys(extra).some(key => key !== 'response_format') || extra.response_format !== undefined &&
      JSON.stringify(extra.response_format) !== '{"type":"json_object"}') throw new Error('Unsupported managed response format');
    const context = { ...currentProviderUsageContext(), ...input.usageContext };
    const taskId = context.jobId ?? context.taskId ?? context.sessionId ?? this.options.taskId?.();
    if (!identifier(taskId)) throw new Error('Managed task identity required');
    const credential = await this.options.credential();
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) throw new Error('Managed spending sign-in required');
    const callId = randomUUID(), route = this.route;
    const body = JSON.stringify({ callId, taskId, route: route.id, mode: 'managed', model: route.model,
      profile: route.profile, effort: route.effort, messages: input.messages, tools: input.tools,
      maxOutputTokens, ...(this.options.prepaidPaymentId ? { prepaidPaymentId: this.options.prepaidPaymentId } : {}), ...(extra.response_format ? { responseFormat: extra.response_format } : {}) });
    if (Buffer.byteLength(body) > 262144) throw new Error('Managed request too large');
    const attempt = beginPhysicalProviderAttempt({ ...input, maxTokens: maxOutputTokens }, { providerActual: 'aiden-managed', modelActual: route.model,
      apiMode: this.apiMode, transport: 'managed_ndjson_test', attemptIndex: 0, fallbackIndex: 0,
      logicalCallId: callId, requestBytes: Buffer.byteLength(body) });
    const controller = new AbortController();
    const abort = () => controller.abort();
    input.signal?.addEventListener('abort', abort, { once: true });
    if (input.signal?.aborted) controller.abort();
    const timer = setTimeout(abort, 125000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined, sent = false, completed = false;
    let responseBytes = 0, content = '', identity = false, terminal = false;
    const calls: ToolCallRequest[] = [];
    try {
      if (controller.signal.aborted) throw new Error('Managed request cancelled before dispatch');
      sent = true;
      const response = await (this.options.fetch ?? fetch)(`${this.origin}/api/v1/native-managed/chat`, {
        method: 'POST', redirect: 'error', credentials: 'omit', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Managed ${credential}` }, body,
      });
      if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('application/x-ndjson')) throw new Error('Managed admission denied or unavailable');
      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true }); let pending = '';
      let output: ProviderCallOutput | undefined;
      for (;;) {
        const next = await reader.read();
        if (next.done) { pending += decoder.decode(); break; }
        responseBytes += next.value.byteLength;
        if (responseBytes > maxOutputTokens * 256 + 262144) throw new Error('Managed response bound exceeded');
        pending += decoder.decode(next.value, { stream: true });
        if (pending.length > 262144 && !pending.includes('\n')) throw new Error('Managed event too large');
        let newline: number;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0,newline); pending = pending.slice(newline + 1);
          if (!line || Buffer.byteLength(line) > 262144 || terminal) throw new Error('Invalid managed stream framing');
          const event = JSON.parse(line);
          if (!identity) {
            if (event.type !== 'identity' || event.mode !== 'test' || event.callId !== callId || event.supplier !== route.supplier || event.model !== route.model
              || event.profile !== route.profile || event.effort !== route.effort || event.pricingVersion !== route.pricingVersion) throw new Error('Managed identity mismatch');
            identity = true; continue;
          }
          if (event.type === 'text' && typeof event.text === 'string' && !calls.length) {
            content += event.text; yield { type: 'delta', content: event.text }; continue;
          }
          if (event.type === 'tool_call') {
            const call = event.toolCall;
            if (!call || !identifier(call.id) || !identifier(call.name) || !input.tools.some(tool => tool.name === call.name)
              || !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)
              || calls.some(old => old.id === call.id) || calls.length >= 64) throw new Error('Invalid managed tool response');
            calls.push({ id: call.id, name: call.name, arguments: call.arguments }); continue;
          }
          if (event.type !== 'usage' || event.state !== 'settled') throw new Error('Managed usage unresolved; inspect history before retrying');
          const usage = event.usage;
          if (!usage || !integer(usage.units) || !integer(usage.inputTokens) || !integer(usage.outputTokens)
            || usage.cachedTokens !== undefined && (!integer(usage.cachedTokens) || usage.cachedTokens > usage.inputTokens)
            || usage.reasoningTokens !== undefined && (!integer(usage.reasoningTokens) || usage.reasoningTokens > usage.outputTokens)) throw new Error('Invalid managed usage receipt');
          if (extra.response_format) { const value = JSON.parse(content); if (!value || typeof value !== 'object' || Array.isArray(value) || calls.length) throw new Error('Invalid managed structured response'); }
          terminal = true;
          output = { content: content || null, toolCalls: calls, finishReason: calls.length ? 'tool_use' : 'stop',
            usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
              ...(usage.cachedTokens !== undefined ? { cacheReadTokens: usage.cachedTokens } : {}),
              ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}) } };
        }
      }
      if (pending || !terminal || !output || controller.signal.aborted) throw new Error('Managed response incomplete; inspect usage before retrying');
      completed = true; attempt.success(output,responseBytes);
      // Tools are executable only after the authenticated stream finishes with settled usage.
      for (const toolCall of calls) yield { type: 'tool_call', toolCall };
      yield { type: 'done', output };
    } catch {
      const error = new Error('Managed request did not complete. Partial text may remain; check Managed usage before retrying.');
      attempt.failure(error,{ sent,responseBytes }); throw error;
    } finally {
      clearTimeout(timer); input.signal?.removeEventListener('abort',abort); controller.abort();
      if (!completed) attempt.failure(new Error('Managed stream cancelled'),{ sent,responseBytes });
      if (reader) { try { await reader.cancel(); } catch { /* Accounting remains server-owned. */ } reader.releaseLock(); }
    }
  }
}
