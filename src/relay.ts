/** Public HTTPS relay. Not a secret. Blank in settings disables it. */
export const DEFAULT_RELAY = "https://tesla-iptv-relay.dexter-ltkrm.workers.dev";

export const LS_RELAY = "tesla-iptv.relay";
export const SS_RELAY_NEEDED = "tesla-iptv.relay-needed";

/** How long to wait for a direct stream to produce media before trying the relay. */
export const RELAY_STALL_MS = 8000;

export function normalizeRelayBase(value: string | null | undefined): string {
  if (value == null) return DEFAULT_RELAY;
  return value.trim().replace(/\/+$/, "");
}

/** Unset storage uses the default worker. A stored blank string disables the relay. */
export function readRelayBase(storage: Storage): string {
  return normalizeRelayBase(storage.getItem(LS_RELAY));
}

export function writeRelayBase(storage: Storage, value: string): void {
  const normalized = value.trim().replace(/\/+$/, "");
  if (normalized === DEFAULT_RELAY) storage.removeItem(LS_RELAY);
  else storage.setItem(LS_RELAY, normalized);
}

export function relayBaseOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (!parsed.searchParams.get("u")) return null;
    const path = parsed.pathname.replace(/\/$/, "");
    return `${parsed.origin}${path}`;
  } catch {
    return null;
  }
}

export function isRelayed(base: string, url: string): boolean {
  const root = base.trim().replace(/\/+$/, "");
  if (!root) return false;
  return relayBaseOf(url) === root;
}

/** `base/?u=<encodeURIComponent(absolute)>`. Already-relayed URLs are unchanged. */
export function relayedUrl(base: string, absolute: string): string {
  const root = base.trim().replace(/\/+$/, "");
  if (!root) return absolute;
  if (isRelayed(root, absolute)) return absolute;
  return `${root}/?u=${encodeURIComponent(absolute)}`;
}

export function playbackTarget(base: string, channelUrl: string, needed: boolean): { url: string; viaRelay: boolean } {
  if (base && needed) return { url: relayedUrl(base, channelUrl), viaRelay: true };
  return { url: channelUrl, viaRelay: false };
}

function readNeeded(storage: Storage): Set<string> {
  const raw = storage.getItem(SS_RELAY_NEEDED);
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0));
  } catch {
    return new Set();
  }
}

export function relayNeeded(storage: Storage, channelUrl: string): boolean {
  return readNeeded(storage).has(channelUrl);
}

export function rememberRelay(storage: Storage, channelUrl: string): void {
  const needed = readNeeded(storage);
  if (needed.has(channelUrl)) return;
  needed.add(channelUrl);
  storage.setItem(SS_RELAY_NEEDED, JSON.stringify([...needed]));
}

/**
 * Resolve a playlist URI. When the request went through the relay, relatives
 * are resolved against the original media URL (the `u` query) and every
 * absolute result is sent back through the relay.
 */
export function resolveMediaUrl(requestUrl: string, responseUrl: string, ref: string): string {
  const relay = relayBaseOf(requestUrl) || relayBaseOf(responseUrl);
  let base = responseUrl || requestUrl;
  if (relay) {
    const source = relayBaseOf(requestUrl) ? requestUrl : responseUrl;
    try {
      const inner = new URL(source).searchParams.get("u");
      if (inner) base = inner;
    } catch {
      // Keep the response URL as the resolution base.
    }
  }
  let absolute = ref;
  try {
    absolute = new URL(ref, base).href;
  } catch {
    // Leave an unparseable reference unchanged.
  }
  return relay ? relayedUrl(relay, absolute) : absolute;
}

/** http:// logos are mixed content on the HTTPS page. https logos stay direct. */
export function relayLogo(base: string, logo: string | undefined): string | undefined {
  if (!logo) return undefined;
  if (!base || !/^http:\/\//i.test(logo)) return logo;
  return relayedUrl(base, logo);
}
