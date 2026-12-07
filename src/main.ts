import { loadCatalog, searchTitles } from "./catalog-search";
import {
  base64urlDecode,
  base64urlEncode,
  decodeXtreamToken,
  encodeXtreamToken,
  fetchM3U,
  fetchSeriesCategories,
  fetchSeriesEpisodes,
  fetchSeriesTitles,
  fetchVodCategories,
  browserNativeExtension,
  fetchVodTitles,
  fetchXtreamLive,
  groupByGroup,
  xtreamApiUrl,
  parseXtreamConfig,
  readProgress,
  writeProgress,
  type CatalogCategory,
  type CatalogTitle,
  type Channel,
  type XtreamConfig,
} from "./iptv";
import {
  EpgCache,
  epgLine,
  fetchShortEpg,
  formatEpgRange,
  nowAndNext,
  xtreamStreamId,
  type EpgProgram,
} from "./epg";
import { Player } from "./player";
import {
  readRelayBase,
  RELAY_STALL_MS,
  relayedUrl,
  relayLogo,
  relayNeeded,
  rememberRelay,
  writeRelayBase,
} from "./relay";
import { WasmHlsPlayer } from "./wasm-player";

const $ = <T extends Element>(sel: string): T => document.querySelector(sel) as T;

const els = {
  back: $<HTMLButtonElement>("#back"),
  title: $<HTMLHeadingElement>("#title"),
  listView: $<HTMLElement>("#list-view"),
  playerView: $<HTMLElement>("#player-view"),
  mediaTabs: $<HTMLElement>("#media-tabs"),
  search: $<HTMLInputElement>("#search"),
  seasonPicker: $<HTMLSelectElement>("#season-picker"),
  channels: $<HTMLOListElement>("#channels"),
  seekRow: $<HTMLElement>("#seek-row"),
  seek: $<HTMLInputElement>("#seek"),
  seekNow: $<HTMLElement>("#seek-now"),
  seekEnd: $<HTMLElement>("#seek-end"),
  status: $<HTMLElement>("#status"),
  count: $<HTMLElement>("#count"),
  guideView: $<HTMLElement>("#guide-view"),
  guideSegments: $<HTMLElement>("#guide-segments"),
  guideNow: $<HTMLButtonElement>("#guide-now"),
  guideScroll: $<HTMLElement>("#guide-scroll"),
  guideCanvas: $<HTMLElement>("#guide-canvas"),
  epgSheet: $<HTMLElement>("#epg-sheet"),
  epgKicker: $<HTMLElement>("#epg-kicker"),
  epgTitle: $<HTMLElement>("#epg-title"),
  epgTime: $<HTMLElement>("#epg-time"),
  epgDesc: $<HTMLElement>("#epg-desc"),
  epgWatch: $<HTMLButtonElement>("#epg-watch"),
  epgBackdrop: $<HTMLButtonElement>("#epg-backdrop"),
  playerEpg: $<HTMLElement>("#player-epg"),
  get video(): HTMLVideoElement { return document.querySelector<HTMLVideoElement>("#video")!; },
  canvas: $<HTMLCanvasElement>("#canvas"),
  wasmCanvas: $<HTMLCanvasElement>("#wasm-canvas"),
  bigPlay: $<HTMLButtonElement>("#big-play"),
  play: $<HTMLButtonElement>("#play"),
  playPath: $<SVGPathElement>("#play-icon path"),
  channelName: $<HTMLElement>("#channel-name"),
  channelSub: $<HTMLElement>("#channel-sub"),
  relayTag: $<HTMLElement>("#relay-tag"),
  codecTag: $<HTMLElement>("#codec-tag"),
  relayUrl: $<HTMLInputElement>("#relay-url"),
  canvasMode: $<HTMLInputElement>("#canvas-mode"),
  wasmMode: $<HTMLInputElement>("#wasm-mode"),
  wasmToggle: $<HTMLElement>("#wasm-toggle"),
  mute: $<HTMLButtonElement>("#mute"),
  muteWaves: $<SVGPathElement>("#mute-waves"),
  fullscreen: $<HTMLButtonElement>("#fullscreen"),
  stage: $<HTMLElement>("#stage"),
  sheet: $<HTMLElement>("#sheet"),
  m3uUrl: $<HTMLInputElement>("#m3u-url"),
  xtreamServer: $<HTMLInputElement>("#xtream-server"),
  xtreamUser: $<HTMLInputElement>("#xtream-user"),
  xtreamPass: $<HTMLInputElement>("#xtream-pass"),
  genXtream: $<HTMLButtonElement>("#gen-xtream"),
  xtreamLoad: $<HTMLButtonElement>("#xtream-load"),
  sheetError: $<HTMLElement>("#sheet-error"),
  sheetApply: $<HTMLButtonElement>("#sheet-apply"),
  sheetCancel: $<HTMLButtonElement>("#sheet-cancel"),
  settings: $<HTMLButtonElement>("#settings"),
  genSetup: $<HTMLButtonElement>("#gen-setup"),
  setupResult: $<HTMLElement>("#setup-result"),
  setupLink: $<HTMLInputElement>("#setup-link"),
  copySetup: $<HTMLButtonElement>("#copy-setup"),
};

const LS_M3U = "tesla-iptv.m3u-url";
const LS_XTREAM = "tesla-iptv.xtream";
const LS_SOURCE = "tesla-iptv.source";
const LS_MODE = "tesla-iptv.render-mode";
const LS_WASM = "tesla-iptv.wasm-beta";
const DEFAULT_M3U = `${import.meta.env.BASE_URL}channels.m3u`;
const LARGE_LIST = 400;
const GROUP_PAGE = 200;
const SEARCH_CAP = 250;

const player = new Player(() => {
  const video = document.createElement("video");
  video.id = "video";
  video.playsInline = true;
  video.preload = "auto";
  els.stage.prepend(video);
  bindVideoEvents(video);
  return video;
}, els.canvas);
const wasmPlayer = new WasmHlsPlayer(els.wasmCanvas);
let playGen = 0;
let stallTimer = 0;
let mediaStarted = false;
let onPlaybackFailure: (message: string) => void = (message) => {
  setStatus(`Playback error: ${message}`);
};
let wasmActive = false;
let currentMovieUrl: string | null = null;
let currentChannel: Channel | null = null;
let channels: Channel[] = [];
type Library = "live" | "movies" | "shows";
type Browse =
  | { library: "live" }
  | { library: "movies"; level: "categories"; categories: CatalogCategory[] }
  | { library: "movies"; level: "titles"; category: CatalogCategory; titles: CatalogTitle[] }
  | { library: "shows"; level: "categories"; categories: CatalogCategory[] }
  | { library: "shows"; level: "series"; category: CatalogCategory; series: CatalogTitle[] }
  | { library: "shows"; level: "episodes"; category: CatalogCategory; show: CatalogTitle; episodes: CatalogTitle[] };
