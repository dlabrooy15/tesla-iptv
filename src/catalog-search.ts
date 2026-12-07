import { categoryBlocked, xtreamAssetUrl, type CatalogCategory, type CatalogTitle, type XtreamConfig } from "./iptv";

export function normalizeTitle(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

export function indexTitles(titles: CatalogTitle[], categories: CatalogCategory[]): CatalogTitle[] {
  const allowed = new Set(categories.filter((category) => !categoryBlocked(category.name)).map((category) => category.id));
  return titles.filter((title) => title.categoryId && allowed.has(title.categoryId) && !categoryBlocked(title.name))
    .map((title) => ({ ...title, nameKey: normalizeTitle(title.name) }));
}

export function searchTitles(titles: CatalogTitle[], query: string, limit = 100): CatalogTitle[] {
  const tokens = normalizeTitle(query).trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const result: CatalogTitle[] = [];
  for (const title of titles) {
    if (tokens.every((token) => title.nameKey.includes(token))) {
      result.push(title);
      if (result.length >= limit) break;
    }
  }
  return result;
}

type Entry = { saved: number; titles: CatalogTitle[] };
const TTL = 8 * 60 * 60 * 1000;
const memory = new Map<string, Entry>();
const pending = new Map<string, Promise<Entry>>();
async function keyFor(kind: string, config: XtreamConfig): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([config.server, config.username, config.password]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return kind + ":" + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("tesla-iptv-catalog", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("titles");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function read(key: string): Promise<Entry | undefined> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("titles", "readonly");
    const request = tx.objectStore("titles").get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    tx.oncomplete = () => db.close();
  });
}
async function write(key: string, entry: Entry): Promise<void> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("titles", "readwrite");
    tx.objectStore("titles").put(entry, key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}
/** Return cached titles immediately and refresh stale entries in the background. */
export async function loadCatalog(kind: "movies" | "shows", config: XtreamConfig, categories: CatalogCategory[], fetchTitles: () => Promise<CatalogTitle[]>, publish: (titles: CatalogTitle[]) => void): Promise<void> {
  const key = await keyFor(kind, config);
  const materialize = (entry: Entry) => indexTitles(entry.titles.map((title) => ({ ...title, url: kind === "movies" ? xtreamAssetUrl(config, "movie", title.id, title.extension) : "" })), categories);
  let cached = memory.get(key);
  if (!cached) cached = await read(key).catch(() => undefined);
  if (cached) { memory.set(key, cached); publish(materialize(cached)); }
  if (cached && Date.now() - cached.saved < TTL) return;
  let refresh = pending.get(key);
  if (!refresh) {
    refresh = fetchTitles().then((titles) => {
      const entry = { saved: Date.now(), titles: titles.map((title) => ({ ...title, url: "" })) };
      memory.set(key, entry);
      void write(key, entry).catch(() => {});
      return entry;
    }).finally(() => pending.delete(key));
    pending.set(key, refresh);
  }
  try { publish(materialize(await refresh)); } catch (error) { if (!cached) throw error; }
}
