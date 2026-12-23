// Shared by contractor onboarding and the last check before a direct invoice.
export const STRIPE_V2_VERSION = '2026-12-16.endive';
export const ACCOUNT_INCLUDE = ['configuration.merchant', 'identity', 'defaults', 'requirements'];

export function accountPath(id) {
  const includes = new URLSearchParams(ACCOUNT_INCLUDE.map((field,i)=>['include['+i+']',field]));
  return '/v2/core/accounts/' + encodeURIComponent(id) + '?' + includes;
}

export function sandboxMerchant(a) {
  return a?.object === 'v2.core.account' && a.livemode === false && a.closed !== true &&
    a.dashboard === 'full' && String(a.identity?.country).toLowerCase() === 'us' &&
    a.defaults?.responsibilities?.fees_collector === 'stripe' &&
    a.defaults?.responsibilities?.losses_collector === 'stripe' &&
    a.applied_configurations?.includes('merchant');
}

export function merchantReady(a) {
  const c = a?.configuration?.merchant?.capabilities;
  return c?.card_payments?.status === 'active' && c?.stripe_balance?.payouts?.status === 'active';
}