let library: Library = "live";
let browse: Browse = { library: "live" };
let selectedSeason = "";
let movieCategories: CatalogCategory[] = [];
let showCategories: CatalogCategory[] = [];
const seriesCache = new Map<string, CatalogTitle[]>();
let browseGen = 0;
let searchTimer = 0;
let catalogTitles: CatalogTitle[] | null = null;
let catalogError = "";
let catalogGeneration = 0;
let playingFile: { id: string } | null = null;
let scrubbing = false;
let lastProgressSave = 0;
const collapsedGroups = new Set<string>();
const epgCache = new EpgCache();
let guideCategory = "All";
let guideOpen = false;
let guideTimer = 0;
const GUIDE_ROW = 78;
const GUIDE_SLOT = 148;
const GUIDE_LANE = 156;
const GUIDE_HALF = 30 * 60 * 1000;
const GUIDE_SPAN = 6 * 60 * 60 * 1000;
const groupPage = new Map<string, number>();

function setStatus(msg: string): void {
  els.status.textContent = msg;
}

function resetGroupsFor(list: Channel[]): void {
  collapsedGroups.clear();
  groupPage.clear();
  if (list.length <= LARGE_LIST) return;
  for (const ch of list) collapsedGroups.add(ch.group || "General");
}

function showChannels(list: Channel[], note: string): void {
  channels = list;
  resetGroupsFor(list);
  renderList(els.search.value);
  setStatus(`${list.length} channels loaded.${note ? " " + note : ""}`);
}

function loadChannels(url: string, note = ""): void {
  setStatus("Loading playlist…");
  setXtreamChrome(false);
  fetchM3U(url)
    .then((list) => showChannels(list, note))
    .catch((err) => {
      channels = [];
      resetGroupsFor([]);
      renderList("");
      setStatus(`Could not load playlist: ${err instanceof Error ? err.message : String(err)}`);
    });
}

function loadXtream(config: XtreamConfig, note = ""): void {
  setStatus("Loading Xtream live channels…");
  fetchXtreamLive(config)
    .then((list) => {
      library = "live";
      browse = { library: "live" };
      showChannels(list, note);
      setXtreamChrome(true);
    })
    .catch((err) => {
      channels = [];
      resetGroupsFor([]);
      renderList("");
      setStatus(`Could not load Xtream: ${err instanceof Error ? err.message : String(err)}`);
    });
}

function setXtreamChrome(on: boolean): void {
  els.mediaTabs.hidden = !on;
  for (const tab of els.mediaTabs.querySelectorAll<HTMLButtonElement>(".tab")) {
    tab.classList.toggle("is-on", tab.dataset.library === library);
  }
  if (!on) {
    library = "live";
    browse = { library: "live" };
    closeGuide();
    els.search.placeholder = "Search channels";
  }
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const remain = whole % 60;
  const sec = String(remain).padStart(2, "0");
  if (hours) return `${hours}:${String(minutes).padStart(2, "0")}:${sec}`;
  return `${minutes}:${sec}`;
}

function posterSrc(url: string | undefined): string | undefined {
  return relayLogo(readRelayBase(localStorage), url);
}

function browseCanBack(): boolean {
  return browse.library !== "live" && browse.level !== "categories";
}

function updateBack(): void {
  const inPlayer = !els.playerView.hidden;
  els.back.hidden = !(inPlayer || browseCanBack());
}

function savePlayingProgress(): void {
  if (!playingFile) return;
  const seconds = wasmActive ? wasmPlayer.currentTime : els.video.currentTime;
  const duration = wasmActive ? wasmPlayer.duration : els.video.duration;
  if (Number.isFinite(duration) && duration > 0 && seconds > duration - 15) return;
  writeProgress(localStorage, playingFile.id, seconds);
}

function setSeekVisible(on: boolean): void {
  els.seekRow.hidden = !on;
  if (!on) {
    els.seek.value = "0";
    els.seekNow.textContent = "0:00";
    els.seekEnd.textContent = "0:00";
  }
}

function paintSeek(current: number, duration: number): void {
  if (scrubbing) return;
  els.seekNow.textContent = formatClock(current);
  els.seekEnd.textContent = formatClock(duration);
  if (Number.isFinite(duration) && duration > 0) {
    els.seek.value = String(Math.max(0, Math.min(1000, Math.round((current / duration) * 1000))));
  }
}

function filtered<T extends { name: string; nameKey?: string }>(items: T[]): T[] {
  const q = els.search.value.trim().toLowerCase();
  if (!q) return items;
  return items.filter((item) => (item.nameKey ?? item.name.toLowerCase()).includes(q));
}

function row(name: string, poster: string | undefined, onClick: () => void, detail?: string): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "channel";
  const logo = document.createElement("span");
  logo.className = "logo";
  const src = posterSrc(poster);
  if (src) {
    const img = document.createElement("img");
    img.src = src;
    img.alt = "";
    img.loading = "lazy";
    img.onerror = () => img.remove();
    logo.append(img);
  }
  const label = document.createElement("span");
  label.className = "name";
  label.textContent = detail ? `${detail} ${name}` : name;
  li.append(logo, label);
  li.addEventListener("click", onClick);
  return li;
}

