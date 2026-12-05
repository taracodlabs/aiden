import { AccountClient } from './accountClient';
import { ManagedProviderAdapter, type ManagedRouteBinding } from '../../../providers/v4/managedAdapter';
import type { ConfigProvider, ResolveOptions } from '../../../providers/v4/runtimeResolver';
import { safeAccountPortal } from './accountPortal';

/** Separate spending consent over the same protected local credential authority. */
export class ManagedClient extends AccountClient {
  constructor(private readonly managedOptions: ConstructorParameters<typeof AccountClient>[0] & { config?: ConfigProvider }) {
    super({ ...managedOptions, purpose: 'managed' });
  }
  async routes(accountId?: string): Promise<ManagedRouteBinding[]> {
    const account = await this.managedAccount(accountId);
    if (account.mode !== 'test' || account.productionAvailable !== false || !Array.isArray(account.routes) || account.routes.length > 128) throw new Error('Managed catalogue unavailable');
    return account.routes.map(value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid managed route');
      const route = value as ManagedRouteBinding;
      if (![route.id,route.supplier,route.model,route.profile,route.pricingVersion].every(v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(v))
        || route.effort !== null && (typeof route.effort !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(route.effort))
        || !Number.isSafeInteger(route.maxOutputTokens) || route.maxOutputTokens < 1 || route.maxOutputTokens > 65536
        || !['test_fixture','approved'].includes(route.qualification)) throw new Error('Invalid managed route');
      return { id:route.id,supplier:route.supplier,model:route.model,profile:route.profile,effort:route.effort,pricingVersion:route.pricingVersion,qualification:route.qualification,maxOutputTokens:route.maxOutputTokens };
    });
  }
  async authorizeSchedule(routeId: string): Promise<{ routeId: string; accountId: string }> {
    const overview = await this.managedAccount();
    const accountId = String(overview.accountId);
    const at = Date.now();
    if (overview.mode !== 'test' || overview.productionAvailable !== false || !Array.isArray(overview.access) ||
      !overview.access.some(item => item?.product === 'aiden-pro' && item.source === 'paid_test' && item.revoked === 0 &&
        item.periodStart <= at && item.accessExpiresAt > at)) throw new Error('Active paid TEST access is required.');
    await this.selected({ providerId: 'aiden-managed', modelId: routeId, managedAccountId: accountId });
    return { routeId, accountId };
  }
  async selected(options: ResolveOptions) {
    if (options.providerId !== 'aiden-managed' || !options.managedAccountId || options.apiKeyOverride || options.baseUrlOverride) throw new Error('Explicit managed selection required');
    const routes = await this.routes(options.managedAccountId);
    const route = routes.find(candidate => candidate.id === options.modelId && candidate.qualification === 'test_fixture');
    if (!route) throw new Error('The selected Managed TEST route is unavailable.');
    return route;
  }
  async resolve(options: ResolveOptions) {
    const route = await this.selected(options), origin = safeAccountPortal(this.managedOptions.origin());
    if (!origin) throw new Error('Managed account service unavailable');
    return new ManagedProviderAdapter({ origin, route, prepaidPaymentId: options.managedPaymentId, credential: () => this.managedCredential(options.managedAccountId), fetch: this.managedOptions.fetch });
  }
  async describe(options: ResolveOptions) {
    await this.selected(options);
    return { provider: 'aiden-managed', apiMode: 'chat_completions' as const, baseUrl: safeAccountPortal(this.managedOptions.origin())!, apiKey: null, source: 'config' as const };
  }
}
