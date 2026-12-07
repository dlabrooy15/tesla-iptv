export interface Channel {
  id: string;
  name: string;
  url: string;
  logo?: string;
  group?: string;
  /** Lowercase name, cached so filtering a large list stays cheap. */
  nameKey?: string;
}

export interface XtreamConfig {
  server: string;
  username: string;
  password: string;
}

function attr(s: string, key: string): string | undefined {
  const value = new RegExp(`(?:^|[\\s])${key}\\s*=\\s*"([^"]*)"`, "i").exec(s)?.[1]?.trim();
  return value || undefined;
}

/** First comma that is not inside double quotes. Titles may contain commas. */
function splitExtinf(line: string): { attrs: string; name: string } {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuotes = !inQuotes;
    else if (c === "," && !inQuotes) {
      return { attrs: line.slice(0, i), name: line.slice(i + 1).trim() };
    }
  }
  const rest = line.replace(/^#EXTINF:[^\s]*/, "").trim();
  if (rest.includes("=")) return { attrs: line, name: "" };
  return { attrs: "", name: rest };
}

/**
 * Some panels append a second copy of the attributes onto the title:
 * `12/6 - ESPN FC @ Dec 06 5:00PM ET" tvg-logo="..." group-title="Sports"`
 */
function splitLeakedAttrs(name: string): { name: string; extra: string } {
  const leaked = /"\s*((?:tvg-[\w-]*|group-title|logo)\s*=[\s\S]*)$/i.exec(name);
  if (!leaked) {
    const clean = name.trim();
    return { name: clean || "Unknown", extra: "" };
  }
  const clean = name.slice(0, leaked.index).trim();
  return { name: clean || "Unknown", extra: leaked[1] };
}

/** Parse an #EXTM3U document into a flat channel list. */
export function parseM3U(text: string): Channel[] {
  const channels: Channel[] = [];
  let pending: { name: string; logo?: string; group?: string } | null = null;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith("#EXTINF")) {
      const split = splitExtinf(line);
      const cleaned = splitLeakedAttrs(split.name);
      pending = {
        name: cleaned.name,
        logo: attr(split.attrs, "tvg-logo") || attr(split.attrs, "logo") || attr(cleaned.extra, "tvg-logo") || attr(cleaned.extra, "logo"),
        group: attr(split.attrs, "group-title") || attr(cleaned.extra, "group-title"),
      };
    } else if (!line.startsWith("#") && pending) {
      channels.push({
        id: `ch${channels.length}`,
        name: pending.name,
        nameKey: pending.name.toLowerCase(),
        logo: pending.logo,
        group: pending.group,
        url: line,
      });
      pending = null;
    }
  }
  return channels;
}

export async function fetchM3U(url: string): Promise<Channel[]> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching playlist`);
  return parseM3U(await res.text());
}

/** Group channels preserving first-seen order. */
export function groupByGroup(channels: Channel[]): [string, Channel[]][] {
  const order: string[] = [];
  const map = new Map<string, Channel[]>();
  for (const ch of channels) {
    const g = ch.group || "General";
    if (!map.has(g)) {
      map.set(g, []);
      order.push(g);
    }
    map.get(g)!.push(ch);
  }
  return order.map((g) => [g, map.get(g)!]);
}

/** Same token alphabet as the existing #setup= links. */
export function base64urlEncode(s: string): string {
  return btoa(encodeURIComponent(s)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlDecode(s: string): string | null {
  try {
    let b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4;
    if (pad === 2) b64 += "==";
    else if (pad === 3) b64 += "=";
    else if (pad === 1) return null;
    return decodeURIComponent(atob(b64));
  } catch {
    return null;
  }
}

/** Panel base URL: scheme + host + port, optional path, no API filename or query. */
export function normalizeServer(server: string): string {
  let s = server.trim();
  if (!s) throw new Error("Xtream server is empty");
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new Error("Xtream server URL is invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Xtream server must be http or https");
  }
  let path = url.pathname.replace(/\/+$/, "");
  path = path.replace(/\/(?:player_api|panel_api|get|xmltv)\.php$/i, "");
  if (path === "/") path = "";
  return `${url.origin}${path}`;
}

export function parseXtreamConfig(value: unknown): XtreamConfig | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.server !== "string" || typeof rec.username !== "string" || typeof rec.password !== "string") {
    return null;
  }
  if (!rec.server.trim() || !rec.username) return null;
  try {
    return {
      server: normalizeServer(rec.server),
      username: rec.username,
      password: rec.password,
    };
  } catch {
    return null;
  }
}

/**
 * Token for `#xtream=`.
 * `base64url(encodeURIComponent(JSON.stringify({ server, username, password })))`,
 * with `+`/`/` mapped to `-`/`_` and padding removed. `server` is the panel base.
 */