function renderBrowser(): void {
  const frag = document.createDocumentFragment();
  let count = 0;
  let emptyNote = "";
  els.seasonPicker.hidden = true;
  if (browse.library !== "live" && browse.level === "categories" && els.search.value.trim()) {
    els.search.placeholder = browse.library === "movies" ? "Search movies" : "Search shows";
    els.title.textContent = browse.library === "movies" ? "Movies" : "TV Shows";
    if (!catalogTitles) emptyNote = catalogError || "Loading titles…";
    else {
      const results = searchTitles(catalogTitles, els.search.value);
      count = results.length;
      if (!count) emptyNote = "No matching titles";
      const kind = browse.library;
      for (const title of results) {
        const category = browse.categories.find((item) => item.id === title.categoryId);
        if (!category) continue;
        frag.append(row(title.name, title.poster, () => {
          if (kind === "movies") playFile(title, `vod:${title.id}`);
          else { els.search.value = ""; void openSeries(category, title); }
        }));
      }
    }
  } else if (browse.library === "movies" && browse.level === "categories") {
    els.search.placeholder = "Search movies";
    els.title.textContent = "Movies";
    const categories = filtered(browse.categories.map((cat) => ({ ...cat, nameKey: cat.name.toLowerCase() })));
    count = categories.length;
    for (const cat of categories) frag.append(row(cat.name, undefined, () => void openMovieCategory(cat)));
  } else if (browse.library === "movies" && browse.level === "titles") {
    els.search.placeholder = "Search this category";
    els.title.textContent = browse.category.name;
    const titles = filtered(browse.titles);
    count = titles.length;
    if (!browse.titles.length) emptyNote = "No playable titles";
    for (const title of titles) {
      frag.append(row(title.name, title.poster, () => playFile(title, `vod:${title.id}`)));
    }
  } else if (browse.library === "shows" && browse.level === "categories") {
    els.search.placeholder = "Search shows";
    els.title.textContent = "TV Shows";
    const categories = filtered(browse.categories.map((cat) => ({ ...cat, nameKey: cat.name.toLowerCase() })));
    count = categories.length;
    for (const cat of categories) frag.append(row(cat.name, undefined, () => void openShowCategory(cat)));
  } else if (browse.library === "shows" && browse.level === "series") {
    els.search.placeholder = "Search shows";
    els.title.textContent = browse.category.name;
    const category = browse.category;
    const series = filtered(browse.series);
    count = series.length;
    if (!browse.series.length) emptyNote = "No shows in this category";
    for (const show of series) frag.append(row(show.name, show.poster, () => void openSeries(category, show)));
  } else if (browse.library === "shows" && browse.level === "episodes") {
    els.search.placeholder = "Search episodes";
    els.title.textContent = browse.show.name;
    const seasons = [...new Set(browse.episodes.map((episode) => episode.detail?.match(/^S(\d+)/)?.[1] || "0"))].sort((a, b) => Number(a) - Number(b));
    if (!seasons.includes(selectedSeason)) selectedSeason = seasons[0] || "";
    els.seasonPicker.replaceChildren(...seasons.map((season) => {
      const option = document.createElement("option");
      option.value = season;
      option.textContent = `Season ${Number(season)}`;
      return option;
    }));
    els.seasonPicker.value = selectedSeason;
    els.seasonPicker.hidden = seasons.length === 0;
    const episodes = filtered(browse.episodes.filter((episode) => (episode.detail?.match(/^S(\d+)/)?.[1] || "0") === selectedSeason));
    count = episodes.length;
    if (!browse.episodes.length) emptyNote = "No playable episodes";
    for (const episode of episodes) {
      frag.append(row(episode.name, episode.poster || browse.show.poster, () => playFile(episode, `ep:${episode.id}`)));
    }
  }
  if (emptyNote) {
    const note = document.createElement("li");
    note.className = "empty-note";
    note.textContent = emptyNote;
    frag.append(note);
  }
  els.channels.replaceChildren(frag);
  els.count.textContent = count ? String(count) : "";
  updateBack();
}

async function openMovieCategory(category: CatalogCategory): Promise<void> {
  const config = readXtream();
  if (!config) return;
  const gen = ++browseGen;
  setStatus("Loading titles…");
  els.title.textContent = category.name;
  try {
    const titles = await fetchVodTitles(config, category.id);
    if (gen !== browseGen) return;
    browse = { library: "movies", level: "titles", category, titles };
    renderBrowser();
    setStatus(titles.length ? `${titles.length} playable titles` : "No playable titles");
  } catch (err) {
    if (gen !== browseGen) return;
    setStatus(`Could not load movies: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function openShowCategory(category: CatalogCategory): Promise<void> {
  const config = readXtream();
  if (!config) return;
  const gen = ++browseGen;
  setStatus("Loading shows…");
  try {
    const series = await fetchSeriesTitles(config, category.id);
    if (gen !== browseGen) return;
    seriesCache.set(category.id, series);
    browse = { library: "shows", level: "series", category, series };
    renderBrowser();
    setStatus(series.length ? `${series.length} shows` : "No shows in this category");
  } catch (err) {
    if (gen !== browseGen) return;
    setStatus(`Could not load shows: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function openSeries(category: CatalogCategory, show: CatalogTitle): Promise<void> {
  const config = readXtream();
  if (!config) return;
  const gen = ++browseGen;
  setStatus("Loading episodes…");
  try {
    const episodes = await fetchSeriesEpisodes(config, show.id);
    if (gen !== browseGen) return;
    selectedSeason = "";
    browse = { library: "shows", level: "episodes", category, show, episodes };
    renderBrowser();
    setStatus(episodes.length ? `${episodes.length} playable episodes` : "No playable episodes");
  } catch (err) {
    if (gen !== browseGen) return;
    setStatus(`Could not load episodes: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function selectLibrary(next: Library): Promise<void> {
  if (next === library && (next === "live" || (browse.library === next && browse.level === "categories"))) {
    return;
  }
  browseGen++;
  catalogGeneration++;
  catalogTitles = null;
  catalogError = "";
  library = next;
  els.search.value = "";
  setXtreamChrome(true);
  if (!els.playerView.hidden) showList();
  if (next === "live") {
    browse = { library: "live" };
    els.search.placeholder = "Search channels";
    els.title.textContent = "Tesla IPTV";
    renderList("");
    updateBack();
    return;
  }
  const config = readXtream();
  if (!config) return;
  setStatus(next === "movies" ? "Loading movie categories…" : "Loading show categories…");
  try {
    const categories = next === "movies" ? await fetchVodCategories(config) : await fetchSeriesCategories(config);
    if (library !== next) return;
    if (next === "movies") movieCategories = categories;
    else showCategories = categories;
    browse = { library: next, level: "categories", categories };
    renderBrowser();
    setStatus(categories.length ? `${categories.length} categories` : "No categories");
    const generation = catalogGeneration;
    void loadCatalog(next, config, categories, () => next === "movies" ? fetchVodTitles(config) : fetchSeriesTitles(config), (titles) => {
      if (generation !== catalogGeneration) return;
      catalogTitles = titles;
      if (browse.library === next && browse.level === "categories" && els.search.value.trim()) renderBrowser();
    }).catch(() => {
      if (generation !== catalogGeneration) return;
      catalogError = "Could not load titles. Switch tabs to retry.";
      if (browse.library === next && browse.level === "categories" && els.search.value.trim()) renderBrowser();
    });
  } catch (err) {
    setStatus(`Could not load categories: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function popBrowse(): void {
  browseGen++;
  els.search.value = "";
  if (browse.library === "movies" && browse.level === "titles") {
    browse = { library: "movies", level: "categories", categories: movieCategories };
    renderBrowser();
    setStatus(movieCategories.length ? `${movieCategories.length} categories` : "");
    return;
  }
  if (browse.library === "shows" && browse.level === "episodes") {
    const category = browse.category;
    const series = seriesCache.get(category.id);
    if (!series?.length) {
      browse = { library: "shows", level: "categories", categories: showCategories };
      renderBrowser();
      return;
    }
    browse = { library: "shows", level: "series", category, series };
    renderBrowser();
    setStatus("");
    return;
  }
  if (browse.library === "shows" && browse.level === "series") {
    browse = { library: "shows", level: "categories", categories: showCategories };
    renderBrowser();
    setStatus(showCategories.length ? `${showCategories.length} categories` : "");
  }
}

function channelItem(ch: Channel): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "channel";
  li.dataset.id = ch.id;

  const logo = document.createElement("span");
  logo.className = "logo";
  const logoUrl = relayLogo(readRelayBase(localStorage), ch.logo);
  if (logoUrl) {
    const img = document.createElement("img");
    img.src = logoUrl;
    img.alt = "";
    img.loading = "lazy";
    img.onerror = () => {
      img.remove();
    };
    logo.append(img);
  }

  const wrap = document.createElement("span");
  wrap.className = "name-wrap";
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = ch.name;
  const epg = document.createElement("span");
  epg.className = "epg-line";
  const streamId = xtreamStreamId(ch.id);
  if (streamId) {
    li.dataset.streamId = streamId;
    const cached = epgCache.peek(streamId);
    epg.innerHTML = cached ? epgHtml(cached) : "";
    epg.hidden = !cached;
    epgObserver.observe(li);
  } else {
    epg.hidden = true;
  }
  wrap.append(name, epg);
  li.append(logo, wrap);
  li.addEventListener("click", () => showPlayer(ch));
  return li;
}

function epgHtml(programs: EpgProgram[], now = Date.now()): string {
  const pair = nowAndNext(programs, now);
  if (!pair.now && !pair.next) return "";
  const current = pair.now?.title ?? "Up next";
  const next = pair.next ? ` · <b>Next</b> ${escapeHtml(pair.next.title)}` : "";
  return `<b>Now</b> ${escapeHtml(current)}${next}`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char] || char));
}

const epgObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const streamId = (entry.target as HTMLElement).dataset.streamId;
    if (streamId) void ensureEpg(streamId);
  }
}, { root: null, rootMargin: "240px" });

