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

export function xtreamApiUrl(config: XtreamConfig, action: string, extra?: Record<string, string>): string {
  const base = normalizeServer(config.server);
  const q = new URLSearchParams({
    username: config.username,
    password: config.password,
    action,
    ...extra,
  });
  return `${base}/player_api.php?${q.toString()}`;
}

/** Movie or episode file. There is no HLS rendition; the panel 302s to plain HTTP. */
export function xtreamAssetUrl(
  config: XtreamConfig,
  kind: "movie" | "series",
  id: string | number,
  extension: string,
): string {
  const base = normalizeServer(config.server);
  const ext = extension.replace(/^\./, "").toLowerCase();
  return `${base}/${kind}/${encodeURIComponent(config.username)}/${encodeURIComponent(config.password)}/${encodeURIComponent(String(id))}.${ext}`;
}

export interface CatalogCategory {
  id: string;
  name: string;
}

export interface CatalogTitle {
  id: string;
  name: string;
  nameKey: string;
  poster?: string;
  url: string;
  extension: string;
  /** Season/episode label for TV, empty for movies. */
  detail?: string;
  categoryId?: string;
}

/** Dexter's library filter: no adult categories and no 4K/UHD categories. */
export function categoryBlocked(name: string): boolean {
  return /adult|\bxxx\b|porn|erotic|18\s*\+|\b4k\b|\buhd\b|2160\s*p/i.test(name);
}

/** Any container extension the panel reports. Empty or odd values are dropped. */
export function playableExtension(extension: unknown): string | null {
  const ext = String(extension ?? "").trim().toLowerCase().replace(/^\./, "");
  if (!/^[a-z0-9]{1,8}$/.test(ext)) return null;
  return ext;
}

/** The browser video element can play these directly. Everything else needs WASM. */
export function browserNativeExtension(extension: string): boolean {
  return extension === "mp4" || extension === "m4v" || extension === "mov";
}

function categoryRows(value: unknown): CatalogCategory[] {
  if (!Array.isArray(value)) return [];
  const out: CatalogCategory[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (row.category_id == null || row.category_id === "") continue;
    const name = typeof row.category_name === "string" ? row.category_name.trim() : "";
    if (!name || categoryBlocked(name)) continue;
    out.push({ id: String(row.category_id), name });
  }
  return out;
}

function posterOf(row: Record<string, unknown>): string | undefined {
  const info = row.info && typeof row.info === "object" ? row.info as Record<string, unknown> : null;
  const candidates = [row.stream_icon, row.cover, info?.movie_image, info?.cover];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

export function titlesFromVodStreams(streams: unknown, config: XtreamConfig): CatalogTitle[] {
  if (!Array.isArray(streams)) throw new Error("Unexpected Xtream movie list");
  const out: CatalogTitle[] = [];
  for (const item of streams) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const ext = playableExtension(row.container_extension);
    if (!ext || row.stream_id == null || row.stream_id === "") continue;
    const id = String(row.stream_id);
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : `Movie ${id}`;
    out.push({
      id,
      name,
      nameKey: name.toLowerCase(),
      categoryId: row.category_id == null ? undefined : String(row.category_id),
      poster: posterOf(row),
      url: xtreamAssetUrl(config, "movie", id, ext),
      extension: ext,
    });
  }
  return out;
}

export function titlesFromSeriesList(series: unknown): CatalogTitle[] {
  if (!Array.isArray(series)) throw new Error("Unexpected Xtream series list");
  const out: CatalogTitle[] = [];
  for (const item of series) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const rawId = row.series_id ?? row.stream_id ?? row.id;
    if (rawId == null || rawId === "") continue;
    const id = String(rawId);
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : `Series ${id}`;
    out.push({
      id,
      name,
      nameKey: name.toLowerCase(),
      categoryId: row.category_id == null ? undefined : String(row.category_id),
      poster: posterOf(row),
      url: "",
      extension: "",
    });
  }
  return out;
}