export function encodeXtreamToken(config: XtreamConfig): string {
  const payload = JSON.stringify({
    server: normalizeServer(config.server),
    username: config.username,
    password: config.password,
  });
  return base64urlEncode(payload);
}

export function decodeXtreamToken(token: string): XtreamConfig | null {
  const json = base64urlDecode(token.trim());
  if (!json) return null;
  try {
    return parseXtreamConfig(JSON.parse(json));
  } catch {
    return null;
  }
}

export function xtreamApiUrl(config: XtreamConfig, action: string): string {
  const base = normalizeServer(config.server);
  const q = new URLSearchParams({
    username: config.username,
    password: config.password,
    action,
  });
  return `${base}/player_api.php?${q.toString()}`;
}

/** Live HLS playlist. Xtream's raw `.ts` URL plays as a black screen in this app. */
export function xtreamLiveUrl(config: XtreamConfig, streamId: string | number): string {
  const base = normalizeServer(config.server);
  const id = encodeURIComponent(String(streamId));
  const user = encodeURIComponent(config.username);
  const pass = encodeURIComponent(config.password);
  return `${base}/live/${user}/${pass}/${id}.m3u8`;
}

/** Map player_api live categories + streams to channels. Ignores VOD and series. */
export function channelsFromXtream(categories: unknown, streams: unknown, config: XtreamConfig): Channel[] {
  const names = new Map<string, string>();
  if (Array.isArray(categories)) {
    for (const cat of categories) {
      if (!cat || typeof cat !== "object") continue;
      const row = cat as Record<string, unknown>;
      if (row.category_id == null || row.category_id === "") continue;
      const label = typeof row.category_name === "string" ? row.category_name.trim() : "";
      names.set(String(row.category_id), label || "General");
    }
  }
  if (!Array.isArray(streams)) throw new Error("Unexpected Xtream live stream list");

  const base = normalizeServer(config.server);
  const user = encodeURIComponent(config.username);
  const pass = encodeURIComponent(config.password);
  const prefix = `${base}/live/${user}/${pass}/`;
  const channels: Channel[] = [];

  for (let i = 0; i < streams.length; i++) {
    const item = streams[i];
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (row.stream_id == null || row.stream_id === "") continue;
    const id = String(row.stream_id);
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : `Channel ${id}`;
    const group = row.category_id == null || row.category_id === ""
      ? "General"
      : names.get(String(row.category_id)) || "General";
    const icon = typeof row.stream_icon === "string" ? row.stream_icon.trim() : "";
    channels.push({
      id: `x${id}`,
      name,
      nameKey: name.toLowerCase(),
      url: `${prefix}${encodeURIComponent(id)}.m3u8`,
      logo: icon || undefined,
      group,
    });
  }
  return channels;
}

async function readJson(url: string): Promise<unknown> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status} from Xtream API`);
  return res.json();
}

export async function fetchXtreamLive(config: XtreamConfig): Promise<Channel[]> {
  const categoriesUrl = xtreamApiUrl(config, "get_live_categories");
  const streamsUrl = xtreamApiUrl(config, "get_live_streams");
  const [categories, streams] = await Promise.all([
    readJson(categoriesUrl).catch(() => []),
    readJson(streamsUrl),
  ]);
  if (streams && typeof streams === "object" && !Array.isArray(streams)) {
    const info = (streams as { user_info?: { auth?: number } }).user_info;
    if (info && info.auth === 0) throw new Error("Xtream login failed");
    throw new Error("Unexpected Xtream live stream list");
  }
  return channelsFromXtream(categories, streams, config);
}