function paintEpg(streamId: string, programs: EpgProgram[]): void {
  const html = epgHtml(programs);
  for (const node of document.querySelectorAll<HTMLElement>(`[data-stream-id="${streamId}"] .epg-line`)) {
    node.innerHTML = html;
    node.hidden = !html;
  }
  if (currentChannel && xtreamStreamId(currentChannel.id) === streamId) {
    els.playerEpg.innerHTML = html;
    els.playerEpg.hidden = !html;
  }
}

async function ensureEpg(streamId: string): Promise<void> {
  const config = readXtream();
  if (!config) return;
  const cached = epgCache.peek(streamId);
  if (cached) {
    paintEpg(streamId, cached);
    return;
  }
  try {
    const direct = xtreamApiUrl(config, "get_short_epg", { stream_id: streamId, limit: "6" });
    const relayBase = readRelayBase(localStorage);
    const programs = await epgCache.load(streamId, () => fetchShortEpg(direct, relayBase ? relayedUrl(relayBase, direct) : null));
    paintEpg(streamId, programs);
    if (guideOpen) renderGuide();
  } catch {
    // A missing guide should not block the channel list.
  }
}

function renderList(filter: string): void {
  const q = filter.trim().toLowerCase();
  const frag = document.createDocumentFragment();
  let matched = 0;
  let rendered = 0;
  const large = channels.length > LARGE_LIST;

  for (const [group, list] of groupByGroup(channels)) {
    const visible: Channel[] = [];
    for (const ch of list) {
      if (!q || (ch.nameKey ?? ch.name.toLowerCase()).includes(q)) visible.push(ch);
    }
    if (!visible.length) continue;
    matched += visible.length;
    // Keep counting so the badge can say "250 of N", but stop building DOM.
    if (q && rendered >= SEARCH_CAP) continue;

    // Searching shows matches (capped); otherwise honour the collapse state.
    const open = q ? true : !collapsedGroups.has(group);

    const header = document.createElement("li");
    header.className = "group" + (open ? "" : " is-collapsed");
    const chev = document.createElement("span");
    chev.className = "chev";
    const label = document.createElement("span");
    label.className = "group-label";
    label.textContent = group;
    const cnt = document.createElement("span");
    cnt.className = "group-count";
    cnt.textContent = String(visible.length);
    header.append(chev, label, cnt);
    header.addEventListener("click", () => {
      if (q) return; // no toggling while a search filter is active
      if (collapsedGroups.has(group)) collapsedGroups.delete(group);
      else collapsedGroups.add(group);
      renderList(els.search.value);
    });
    frag.append(header);

    if (!open) continue;

    const page = groupPage.get(group) ?? GROUP_PAGE;
    const rowLimit = q ? visible.length : large ? page : visible.length;
    const rows = rowLimit >= visible.length ? visible : visible.slice(0, rowLimit);
    for (const ch of rows) {
      if (q && rendered >= SEARCH_CAP) break;
      frag.append(channelItem(ch));
      rendered++;
    }
    if (!q && rows.length < visible.length) {
      const more = document.createElement("li");
      more.className = "more";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn";
      const left = visible.length - rows.length;
      btn.textContent = `Show more (${left} left)`;
      btn.addEventListener("click", () => {
        groupPage.set(group, (groupPage.get(group) ?? GROUP_PAGE) + GROUP_PAGE);
        renderList(els.search.value);
      });
      more.append(btn);
      frag.append(more);
    }
  }

  els.channels.replaceChildren(frag);
  if (!matched) els.count.textContent = "";
  else if (q && rendered < matched) els.count.textContent = `${rendered} of ${matched}`;
  else els.count.textContent = `${matched} ch`;
}

function channelSubLabel(ch: Channel): string {
  return ch.group && ch.group !== "General" ? ch.group : "live";
}

function applyLegacyMode(): void {
  const saved = (localStorage.getItem(LS_MODE) as "video" | "canvas" | null) ?? "canvas";
  els.canvasMode.checked = saved === "canvas";
  player.setMode(saved === "canvas" ? "canvas" : "video");
}

function setWasmUi(enabled: boolean): void {
  wasmActive = enabled;
  els.wasmMode.checked = enabled;
  els.wasmCanvas.classList.toggle("active", enabled);
  els.stage.classList.toggle("wasm-active", enabled);
  els.canvasMode.disabled = enabled;
  els.mute.disabled = false;
}

function errorMessage(detail: unknown): string {
  if (!detail || typeof detail !== "object") return "stream failed";
  const record = detail as { message?: string; details?: string; error?: { message?: string } };
  const message = record.message || record.error?.message || "";
  if (message && !message.includes("://")) return message;
  if (record.details) return String(record.details);
  return "stream failed";
}

function markMedia(): void {
  mediaStarted = true;
  window.clearTimeout(stallTimer);
}

function setRelayTag(on: boolean): void {
  els.relayTag.hidden = !on;
}

function setCodecTag(text: string): void {
  els.codecTag.textContent = text;
  els.codecTag.hidden = !text;
}