export function episodesFromSeriesInfo(info: unknown, config: XtreamConfig): CatalogTitle[] {
  if (!info || typeof info !== "object") return [];
  const episodes = (info as { episodes?: unknown }).episodes;
  if (!episodes || typeof episodes !== "object" || Array.isArray(episodes)) return [];
  const out: CatalogTitle[] = [];
  for (const [seasonKey, rows] of Object.entries(episodes as Record<string, unknown>)) {
    if (!Array.isArray(rows)) continue;
    const season = Number(seasonKey) || 0;
    for (const item of rows) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const ext = playableExtension(row.container_extension);
      const rawId = row.id ?? row.stream_id;
      if (!ext || rawId == null || rawId === "") continue;
      const id = String(rawId);
      const episode = Number(row.episode_num ?? row.episode ?? 0) || 0;
      const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : `Episode ${episode || out.length + 1}`;
      const detail = `S${String(season).padStart(2, "0")}E${String(episode || 0).padStart(2, "0")}`;
      const name = `${detail} ${title}`;
      out.push({
        id,
        name,
        nameKey: name.toLowerCase(),
        poster: posterOf(row),
        url: xtreamAssetUrl(config, "series", id, ext),
        extension: ext,
        detail,
      });
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return out;
}

const PROGRESS_KEY = "tesla-iptv.progress";
const PROGRESS_LIMIT = 200;

export function readProgress(storage: Storage, id: string): number {
  try {
    const parsed = JSON.parse(storage.getItem(PROGRESS_KEY) || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return 0;
    const value = (parsed as Record<string, unknown>)[id];
    return typeof value === "number" && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

export function writeProgress(storage: Storage, id: string, seconds: number): void {
  if (!id || !Number.isFinite(seconds) || seconds < 5) return;
  let parsed: Record<string, number> = {};
  try {
    const raw = JSON.parse(storage.getItem(PROGRESS_KEY) || "{}") as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === "number" && value > 0) parsed[key] = value;
      }
    }
  } catch {
    parsed = {};
  }
  delete parsed[id];
  parsed[id] = Math.floor(seconds);
  const keys = Object.keys(parsed);
  if (keys.length > PROGRESS_LIMIT) {
    for (const key of keys.slice(0, keys.length - PROGRESS_LIMIT)) delete parsed[key];
  }
  storage.setItem(PROGRESS_KEY, JSON.stringify(parsed));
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

async function fetchXtreamAction(config: XtreamConfig, action: string, extra?: Record<string, string>): Promise<unknown> {
  const payload = await readJson(xtreamApiUrl(config, action, extra));
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const info = (payload as { user_info?: { auth?: number } }).user_info;
    if (info && info.auth === 0) throw new Error("Xtream login failed");
  }
  return payload;
}

export async function fetchVodCategories(config: XtreamConfig): Promise<CatalogCategory[]> {
  return categoryRows(await fetchXtreamAction(config, "get_vod_categories"));
}

export async function fetchVodTitles(config: XtreamConfig, categoryId?: string): Promise<CatalogTitle[]> {
  const payload = await fetchXtreamAction(config, "get_vod_streams", categoryId ? { category_id: categoryId } : undefined);
  return titlesFromVodStreams(payload, config);
}

export async function fetchSeriesCategories(config: XtreamConfig): Promise<CatalogCategory[]> {
  return categoryRows(await fetchXtreamAction(config, "get_series_categories"));
}

export async function fetchSeriesTitles(config: XtreamConfig, categoryId?: string): Promise<CatalogTitle[]> {
  const payload = await fetchXtreamAction(config, "get_series", categoryId ? { category_id: categoryId } : undefined);
  return titlesFromSeriesList(payload);
}

export async function fetchSeriesEpisodes(config: XtreamConfig, seriesId: string): Promise<CatalogTitle[]> {
  const payload = await fetchXtreamAction(config, "get_series_info", { series_id: seriesId });
  return episodesFromSeriesInfo(payload, config);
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
