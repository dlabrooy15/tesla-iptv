export interface EpgProgram {
  title: string;
  description: string;
  start: number;
  end: number;
}

export const EPG_TTL_MS = 10 * 60 * 1000;

/** Xtream live rows are stored as `x<stream id>`. */
export function xtreamStreamId(channelId: string): string | null {
  const match = /^x(\d+)$/.exec(channelId);
  return match ? match[1] : null;
}

/** Titles and descriptions arrive as base64. Plain text is left as-is. */
export function decodeEpgText(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) return trimmed;
  try {
    const bytes = Uint8Array.from(atob(trimmed), (char) => char.charCodeAt(0));
    const text = new TextDecoder().decode(bytes).replace(/\s+/g, " ").trim();
    return text || trimmed;
  } catch {
    return trimmed;
  }
}

function epochMs(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

function clockMs(value: unknown): number {
  if (typeof value !== "string" || !value.trim()) return 0;
  const iso = value.includes("T") ? value : `${value.trim().replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function listingsOf(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  const raw = (payload as { epg_listings?: unknown }).epg_listings;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function parseShortEpg(payload: unknown): EpgProgram[] {
  const programs: EpgProgram[] = [];
  for (const item of listingsOf(payload)) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const start = epochMs(row.start_timestamp) || clockMs(row.start);
    const end = epochMs(row.stop_timestamp) || clockMs(row.end);
    if (!start || !end || end <= start) continue;
    programs.push({
      title: decodeEpgText(row.title) || "Untitled",
      description: decodeEpgText(row.description),
      start,
      end,
    });
  }
  programs.sort((a, b) => a.start - b.start);
  return programs;
}

export function nowAndNext(programs: EpgProgram[], now = Date.now()): { now?: EpgProgram; next?: EpgProgram } {
  const current = programs.find((program) => program.start <= now && now < program.end);
  const upcoming = programs.find((program) => program.start > now && (!current || program.start >= current.end));
  if (current) return { now: current, next: upcoming };
  return { now: undefined, next: programs.find((program) => program.end > now) };
}

export function formatEpgClock(ms: number, timeZone?: string, locale?: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  }).format(new Date(ms));
}

export function formatEpgRange(start: number, end: number, timeZone?: string, locale?: string): string {
  return `${formatEpgClock(start, timeZone, locale)} – ${formatEpgClock(end, timeZone, locale)}`;
}

export function epgLine(programs: EpgProgram[], now = Date.now()): string {
  const pair = nowAndNext(programs, now);
  if (!pair.now && !pair.next) return "";
  const current = pair.now ? pair.now.title : "Up next";
  return pair.next ? `${current} · ${pair.next.title}` : current;
}

interface CacheEntry {
  fetchedAt: number;
  programs: EpgProgram[];
}

export class EpgCache {
  private entries = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<EpgProgram[]>>();

  peek(streamId: string, now = Date.now()): EpgProgram[] | null {
    const hit = this.entries.get(streamId);
    if (!hit) return null;
    if (now - hit.fetchedAt >= EPG_TTL_MS) return null;
    if (hit.programs.some((program) => program.end > hit.fetchedAt && program.end <= now)) return null;
    return hit.programs;
  }

  remember(streamId: string, programs: EpgProgram[], now = Date.now()): void {
    this.entries.set(streamId, { fetchedAt: now, programs });
  }

  load(streamId: string, fetcher: () => Promise<EpgProgram[]>, now = Date.now()): Promise<EpgProgram[]> {
    const fresh = this.peek(streamId, now);
    if (fresh) return Promise.resolve(fresh);
    const pending = this.inflight.get(streamId);
    if (pending) return pending;
    const task = fetcher()
      .then((programs) => {
        this.remember(streamId, programs, Date.now());
        return programs;
      })
      .finally(() => {
        this.inflight.delete(streamId);
      });
    this.inflight.set(streamId, task);
    return task;
  }
}

async function readJson(url: string): Promise<unknown> {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** Direct player_api first. The relay URL is only used when that request fails. */
export async function fetchShortEpg(directUrl: string, relayUrl: string | null): Promise<EpgProgram[]> {
  try {
    return parseShortEpg(await readJson(directUrl));
  } catch {
    if (!relayUrl) throw new Error("EPG unavailable");
    return parseShortEpg(await readJson(relayUrl));
  }
}