/** Direct URL first. A fatal error or 8s with no media retries once through the relay. */
function startChannel(ch: Channel, forceRelay = false): void {
  const gen = ++playGen;
  window.clearTimeout(stallTimer);
  mediaStarted = false;
  playingFile = null;
  setSeekVisible(false);
  setCodecTag("");

  const base = readRelayBase(localStorage);
  const viaRelay = !!base && (forceRelay || relayNeeded(sessionStorage, ch.url));
  const url = viaRelay ? relayedUrl(base, ch.url) : ch.url;
  setRelayTag(viaRelay);
  els.channelSub.textContent = channelSubLabel(ch);

  const fail = (message: string): void => {
    if (gen !== playGen) return;
    if (!viaRelay && base) {
      rememberRelay(sessionStorage, ch.url);
      els.channelSub.textContent = "Retrying via relay…";
      startChannel(ch, true);
      return;
    }
    setStatus(`Playback error: ${message}`);
    if (wasmActive) els.channelSub.textContent = `WASM error · ${message}`;
  };
  onPlaybackFailure = fail;

  const useWasm = localStorage.getItem(LS_WASM) === "1";
  if (useWasm) {
    wasmPlayer.setMuted(player.muted);
    player.stop();
    setWasmUi(true);
    els.channelSub.textContent = viaRelay ? "WASM beta · via relay" : "WASM beta · starting…";
    updateMuteUI();
    void wasmPlayer.load(url).catch((err) => {
      if (gen !== playGen) return;
      fail(err instanceof Error ? err.message : String(err));
    });
  } else {
    wasmPlayer.stop();
    setWasmUi(false);
    applyLegacyMode();
    player.load(url);
    updateMuteUI();
  }

  if (!viaRelay && base) {
    stallTimer = window.setTimeout(() => {
      if (gen !== playGen || mediaStarted) return;
      rememberRelay(sessionStorage, ch.url);
      els.channelSub.textContent = "No media yet · trying relay…";
      startChannel(ch, true);
    }, RELAY_STALL_MS);
  }
}

function playFile(title: CatalogTitle, progressId: string): void {
  const base = readRelayBase(localStorage);
  if (!base) {
    setStatus("Set a stream relay in Settings to play movies and episodes.");
    return;
  }
  if (!title.url) return;
  const gen = ++playGen;
  window.clearTimeout(stallTimer);
  mediaStarted = false;
  currentChannel = null;
  playingFile = { id: progressId };
  const resume = readProgress(localStorage, progressId);
  const url = relayedUrl(base, title.url);
  currentMovieUrl = url;
  const nativeFile = browserNativeExtension(title.extension);
  const wasmPreferred = localStorage.getItem(LS_WASM) === "1";
  const useWasm = wasmPreferred || !nativeFile;
  setRelayTag(true);
  setSeekVisible(true);
  setCodecTag(title.extension ? title.extension.toUpperCase() : "");
  els.title.textContent = title.name;
  els.channelName.textContent = title.name;
  els.channelSub.textContent = title.detail || (nativeFile ? "movie" : `${title.extension.toUpperCase()} · WASM`);
  els.listView.hidden = true;
  els.playerView.hidden = false;
  updateBack();
  if (!nativeFile && !wasmPreferred) {
    setStatus(`${title.extension.toUpperCase()} does not play in the browser video element. Using the WASM player.`);
  }

  const fail = (message: string): void => {
    if (gen !== playGen) return;
    setStatus(`Playback error: ${message}`);
    if (wasmActive) els.channelSub.textContent = `WASM error · ${message}`;
  };
  onPlaybackFailure = fail;

  if (useWasm) {
    wasmPlayer.setMuted(player.muted);
    player.stop();
    setWasmUi(true);
    els.channelSub.textContent = nativeFile ? "WASM · via relay" : `${title.extension.toUpperCase()} · WASM · via relay`;
    updateMuteUI();
    void wasmPlayer.loadMp4(url, resume).catch((err) => {
      if (gen !== playGen) return;
      fail(err instanceof Error ? err.message : String(err));
    });
  } else {
    wasmPlayer.stop();
    setWasmUi(false);
    applyLegacyMode();
    player.loadFile(url, resume);
    updateMuteUI();
  }
  updatePlayUI();
}

function showPlayer(ch: Channel): void {
  currentChannel = ch;
  els.title.textContent = ch.name;
  els.channelName.textContent = ch.name;
  const streamId = xtreamStreamId(ch.id);
  const cached = streamId ? epgCache.peek(streamId) : null;
  els.playerEpg.innerHTML = cached ? epgHtml(cached) : "";
  els.playerEpg.hidden = !cached;
  if (streamId) void ensureEpg(streamId);
  els.listView.hidden = true;
  els.playerView.hidden = false;
  els.back.hidden = false;
  startChannel(ch);
  updatePlayUI();
}

function guideChannels(): Channel[] {
  const query = els.search.value.trim().toLowerCase();
  return channels.filter((channel) => {
    if (!xtreamStreamId(channel.id)) return false;
    if (guideCategory !== "All" && (channel.group || "General") !== guideCategory) return false;
    if (query && !(channel.nameKey ?? channel.name.toLowerCase()).includes(query)) return false;
    return true;
  });
}

function timelineStart(now = Date.now()): number {
  return Math.floor(now / GUIDE_HALF) * GUIDE_HALF - GUIDE_HALF;
}

function openGuide(): void {
  guideOpen = true;
  library = "live";
  browse = { library: "live" };
  if (!els.playerView.hidden) showList();
  guideOpen = true;
  els.listView.hidden = false;
  els.channels.hidden = true;
  els.status.hidden = true;
  els.guideView.hidden = false;
  els.title.textContent = "Guide";
  els.search.placeholder = "Search channels";
  for (const tab of els.mediaTabs.querySelectorAll<HTMLButtonElement>(".tab")) {
    tab.classList.toggle("is-on", tab.dataset.library === "guide");
  }
  renderGuideSegments();
  renderGuide();
  requestAnimationFrame(() => snapGuideToNow());
  window.clearInterval(guideTimer);
  guideTimer = window.setInterval(() => {
    const now = Date.now();
    const ids = new Set<string>();
    if (guideOpen) {
      for (const channel of visibleGuideChannels()) {
        const streamId = xtreamStreamId(channel.id);
        if (streamId) ids.add(streamId);
      }
    }
    for (const node of document.querySelectorAll<HTMLElement>(".channel[data-stream-id]")) {
      const box = node.getBoundingClientRect();
      if (box.bottom > 0 && box.top < window.innerHeight && node.dataset.streamId) ids.add(node.dataset.streamId);
    }
    for (const streamId of ids) {
      if (epgCache.peek(streamId, now) === null) void ensureEpg(streamId);
    }
    if (guideOpen) renderGuide();
  }, 20000);
}

function closeGuide(): void {
  guideOpen = false;
  els.guideView.hidden = true;
  els.channels.hidden = false;
  els.status.hidden = false;
  closeEpgSheet();
}

