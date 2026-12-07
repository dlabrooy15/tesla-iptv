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
  parseXtreamConfig,
  readProgress,
  writeProgress,
  type CatalogCategory,
  type CatalogTitle,
  type Channel,
  type XtreamConfig,
} from "./iptv";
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
  channels: $<HTMLOListElement>("#channels"),
  seekRow: $<HTMLElement>("#seek-row"),
  seek: $<HTMLInputElement>("#seek"),
  seekNow: $<HTMLElement>("#seek-now"),
  seekEnd: $<HTMLElement>("#seek-end"),
  status: $<HTMLElement>("#status"),
  count: $<HTMLElement>("#count"),
  video: $<HTMLVideoElement>("#video"),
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

const player = new Player(els.video, els.canvas);
const wasmPlayer = new WasmHlsPlayer(els.wasmCanvas);
let playGen = 0;
let stallTimer = 0;
let mediaStarted = false;
let onPlaybackFailure: (message: string) => void = (message) => {
  setStatus(`Playback error: ${message}`);
};
let wasmActive = false;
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
let movieCategories: CatalogCategory[] = [];
let showCategories: CatalogCategory[] = [];
const seriesCache = new Map<string, CatalogTitle[]>();
let browseGen = 0;
let playingFile: { id: string } | null = null;
let scrubbing = false;
let lastProgressSave = 0;
const collapsedGroups = new Set<string>();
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
  if (browse.library === "movies" && browse.level === "categories") {
    els.search.placeholder = "Search categories";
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
    els.search.placeholder = "Search categories";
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
    const episodes = filtered(browse.episodes);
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
    const series = seriesCache.get(category.id) || [];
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

  const name = document.createElement("span");
  name.className = "name";
  name.textContent = ch.name;

  li.append(logo, name);
  li.addEventListener("click", () => showPlayer(ch));
  return li;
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
  els.listView.hidden = true;
  els.playerView.hidden = false;
  els.back.hidden = false;
  startChannel(ch);
  updatePlayUI();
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
  if (library === "live") renderList(els.search.value);
  else renderBrowser();
});

els.mediaTabs.addEventListener("click", (event) => {
  const tab = (event.target as HTMLElement).closest<HTMLButtonElement>(".tab");
  const next = tab?.dataset.library;
  if (next === "live" || next === "movies" || next === "shows") void selectLibrary(next);
});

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

els.video.addEventListener("play", updatePlayUI);
els.video.addEventListener("loadedmetadata", () => {
  if (!playingFile || wasmActive) return;
  paintSeek(els.video.currentTime, els.video.duration);
});
els.video.addEventListener("timeupdate", () => {
  if (!playingFile || wasmActive) return;
  paintSeek(els.video.currentTime, els.video.duration);
  const now = performance.now();
  if (now - lastProgressSave > 5000) {
    lastProgressSave = now;
    savePlayingProgress();
  }
});
els.video.addEventListener("playing", markMedia);
els.video.addEventListener("loadeddata", () => {
  if (els.video.videoWidth > 0 || els.video.readyState >= 2) markMedia();
});
els.video.addEventListener("pause", updatePlayUI);
els.video.addEventListener("volumechange", updateMuteUI);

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

window.addEventListener("wasm:status", (e) => {
  const detail = (e as CustomEvent).detail as { message?: string; frames?: number } | undefined;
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
