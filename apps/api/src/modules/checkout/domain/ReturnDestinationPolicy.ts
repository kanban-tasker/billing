export type ReturnDestinations = Record<string, string[]>;
const queryValues: Record<string, RegExp> = {
  checkout: /^(success|cancel)$/, result: /^(success|cancel)$/,
  provider: /^(stripe|paypal)$/, kind: /^(subscription|topup)$/,
  billing_portal: /^return$/, return_to: /^(settings|ai_assistant)$/,
  billingAttempt: /^[a-f0-9]{32}$/,
  session_id: /^(\{CHECKOUT_SESSION_ID\}|[A-Za-z0-9_-]{1,255})$/
};

/** A native application must own a reverse-DNS application scheme. */
export function isApplicationScheme(scheme: string): boolean {
  return scheme.length <= 120 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*){2,}$/.test(scheme);
}

export function isReturnBase(base: string): boolean {
  if (base.length > 2048 || /[\s\\%?#@]/.test(base) || /\/\.{1,2}(\/|$)/.test(base)) return false;
  try {
    const url = new URL(base);
    if (!url.hostname || !base.startsWith(url.protocol + '//') || url.username || url.password) return false;
    if (url.href !== base && url.href !== base + '/') return false;
    if (url.protocol === 'https:') return true;
    if (url.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return isApplicationScheme(url.protocol.slice(0, -1)) && !url.port &&
      /^[a-z0-9][a-z0-9.-]*$/.test(url.hostname) && url.pathname.startsWith('/');
  } catch { return false; }
}

export function isApprovedReturnDestination(value: string, destinations: readonly string[]): boolean {
  if (!value || value.length > 2048 || /[\s\\#]/.test(value)) return false;
  try {
    const rawBase = value.split('?')[0]!;
    if (!isReturnBase(rawBase) || !Array.isArray(destinations) || !destinations.includes(rawBase)) return false;
    const seen = new Set<string>();
    const rawQuery = value.includes('?') ? value.slice(value.indexOf('?') + 1) : '';
    for (const part of rawQuery ? rawQuery.split('&') : []) {
      const index = part.indexOf('=');
      if (index < 1) return false;
      const key = part.slice(0, index);
      const raw = part.slice(index + 1);
      if (seen.has(key) || !Object.hasOwn(queryValues, key) || /%(?![0-9a-f]{2})/i.test(raw)) return false;
      const decoded = decodeURIComponent(raw);
      if (/[^\x21-\x7e]/.test(decoded) || !queryValues[key]!.test(decoded)) return false;
      seen.add(key);
    }
    return true;
  } catch { return false; }
}