function renderGuideSegments(): void {
  const groups = ["All"];
  for (const channel of channels) {
    const group = channel.group || "General";
    if (!groups.includes(group)) groups.push(group);
  }
  els.guideSegments.replaceChildren();
  for (const group of groups) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "segment" + (group === guideCategory ? " is-on" : "");
    button.textContent = group;
    button.addEventListener("click", () => {
      guideCategory = group;
      renderGuideSegments();
      renderGuide();
      snapGuideToNow();
    });
    els.guideSegments.append(button);
  }
}

function visibleGuideChannels(): Channel[] {
  const rows = guideChannels();
  const start = Math.max(0, Math.floor(els.guideScroll.scrollTop / GUIDE_ROW) - 2);
  return rows.slice(start, start + 16);
}

function renderGuide(): void {
  const rows = guideChannels();
  const startMs = timelineStart();
  const slots = GUIDE_SPAN / GUIDE_HALF;
  const width = GUIDE_LANE + slots * GUIDE_SLOT;
  const canvas = els.guideCanvas;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${42 + rows.length * GUIDE_ROW}px`;
  const head = document.createElement("div");
  head.className = "guide-head";
  const corner = document.createElement("div");
  corner.className = "guide-time";
  corner.textContent = "Channels";
  head.append(corner);
  for (let i = 0; i < slots; i++) {
    const cell = document.createElement("div");
    cell.className = "guide-slot";
    cell.textContent = formatEpgRange(startMs + i * GUIDE_HALF, startMs + i * GUIDE_HALF, undefined).split(" – ")[0];
    head.append(cell);
  }
  const first = Math.max(0, Math.floor(els.guideScroll.scrollTop / GUIDE_ROW) - 1);
  const last = Math.min(rows.length, first + 14);
  const body = document.createElement("div");
  for (let index = first; index < last; index++) {
    body.append(guideRow(rows[index], index, startMs, width));
    const streamId = xtreamStreamId(rows[index].id);
    if (streamId) void ensureEpg(streamId);
  }
  const line = document.createElement("div");
  line.id = "guide-nowline";
  line.style.left = `${GUIDE_LANE + ((Date.now() - startMs) / GUIDE_HALF) * GUIDE_SLOT}px`;
  canvas.replaceChildren(head, body, line);
}

function guideRow(channel: Channel, index: number, startMs: number, width: number): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "guide-row";
  row.style.position = "absolute";
  row.style.top = `${42 + index * GUIDE_ROW}px`;
  row.style.left = "0";
  row.style.width = `${width}px`;
  const streamId = xtreamStreamId(channel.id) || "";
  row.dataset.streamId = streamId;
  const lane = document.createElement("div");
  lane.className = "guide-lane";
  const logo = document.createElement("span");
  logo.className = "logo";
  const src = relayLogo(readRelayBase(localStorage), channel.logo);
  if (src) {
    const img = document.createElement("img");
    img.src = src;
    img.alt = "";
    img.onerror = () => img.remove();
    logo.append(img);
  }
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = channel.name;
  lane.append(logo, name);
  lane.addEventListener("click", () => showPlayer(channel));
  const programs = document.createElement("div");
  programs.className = "guide-programs";
  const cached = streamId ? epgCache.peek(streamId) : null;
  const now = Date.now();
  if (!cached) {
    const waiting = document.createElement("div");
    waiting.className = "program";
    waiting.style.left = "8px";
    waiting.style.width = "180px";
    waiting.textContent = "Loading…";
    programs.append(waiting);
  } else {
    for (const program of cached) {
      if (program.end <= startMs || program.start >= startMs + GUIDE_SPAN) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "program" + (program.start <= now && now < program.end ? " is-now" : "");
      const left = ((Math.max(program.start, startMs) - startMs) / GUIDE_HALF) * GUIDE_SLOT;
      const right = ((Math.min(program.end, startMs + GUIDE_SPAN) - startMs) / GUIDE_HALF) * GUIDE_SLOT;
      button.style.left = `${left + 4}px`;
      button.style.width = `${Math.max(88, right - left - 8)}px`;
      const title = document.createElement("span");
      title.textContent = program.title;
      const when = document.createElement("small");
      when.textContent = formatEpgRange(program.start, program.end);
      button.append(title, when);
      if (program.start <= now && now < program.end) {
        const bar = document.createElement("div");
        bar.className = "bar";
        const fill = document.createElement("span");
        fill.style.width = `${Math.min(100, ((now - program.start) / (program.end - program.start)) * 100)}%`;
        bar.append(fill);
        button.append(bar);
      }
      button.addEventListener("click", () => openEpgSheet(channel, program));
      programs.append(button);
    }
  }
  row.append(lane, programs);
  return row;
}

function snapGuideToNow(): void {
  const startMs = timelineStart();
  const lineLeft = GUIDE_LANE + ((Date.now() - startMs) / GUIDE_HALF) * GUIDE_SLOT;
  els.guideScroll.scrollLeft = Math.max(0, lineLeft - GUIDE_LANE - 28);
}

function openEpgSheet(channel: Channel, program: EpgProgram): void {
  els.epgKicker.textContent = channel.name;
  els.epgTitle.textContent = program.title;
  els.epgTime.textContent = formatEpgRange(program.start, program.end);
  els.epgDesc.textContent = program.description || "No description.";
  els.epgWatch.onclick = () => {
    closeEpgSheet();
    showPlayer(channel);
  };
  els.epgSheet.hidden = false;
}

function closeEpgSheet(): void {
  els.epgSheet.hidden = true;
}

let guideScrollQueued = false;
function onGuideScroll(): void {
  if (guideScrollQueued) return;
  guideScrollQueued = true;
  requestAnimationFrame(() => {
    guideScrollQueued = false;
    if (guideOpen) renderGuide();
  });
}

function showList(): void {
  savePlayingProgress();
  playGen++;
  window.clearTimeout(stallTimer);
  setRelayTag(false);
  setSeekVisible(false);
  setCodecTag("");
  playingFile = null;
  player.stop();
  wasmPlayer.stop();
  currentChannel = null;
  setWasmUi(false);
  els.playerView.hidden = true;
  els.listView.hidden = false;
  if (guideOpen) {
    els.channels.hidden = true;
    els.status.hidden = true;
    els.guideView.hidden = false;
    els.title.textContent = "Guide";
    updateBack();
    return;
  }
  if (library === "live") {
    els.title.textContent = "Tesla IPTV";
    els.search.placeholder = "Search channels";
  } else {
    renderBrowser();
  }
  updateBack();
}

const ICON_PLAY = "M8 5v14l11-7z";
const ICON_PAUSE = "M6 5h4v14H6zM14 5h4v14h-4z";

function updatePlayUI(): void {
  const paused = wasmActive ? wasmPlayer.paused : player.paused;
  els.playPath.setAttribute("d", paused ? ICON_PLAY : ICON_PAUSE);
  els.bigPlay.hidden = !paused;
}

function updateMuteUI(): void {
  const muted = wasmActive ? wasmPlayer.muted : player.muted;
  els.muteWaves.style.opacity = muted ? "0" : "1";
}

// --- wiring ---
els.search.addEventListener("input", () => {
  if (guideOpen) {
    renderGuide();
    return;
  }
  if (library === "live") renderList(els.search.value);
  else {
    window.clearTimeout(searchTimer);
    if (!els.search.value.trim()) renderBrowser();
    else searchTimer = window.setTimeout(() => renderBrowser(), 200);
  }
});

els.mediaTabs.addEventListener("click", (event) => {
  const tab = (event.target as HTMLElement).closest<HTMLButtonElement>(".tab");
  const next = tab?.dataset.library;
  if (next === "guide") {
    openGuide();
    return;
  }
  if (next === "live" || next === "movies" || next === "shows") {
    closeGuide();
    void selectLibrary(next);
  }
});
els.guideNow.addEventListener("click", snapGuideToNow);
els.guideScroll.addEventListener("scroll", onGuideScroll, { passive: true });
els.epgBackdrop.addEventListener("click", closeEpgSheet);

els.back.addEventListener("click", () => {
  if (!els.playerView.hidden) {
    showList();
    return;
  }
  popBrowse();
});

els.bigPlay.addEventListener("click", () => {
  if (wasmActive) wasmPlayer.play();
  else player.play();
  updatePlayUI();
});

els.play.addEventListener("click", () => {
  if (wasmActive) wasmPlayer.toggle();
  else player.toggle();
  updatePlayUI();
});

els.canvasMode.addEventListener("change", () => {
  if (wasmActive) return;
  const mode = els.canvasMode.checked ? "canvas" : "video";
  player.setMode(mode);
  localStorage.setItem(LS_MODE, mode);
});

els.wasmMode.addEventListener("change", () => {
  const enabled = els.wasmMode.checked;
  localStorage.setItem(LS_WASM, enabled ? "1" : "0");
  if (!currentChannel) {
    setWasmUi(enabled);
    return;
  }
  startChannel(currentChannel);
  updatePlayUI();
});

els.mute.addEventListener("click", () => {
  if (wasmActive) wasmPlayer.setMuted(!wasmPlayer.muted);
  else player.setMuted(!player.muted);
  updateMuteUI();
});

els.fullscreen.addEventListener("click", () => {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void els.stage.requestFullscreen().catch(() => {});
});

function bindVideoEvents(video: HTMLVideoElement): void {
  video.addEventListener("play", updatePlayUI);
  video.addEventListener("loadedmetadata", () => {
    if (!playingFile || wasmActive) return;
    paintSeek(video.currentTime, video.duration);
  });
  video.addEventListener("timeupdate", () => {
    if (!playingFile || wasmActive) return;
    paintSeek(video.currentTime, video.duration);
    const now = performance.now();
    if (now - lastProgressSave > 5000) {
      lastProgressSave = now;
      savePlayingProgress();
    }
  });
  video.addEventListener("playing", markMedia);
  video.addEventListener("loadeddata", () => {
    if (video.videoWidth > 0 || video.readyState >= 2) markMedia();
  });
  video.addEventListener("pause", updatePlayUI);
  video.addEventListener("volumechange", updateMuteUI);

}

window.addEventListener("player:error", (e) => {
  const detail = (e as CustomEvent).detail;
  onPlaybackFailure(errorMessage(detail));
});

window.addEventListener("wasm:codec", (event) => {
  const detail = (event as CustomEvent).detail as { label?: string } | undefined;
  if (detail?.label) setCodecTag(detail.label);
});
window.addEventListener("wasm:media", markMedia);
window.addEventListener("wasm:progress", (event) => {
  if (!playingFile || !wasmActive) return;
  const detail = (event as CustomEvent).detail as { current?: number; duration?: number } | undefined;
  const current = detail?.current ?? 0;
  const duration = detail?.duration ?? 0;
  paintSeek(current, duration);
  const now = performance.now();
  if (now - lastProgressSave > 5000) {
    lastProgressSave = now;
    savePlayingProgress();
  }
});

els.seek.addEventListener("pointerdown", () => {
  scrubbing = true;
});
els.seek.addEventListener("pointerup", () => {
  scrubbing = false;
});
els.seek.addEventListener("change", () => {
  scrubbing = false;
  const duration = wasmActive ? wasmPlayer.duration : els.video.duration;
  if (!Number.isFinite(duration) || duration <= 0) return;
  const target = (Number(els.seek.value) / 1000) * duration;
  if (wasmActive) wasmPlayer.seek(target);
  else els.video.currentTime = target;
  paintSeek(target, duration);
  savePlayingProgress();
});

const decoderChoice = $<HTMLSelectElement>("#decoder-choice");
const decoderStats = $<HTMLElement>("#decoder-stats");
const statsToggle = $<HTMLButtonElement>("#stats-toggle");
document.querySelector("#sound-test")!.addEventListener("click", () => { if (wasmActive) wasmPlayer.soundTest(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden && wasmActive && !wasmPlayer.paused) wasmPlayer.enableSound(); });
const enableSound = $<HTMLButtonElement>("#enable-sound");
let decoderStatsText = "";
enableSound.addEventListener("click", () => wasmPlayer.enableSound());
window.setInterval(() => {
  const info = wasmPlayer.audioInfo;
  enableSound.hidden = !wasmActive || !info.needsGesture;
  if (wasmActive) decoderStats.textContent = `${decoderStatsText} · audio ${info.codec} ${info.channels}ch · ${info.path} · ${(info.buffered / 1000).toFixed(1)}s buffered · ${info.underruns} underruns · AudioContext ${info.state}${info.sampleRate ? ` ${info.sampleRate} Hz` : ""}`;
}, 250);
decoderChoice.value = localStorage.getItem("tesla-iptv.decoder") || "auto";
decoderChoice.addEventListener("change", () => {
  localStorage.setItem("tesla-iptv.decoder", decoderChoice.value);
  if (wasmActive && playingFile && currentMovieUrl) {
    const position = wasmPlayer.currentTime;
    void wasmPlayer.loadMp4(currentMovieUrl, position).catch(error => {
      els.channelSub.textContent = `WASM error · ${error instanceof Error ? error.message : String(error)}`;
    });
  }
});
function updateStatsVisibility(): void {
  const enabled = localStorage.getItem("tesla-iptv.stats") === "1";
  decoderStats.hidden = !enabled;
  statsToggle.setAttribute("aria-pressed", String(enabled));
}
statsToggle.addEventListener("click", () => {
  localStorage.setItem("tesla-iptv.stats", decoderStats.hidden ? "1" : "0");
  updateStatsVisibility();
});
updateStatsVisibility();

window.addEventListener("wasm:status", (e) => {
  const detail = (e as CustomEvent).detail as { message?: string; frames?: number; decoder?: string; displayFps?: number; droppedFrames?: number; avOffsetMs?: number | null; queueDepth?: number } | undefined;
  if (detail?.decoder) decoderStatsText = `${detail.decoder} · ${(detail.displayFps ?? 0).toFixed(1)} fps · ${detail.droppedFrames ?? 0} dropped · A/V ${detail.avOffsetMs == null ? "—" : `${detail.avOffsetMs.toFixed(0)} ms`} · queue ${detail.queueDepth ?? 0}`;
  if (detail && typeof detail.frames === "number" && detail.frames > 0) markMedia();
  if (!wasmActive) return;
  if (detail?.message) els.channelSub.textContent = detail.message;
});

// --- settings sheet ---
function setSheetError(msg: string): void {
  els.sheetError.hidden = !msg;
  els.sheetError.textContent = msg;
}

function readXtream(): XtreamConfig | null {
  const raw = localStorage.getItem(LS_XTREAM);
  if (!raw) return null;
  try {
    return parseXtreamConfig(JSON.parse(raw));
  } catch {
    return null;
  }
}

function persistRelay(): void {
  writeRelayBase(localStorage, els.relayUrl.value);
  renderList(els.search.value);
}

function openSheet(): void {
  els.m3uUrl.value = localStorage.getItem(LS_M3U) ?? "";
  const saved = readXtream();
  els.xtreamServer.value = saved?.server ?? "";
  els.xtreamUser.value = saved?.username ?? "";
  els.xtreamPass.value = saved?.password ?? "";
  els.relayUrl.value = readRelayBase(localStorage);
  setSheetError("");
  els.sheet.hidden = false;
  els.m3uUrl.focus();
}

function closeSheet(): void {
  els.sheet.hidden = true;
}

els.relayUrl.addEventListener("change", persistRelay);
els.settings.addEventListener("click", openSheet);
els.sheetCancel.addEventListener("click", closeSheet);
els.m3uUrl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    els.sheetApply.click();
  }
});
els.sheetApply.addEventListener("click", () => {
  const url = els.m3uUrl.value.trim();
  if (!url) {
    setSheetError("Paste a playlist URL to load it.");
    return;
  }
  localStorage.setItem(LS_M3U, url);
  localStorage.setItem(LS_SOURCE, "m3u");
  setSheetError("");
  closeSheet();
  loadChannels(url);
});

function xtreamFromForm(): XtreamConfig | null {
  const server = els.xtreamServer.value.trim();
  const username = els.xtreamUser.value.trim();
  const password = els.xtreamPass.value;
  if (!server || !username || !password) {
    setSheetError("Enter the Xtream server, username, and password.");
    return null;
  }
  const config = parseXtreamConfig({ server, username, password });
  if (!config) {
    setSheetError("Server must be an http(s) host, like http://example.com:8080.");
    return null;
  }
  setSheetError("");
  return config;
}

els.genXtream.addEventListener("click", () => {
  const config = xtreamFromForm();
  if (!config) {
    els.setupResult.hidden = true;
    return;
  }
  els.setupLink.value = `${location.origin}${import.meta.env.BASE_URL}#xtream=${encodeXtreamToken(config)}`;
  els.setupResult.hidden = false;
});

els.xtreamLoad.addEventListener("click", () => {
  const config = xtreamFromForm();
  if (!config) return;
  localStorage.setItem(LS_XTREAM, JSON.stringify(config));
  localStorage.setItem(LS_SOURCE, "xtream");
  closeSheet();
  loadXtream(config);
});

els.xtreamPass.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    els.xtreamLoad.click();
  }
});
els.sheet.addEventListener("click", (e) => {
  if (e.target === els.sheet) closeSheet();
});

// --- wiring: one-time setup link ---
/** Consume a #setup=<b64url(m3u-url)> hash: wire the playlist into localStorage. */
function applySetupHash(): boolean {
  const m = location.hash.match(/^#setup=(.+)$/);
  if (!m) return false;
  const url = base64urlDecode(m[1]);
  if (!url || !/^https?:\/\//i.test(url)) return false;
  localStorage.setItem(LS_M3U, url);
  localStorage.setItem(LS_SOURCE, "m3u");
  history.replaceState(null, "", location.pathname + location.search);
  return true;
}

/** Consume #xtream=<b64url(encodeURIComponent(JSON))> and store the panel config. */
function applyXtreamHash(): boolean {
  const m = location.hash.match(/^#xtream=(.+)$/);
  if (!m) return false;
  const config = decodeXtreamToken(m[1]);
  if (!config) return false;
  localStorage.setItem(LS_XTREAM, JSON.stringify(config));
  localStorage.setItem(LS_SOURCE, "xtream");
  history.replaceState(null, "", location.pathname + location.search);
  return true;
}

function buildSetupLink(m3uUrl: string): string {
  return `${location.origin}${import.meta.env.BASE_URL}#setup=${base64urlEncode(m3uUrl)}`;
}

els.genSetup.addEventListener("click", () => {
  const url = els.m3uUrl.value.trim();
  els.setupLink.value = url ? buildSetupLink(url) : "";
  els.setupResult.hidden = !url;
});

els.copySetup.addEventListener("click", () => {
  void navigator.clipboard.writeText(els.setupLink.value).catch(() => {
    els.setupLink.select();
  });
});

// Opening a wiring link while the app is already loaded only changes the hash.
window.addEventListener("hashchange", () => {
  if (location.hash.startsWith("#xtream=") && applyXtreamHash()) {
    const config = readXtream();
    if (config) loadXtream(config, "(wired from Xtream link)");
  } else if (location.hash.startsWith("#setup=") && applySetupHash()) {
    loadChannels(localStorage.getItem(LS_M3U) ?? DEFAULT_M3U, "(wired from setup link)");
  }
});

// --- init ---
const xtreamWired = applyXtreamHash();
const m3uWired = !xtreamWired && applySetupHash();
const storedSource = localStorage.getItem(LS_SOURCE);
const useXtream = xtreamWired || (!m3uWired && (storedSource === "xtream" || (storedSource !== "m3u" && !!readXtream())));
if (useXtream) {
  const config = readXtream();
  if (config) loadXtream(config, xtreamWired ? "(wired from Xtream link)" : "");
  else loadChannels(localStorage.getItem(LS_M3U) ?? DEFAULT_M3U, "");
} else {
  const initialUrl = localStorage.getItem(LS_M3U) ?? DEFAULT_M3U;
  loadChannels(initialUrl, m3uWired ? "(wired from setup link)" : "");
}

els.seasonPicker.addEventListener("change", () => {
  selectedSeason = els.seasonPicker.value;
  renderBrowser();
});
