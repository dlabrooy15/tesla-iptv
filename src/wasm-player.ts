import { relayBaseOf, resolveMediaUrl } from "./relay";

declare global {
  interface Window {
    LibAV?: {
      base?: string;
      LibAV?: (opts?: Record<string, unknown>) => Promise<any>;
    };
  }
}

let libavLoader: Promise<void> | null = null;

function loadLibAV(): Promise<void> {
  if (window.LibAV?.LibAV) return Promise.resolve();
  if (libavLoader) return libavLoader;

  // Vendored in public/libav-h264/ so Vite copies it into dist/. The Actions
  // workflow used to compile these and copy them only onto gh-pages.
  const base = `${location.origin}${import.meta.env.BASE_URL}libav-h264`;
  window.LibAV = { base };
  libavLoader = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = `${base}/libav-6.10.9.0-vod.js`;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Could not load libav.js H.264 runtime"));
    document.head.append(script);
  });
  return libavLoader;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function nextAnimationFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

function emitStatus(detail: Record<string, unknown>): void {
  window.dispatchEvent(new CustomEvent("wasm:status", { detail }));
}

type HlsProbe = {
  url: string;
  kind: "master" | "media" | "unknown";
  status: number;
  contentType: string;
  text: string;
  variants: Array<{ url: string; bandwidth: number; codecs: string; width: number; height: number }>;
};

type MediaSegment = {
  url: string;
  duration: number;
  sequence: number;
  key: string;
};

async function probePlaylist(url: string, signal?: AbortSignal): Promise<HlsProbe> {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`playlist HTTP ${response.status}`);

  const text = await response.text();
  const contentType = response.headers.get("content-type") || "";
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const variants: HlsProbe["variants"] = [];

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = lines[i].slice("#EXT-X-STREAM-INF:".length);
    const bandwidth = Number(attrs.match(/(?:^|,)BANDWIDTH=(\d+)/)?.[1] || 0);
    const codecs = attrs.match(/(?:^|,)CODECS="([^"]*)"/)?.[1] || "";
    const resolution = attrs.match(/(?:^|,)RESOLUTION=(\d+)x(\d+)/i);
    const width = Number(resolution?.[1] || 0);
    const height = Number(resolution?.[2] || 0);
    const uri = lines.slice(i + 1).find((line) => !line.startsWith("#"));
    if (uri) {
      variants.push({
        url: resolveMediaUrl(url, response.url || url, uri),
        bandwidth,
        codecs,
        width,
        height,
      });
    }
  }

  const kind: HlsProbe["kind"] = variants.length
    ? "master"
    : lines.some((line) => line.startsWith("#EXTINF") || line.startsWith("#EXT-X-TARGETDURATION"))
      ? "media"
      : "unknown";

  return {
    // Keep polling the relay URL. response.url can be the upstream HTTP address.
    url: relayBaseOf(url) ? url : (response.url || url),
    kind,
    status: response.status,
    contentType,
    text,
    variants,
  };
}

async function resolveH264MediaPlaylist(
  url: string,
  signal?: AbortSignal,
): Promise<{ probe: HlsProbe; diagnostic: string }> {
  let current = url;
  const trail: string[] = [];

  for (let depth = 0; depth < 3; depth++) {
    const probe = await probePlaylist(current, signal);
    trail.push(
      `${probe.kind} HTTP ${probe.status}${probe.contentType ? ` ${probe.contentType.split(";")[0]}` : ""}`,
    );

    if (probe.kind !== "master") return { probe, diagnostic: trail.join(" → ") };

    const explicitlyH264 = probe.variants.filter((variant) =>
      /(?:^|,)(?:avc1|avc3)\./i.test(variant.codecs),
    );
    const candidates = explicitlyH264.length ? explicitlyH264 : probe.variants;

    // The original WASM proof intentionally picked the lowest-bandwidth rung,
    // which is why many channels appeared as 234p/360p even when their HLS
    // master advertised HD. For the real player, prefer the best H.264 rendition
    // up through 1080p. (A later UI can make this user-selectable.)
    const atOrBelow1080 = candidates.filter((variant) => !variant.height || variant.height <= 1080);
    const qualityPool = atOrBelow1080.length ? atOrBelow1080 : candidates;
    qualityPool.sort((a, b) => {
      if (a.height !== b.height) return b.height - a.height;
      if (a.width !== b.width) return b.width - a.width;
      return (b.bandwidth || 0) - (a.bandwidth || 0);
    });

    const selected = qualityPool[0];
    if (!selected) throw new Error("master playlist contains no variants");

    const allCodecsKnown = probe.variants.every((variant) => variant.codecs);
    if (!explicitlyH264.length && allCodecsKnown) {
      const codecs = Array.from(new Set(probe.variants.map((variant) => variant.codecs))).join(" | ");
      throw new Error(`master playlist has no H.264 variant (CODECS: ${codecs})`);
    }

    trail.push(
      `H.264 ${selected.width && selected.height ? `${selected.width}×${selected.height}` : "variant"}${selected.bandwidth ? ` @ ${(selected.bandwidth / 1_000_000).toFixed(1)} Mbps` : ""}`,
    );
    current = selected.url;
  }

  throw new Error("HLS master playlist nesting is deeper than expected");
}

function parseMediaSegments(probe: HlsProbe): {
  initUrl: string | null;
  segments: MediaSegment[];
  endList: boolean;
  targetDuration: number;
} {
  const lines = probe.text.split(/\r?\n/).map((line) => line.trim());
  let initUrl: string | null = null;
  let pendingDuration = 0;
  let mediaSequence = 0;
  let targetDuration = 0;
  const segments: MediaSegment[] = [];

  for (const line of lines) {
    if (!line) continue;

    if (/^#EXT-X-MEDIA-SEQUENCE:/i.test(line)) {
      mediaSequence = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length)) || 0;
      continue;
    }
    if (/^#EXT-X-TARGETDURATION:/i.test(line)) {
      targetDuration = Number(line.slice("#EXT-X-TARGETDURATION:".length)) || 0;
      continue;
    }
    if (/^#EXT-X-KEY:/i.test(line)) {
      const method = line.match(/METHOD=([^,]*)/i)?.[1]?.toUpperCase();
      if (method && method !== "NONE") {
        throw new Error(`encrypted HLS is not enabled in the WASM beta (METHOD=${method})`);
      }
      continue;
    }
    if (/^#EXT-X-BYTERANGE:/i.test(line)) {
      throw new Error("HLS byte-range segments are not enabled in the WASM beta");
    }
    if (/^#EXT-X-MAP:/i.test(line)) {
      const uri = line.match(/URI="([^"]+)"/i)?.[1];
      if (uri) initUrl = resolveMediaUrl(probe.url, probe.url, uri);
      continue;
    }
    if (/^#EXTINF:/i.test(line)) {
      pendingDuration = Number(line.slice("#EXTINF:".length).split(",")[0]) || 0;
      continue;
    }
    if (line.startsWith("#")) continue;

    const sequence = mediaSequence + segments.length;
    const segmentUrl = resolveMediaUrl(probe.url, probe.url, line);
    segments.push({
      url: segmentUrl,
      duration: pendingDuration,
      sequence,
      key: `${sequence}|${segmentUrl}`,
    });
    pendingDuration = 0;
  }

  return {
    initUrl,
    segments,
    endList: lines.some((line) => /^#EXT-X-ENDLIST/i.test(line)),
    targetDuration,
  };
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function sniffContainer(data: Uint8Array, firstUrl: string, hasInit: boolean): "mpegts" | "mp4" {
  if (hasInit) return "mp4";
  if (data.length >= 376 && data[0] === 0x47 && data[188] === 0x47) return "mpegts";

  if (data.length >= 8) {
    const box = String.fromCharCode(data[4], data[5], data[6], data[7]);
    if (box === "ftyp" || box === "styp" || box === "moof") return "mp4";
  }

  const pathname = new URL(firstUrl).pathname.toLowerCase();
  if (pathname.endsWith(".ts") || pathname.endsWith(".mpegts")) return "mpegts";
  if (pathname.endsWith(".m4s") || pathname.endsWith(".mp4") || pathname.endsWith(".cmfv")) return "mp4";

  throw new Error(
    `could not identify media container (first bytes ${Array.from(data.slice(0, 8))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(" ")})`,
  );
}

async function fetchBytes(
  url: string,
  label: string,
  signal?: AbortSignal,
): Promise<{ data: Uint8Array; contentType: string }> {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`${label} HTTP ${response.status}`);

  const data = new Uint8Array(await response.arrayBuffer());
  if (!data.byteLength) throw new Error(`${label} returned zero bytes`);

  return {
    data,
    contentType: response.headers.get("content-type") || "",
  };
}

async function buildMediaSnapshot(
  probe: HlsProbe,
  signal?: AbortSignal,
): Promise<{
  data: Uint8Array;
  container: "mpegts" | "mp4";
  segmentCount: number;
  seconds: number;
  diagnostic: string;
  seenKeys: string[];
  initUrl: string | null;
  targetDuration: number;
  endList: boolean;
}> {
  const parsed = parseMediaSegments(probe);
  if (!parsed.segments.length) throw new Error("media playlist contains no segment URIs");

  const selected = parsed.segments.slice(Math.max(0, parsed.segments.length - 3));
  const initPromise = parsed.initUrl
    ? fetchBytes(parsed.initUrl, "HLS init segment", signal)
    : Promise.resolve(null);
  const segmentPromises = selected.map((segment, index) =>
    fetchBytes(segment.url, `HLS segment ${index + 1}`, signal),
  );

  const [initFetched, fetchedSegments] = await Promise.all([
    initPromise,
    Promise.all(segmentPromises),
  ]);

  const parts: Uint8Array[] = [];
  const initBytes = initFetched?.data ?? null;
  if (initBytes) parts.push(initBytes);

  for (const fetched of fetchedSegments) {
    parts.push(fetched.data);
  }

  const firstMedia = fetchedSegments[0]?.data ?? null;
  const firstContentType = fetchedSegments[0]?.contentType ?? "";
  if (!firstMedia) throw new Error("no media bytes fetched");

  const container = sniffContainer(initBytes || firstMedia, selected[0].url, !!initBytes);
  const seconds = selected.reduce((sum, segment) => sum + segment.duration, 0);
  const bytes = parts.reduce((sum, part) => sum + part.byteLength, 0);

  return {
    data: concatBytes(parts),
    container,
    segmentCount: selected.length,
    seconds,
    diagnostic: `${container} · ${selected.length} segment${selected.length === 1 ? "" : "s"} · ${(bytes / 1024 / 1024).toFixed(1)} MiB${firstContentType ? ` · ${firstContentType.split(";")[0]}` : ""}`,
    seenKeys: parsed.segments.map((segment) => segment.key),
    initUrl: parsed.initUrl,
    targetDuration: parsed.targetDuration,
    endList: parsed.endList,
  };
}

function timestamp64(libav: any, frame: any, lowKey: string, highKey: string): number | null {
  const low = frame[lowKey];
  if (!Number.isFinite(low)) return null;

  const high = frame[highKey];
  const value = Number.isFinite(high) && typeof libav.i64tof64 === "function"
    ? libav.i64tof64(low, high)
    : low;

  if (!Number.isFinite(value)) return null;
  if (typeof libav.AV_NOPTS_VALUE === "number" && value === libav.AV_NOPTS_VALUE) return null;
  return value;
}

function frameTimestamp(libav: any, frame: any): number | null {
  return timestamp64(libav, frame, "best_effort_timestamp", "best_effort_timestamphi")
    ?? timestamp64(libav, frame, "pts", "ptshi");
}


const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000,
  22050, 16000, 12000, 11025, 8000, 7350,
];

type AdtsFrame = {
  data: Uint8Array;
  sampleRate: number;
  channels: number;
  audioObjectType: number;
};

function splitAdtsFrames(data: Uint8Array): AdtsFrame[] {
  const out: AdtsFrame[] = [];
  let offset = 0;

  while (offset + 7 <= data.length) {
    // Be tolerant of a few non-AAC bytes at PES boundaries.
    if (data[offset] !== 0xff || (data[offset + 1] & 0xf6) !== 0xf0) {
      offset++;
      continue;
    }

    const frequencyIndex = (data[offset + 2] >> 2) & 0x0f;
    const sampleRate = AAC_SAMPLE_RATES[frequencyIndex] || 0;
    const channels = ((data[offset + 2] & 0x01) << 2) | ((data[offset + 3] >> 6) & 0x03);
    const audioObjectType = ((data[offset + 2] >> 6) & 0x03) + 1;
    const frameLength =
      ((data[offset + 3] & 0x03) << 11) |
      (data[offset + 4] << 3) |
      ((data[offset + 5] >> 5) & 0x07);

    if (!sampleRate || !channels || frameLength < 7 || offset + frameLength > data.length) break;

    out.push({
      data: data.subarray(offset, offset + frameLength),
      sampleRate,
      channels,
      audioObjectType,
    });
    offset += frameLength;
  }

  return out;
}

function packetTimestampUs(libav: any, packet: any, stream: any): number | null {
  const pts = timestamp64(libav, packet, "pts", "ptshi")
    ?? timestamp64(libav, packet, "dts", "dtshi");
  const tbNum = packet.time_base_num || stream.time_base_num;
  const tbDen = packet.time_base_den || stream.time_base_den;
  if (pts === null || !tbNum || !tbDen) return null;
  return Math.round(pts * tbNum / tbDen * 1_000_000);
}

function aacCodecForObjectType(audioObjectType: number): string {
  if (audioObjectType === 5) return "mp4a.40.5";
  if (audioObjectType === 29) return "mp4a.40.29";
  return `mp4a.40.${audioObjectType || 2}`;
}

// FFmpeg's usual 5.1 order: FL, FR, FC, LFE, BL/SL, BR/SR.
function stereoBuffer(context: AudioContext, planes: Float32Array[], frames: number, rate: number): AudioBuffer {
  const buffer = context.createBuffer(2, frames, rate);
  const left = buffer.getChannelData(0), right = buffer.getChannelData(1);
  const n = planes.length;
  for (let i = 0; i < frames; i++) {
    if (n === 1) { left[i] = right[i] = planes[0][i]; continue; }
    let l = planes[0][i], r = planes[1][i];
    if (n >= 3) { l += planes[2][i] * 0.707; r += planes[2][i] * 0.707; }
    if (n >= 4) { l += planes[3][i] * 0.5; r += planes[3][i] * 0.5; }
    for (let c = 4; c < n; c++) { if (c % 2 === 0) l += planes[c][i] * 0.707; else r += planes[c][i] * 0.707; }
    const scale = n > 2 ? 1 / (1 + 0.707 + (n >= 4 ? 0.5 : 0) + Math.ceil(Math.max(0, n - 4) / 2) * 0.707) : 1;
    left[i] = l * scale; right[i] = r * scale;
  }
  return buffer;
}

function configureAudio(context: AudioContext): void {
  try { context.destination.channelCount = Math.min(2, context.destination.maxChannelCount); } catch { /* browser controls output */ }
  try { context.destination.channelInterpretation = "speakers"; } catch { /* browser controls output */ }
}

class NativeAacAudio {
  private context: AudioContext | null = null;
  private gain: GainNode | null = null;
  private decoder: any = null;
  private decoderCtor: any = null;
  private encodedChunkCtor: any = null;
  private codecpar: any = null;
  private container: "mpegts" | "mp4" = "mpegts";
  private configured = false;
  private nextInputTimestampUs: number | null = null;

  private baseMediaSeconds: number | null = null;
  private baseContextTime = 0;
  private clockEpochs: Array<{ baseMediaSeconds: number; baseContextTime: number }> = [];
  private discontinuities = 0;
  private live = false;
  private underruns = 0;
  private targetLead = 1.2;
  private lastMediaEnd: number | null = null;
  private inputChannels = 0;
  private scheduledUntil = 0;
  private discardedAudioSeconds = 0;
  private scheduledAudioSeconds = 0;
  private scheduledAudioBatches = 0;
  private discardedAudioBatches = 0;

  get hasMasterClock(): boolean {
    return this.baseMediaSeconds !== null;
  }

  get isClockRunning(): boolean {
    return !this.context || !this.configured || this.context.state === "running";
  }

  get discontinuityCount(): number {
    return this.discontinuities;
  }

  private getSpeakerClock(): { contextTime: number; wallMs: number } | null {
    const context = this.context;
    if (!context) return null;

    const now = performance.now();
    if (typeof context.getOutputTimestamp === "function") {
      try {
        const ts = context.getOutputTimestamp();
        if (
          typeof ts.contextTime === "number" &&
          typeof ts.performanceTime === "number" &&
          Number.isFinite(ts.contextTime) &&
          Number.isFinite(ts.performanceTime) &&
          ts.contextTime > 0 &&
          ts.performanceTime > 0 &&
          Math.abs(now - ts.performanceTime) < 1000
        ) {
          const speakerContextNow = ts.contextTime + (now - ts.performanceTime) / 1000;
          const impliedLatency = context.currentTime - speakerContextNow;
          if (impliedLatency >= -0.05 && impliedLatency <= 1.0) {
            return { contextTime: ts.contextTime, wallMs: ts.performanceTime };
          }
        }
      } catch {
        // Fall back to currentTime minus reported output latency below.
      }
    }

    const baseLat = typeof context.baseLatency === "number" && Number.isFinite(context.baseLatency)
      ? context.baseLatency
      : 0;
    const outLat = typeof (context as any).outputLatency === "number" && Number.isFinite((context as any).outputLatency)
      ? (context as any).outputLatency
      : 0;
    const latency = Math.max(0, Math.min(0.5, baseLat + outLat));
    return { contextTime: context.currentTime - latency, wallMs: now };
  }

  recommendedLeadMs(): number {
    const context = this.context;
    const clock = this.getSpeakerClock();
    if (!context || !clock) return 250;
    const speakerContextNow = clock.contextTime + (performance.now() - clock.wallMs) / 1000;
    const latencySec = Math.max(0, Math.min(0.5, context.currentTime - speakerContextNow));
    return this.live ? 1200 : Math.max(250, Math.min(600, Math.round(latencySec * 1000 + 120)));
  }

  get liveTargetLead(): number { return this.targetLead; }
  get isLive(): boolean { return this.live; }

  get bufferedAheadSeconds(): number {
    return this.context && this.baseMediaSeconds !== null
      ? Math.max(0, this.scheduledUntil - this.context.currentTime)
      : 0;
  }

  get audioStats(): { aheadMs: number; discardedMs: number; batches: number; missed: number; pendingMs: number; decoderQueue: number; discontinuities: number; underruns: number; channels: number } {
    const pending = this.pendingAudio;
    return {
      aheadMs: Math.round(this.bufferedAheadSeconds * 1000),
      underruns: this.underruns,
      channels: this.inputChannels,
      discardedMs: Math.round(this.discardedAudioSeconds * 1000),
      batches: this.scheduledAudioBatches,
      missed: this.discardedAudioBatches,
      pendingMs: pending ? Math.round(pending.frames / pending.sampleRate * 1000) : 0,
      decoderQueue: Number(this.decoder?.decodeQueueSize || 0),
      discontinuities: this.discontinuities,
    };
  }

  // The initial video clock must not start until decoded AAC actually covers
  // the next several video frames. Otherwise fixed-clock audio is already stale
  // when demux (especially interleaved TS) finally provides those samples.
  readyForVideo(mediaSeconds: number, aheadSeconds: number): boolean {
    if (!this.context || !this.configured) {
      return !this.context || this._status.includes("failed") ||
        this._status.includes("unsupported") || this._status.includes("unavailable");
    }
    const pending = this.pendingAudio;
    if (!pending || !pending.frames || !Number.isFinite(mediaSeconds)) return false;
    const first = pending.startMediaSeconds;
    const end = first + pending.frames / pending.sampleRate;
    return first <= mediaSeconds + 0.20 && end >= mediaSeconds + aheadSeconds;
  }

  // AudioDecoder typically emits one 1024-sample AAC frame at a time (~47/s
  // at 48 kHz). Creating an AudioBuffer + AudioBufferSourceNode for every one
  // of those callbacks is surprisingly expensive on Tesla Chromium, so batch
  // several decoded frames into reusable staging buffers before touching Web Audio.
  private pendingAudio: {
    sampleRate: number;
    channels: number;
    startMediaSeconds: number;
    frames: number;
  } | null = null;
  private stagingPlanes: Float32Array[] = [];
  private stagingCapacity = 0;
  private readonly audioBatchFrames = 4096;

  private _status = "audio probe";
  private _muted = false;
  private wantsPlayback = true;

  constructor(muted: boolean) {
    this._muted = muted;

    const globalAny = globalThis as any;
    const ContextCtor = globalAny.AudioContext || globalAny.webkitAudioContext;
    this.decoderCtor = globalAny.AudioDecoder;
    this.encodedChunkCtor = globalAny.EncodedAudioChunk;

    if (!ContextCtor) {
      this._status = "Web Audio unavailable";
      return;
    }
    try {
      // Construct synchronously while the channel click is still a user gesture.
      const context = new ContextCtor({ latencyHint: "interactive" }) as AudioContext;
      configureAudio(context);
      const gain = context.createGain();
      gain.gain.value = muted ? 0 : 1;
      gain.connect(context.destination);
      // Keep an active silent source attached across output-route changes.
      const silence = context.createBufferSource();
      silence.buffer = context.createBuffer(2, 128, context.sampleRate);
      silence.loop = true;
      silence.connect(gain);
      silence.start();
      this.context = context;
      this.gain = gain;
      context.addEventListener("statechange", () => {
        if (this.wantsPlayback && context.state === "suspended") void context.resume().catch(() => {});
      });
      void context.resume().catch(() => {});
      this._status = "native AAC probing";
    } catch (error) {
      this._status = `Web Audio failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  get audioContext(): AudioContext | null { return this.context; }
  get outputGain(): GainNode | null { return this.gain; }
  soundTest(): void {
    const context = this.context, gain = this.gain;
    if (!context || !gain) return;
    void context.resume().catch(() => {});
    const buffer = context.createBuffer(2, context.sampleRate, context.sampleRate);
    for (let c = 0; c < 2; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < data.length; i++) data[i] = 0.2 * Math.sin(2 * Math.PI * 440 * i / context.sampleRate) * Math.min(1, i / 480, (data.length - i) / 480);
    }
    const source = context.createBufferSource(); source.buffer = buffer; source.connect(gain); source.onended = () => source.disconnect(); source.start();
  }

  get status(): string {
    return this._status;
  }

  get muted(): boolean {
    return this._muted;
  }

  setMuted(muted: boolean): void {
    this._muted = muted;
    if (this.gain && this.context) {
      this.gain.gain.setValueAtTime(muted ? 0 : 1, this.context.currentTime);
    }
  }

  resume(): void {
    this.wantsPlayback = true;
    if (this.context) void this.context.resume().catch(() => {});
  }

  suspend(): void {
    this.wantsPlayback = false;
    if (this.context) void this.context.suspend().catch(() => {});
  }

  disable(reason: string): void {
    this._status = reason;
    this.configured = false;
    this.pendingAudio = null;
    if (this.decoder) {
      try {
        this.decoder.close();
      } catch {
        // Best effort.
      }
      this.decoder = null;
    }
  }

  async prepare(codecName: string, codecpar: any, container: "mpegts" | "mp4"): Promise<void> {
    this.codecpar = codecpar;
    this.container = container;

    if (!this.context || !this.decoderCtor || !this.encodedChunkCtor) return;
    if (codecName !== "aac") {
      this.disable(`native audio unsupported (${codecName || "unknown codec"})`);
      return;
    }

    // MPEG-TS normally carries ADTS. We configure lazily from the first ADTS
    // frame so the decoder sees exactly the profile/rate/channel metadata that
    // accompanies the bytes. fMP4 carries raw AAC and needs AudioSpecificConfig.
    if (container === "mp4") {
      const description = codecpar?.extradata;
      if (!description?.byteLength) {
        this.disable("AAC config missing");
        return;
      }

      const objectType = ((description[0] >> 3) & 0x1f) || 2;
      await this.configure({
        codec: aacCodecForObjectType(objectType),
        sampleRate: codecpar.sample_rate || 48000,
        numberOfChannels: codecpar.channels || 2,
        description,
      });
    } else {
      this._status = "native AAC · waiting for ADTS";
    }
  }

  private async configure(config: Record<string, unknown>): Promise<boolean> {
    if (this.configured) return true;
    if (!this.context || !this.decoderCtor) return false;

    try {
      if (typeof this.decoderCtor.isConfigSupported === "function") {
        const support = await this.decoderCtor.isConfigSupported(config);
        if (!support?.supported) {
          this.disable(`native AAC unsupported (${String(config.codec)})`);
          return false;
        }
      }

      this.decoder = new this.decoderCtor({
        output: (audioData: any) => this.handleOutput(audioData),
        error: (error: unknown) => {
          this._status = `native audio error: ${error instanceof Error ? error.message : String(error)}`;
        },
      });
      this.decoder.configure(config);
      this.configured = true;
      this._status = `native AAC ${String(config.codec)}`;
      return true;
    } catch (error) {
      this.disable(`native AAC setup failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  async pushPackets(packets: any[], stream: any, libav: any): Promise<void> {
    if (!this.context || !this.decoderCtor || !this.encodedChunkCtor || !this.codecpar) return;
    if (!packets.length) return;

    for (const packet of packets) {
      if (!packet?.data?.byteLength) continue;

      if (this.container === "mpegts") {
        const adts = splitAdtsFrames(packet.data);
        if (!adts.length) {
          if (!this.configured) this._status = "native AAC · no ADTS frames";
          continue;
        }

        const first = adts[0];
        if (!this.configured) {
          const ok = await this.configure({
            codec: aacCodecForObjectType(first.audioObjectType),
            sampleRate: first.sampleRate,
            numberOfChannels: first.channels,
            // No description: WebCodecs interprets the chunk as ADTS.
          });
          if (!ok) return;
        }

        const packetTs = packetTimestampUs(libav, packet, stream);
        if (packetTs !== null) {
          if (
            this.nextInputTimestampUs === null ||
            Math.abs(packetTs - this.nextInputTimestampUs) > 45_000
          ) {
            this.nextInputTimestampUs = packetTs;
          }
        }
        if (this.nextInputTimestampUs === null) this.nextInputTimestampUs = 0;

        for (const frame of adts) {
          const timestamp = Math.round(this.nextInputTimestampUs);
          const duration = 1024 / frame.sampleRate * 1_000_000;
          const chunk = new this.encodedChunkCtor({
            type: "key",
            timestamp,
            duration: Math.round(duration),
            data: frame.data,
          });
          this.decoder.decode(chunk);
          this.nextInputTimestampUs += duration;
        }
      } else {
        if (!this.configured || !this.decoder) continue;
        const timestamp = packetTimestampUs(libav, packet, stream);
        if (timestamp === null) continue;

        const chunkInit: Record<string, unknown> = {
          type: "key",
          timestamp,
          data: packet.data,
        };

        const duration = timestamp64(libav, packet, "duration", "durationhi");
        const tbNum = packet.time_base_num || stream.time_base_num;
        const tbDen = packet.time_base_den || stream.time_base_den;
        if (duration !== null && tbNum && tbDen) {
          chunkInit.duration = Math.round(duration * tbNum / tbDen * 1_000_000);
        }

        this.decoder.decode(new this.encodedChunkCtor(chunkInit));
      }
    }
  }

  setMasterClock(mediaSeconds: number, wallMs: number): void {
    const context = this.context;
    if (!context || !Number.isFinite(mediaSeconds) || !Number.isFinite(wallMs)) return;

    // Anchor media time against the actual speaker output clock
    // (getOutputTimestamp / baseLatency+outputLatency) so automotive DSP/BT
    // output pipelines don't introduce a constant A/V offset.
    const clock = this.getSpeakerClock();
    const anchorContextTime = clock
      ? clock.contextTime + (wallMs - clock.wallMs) / 1000
      : context.currentTime + (wallMs - performance.now()) / 1000;

    this.baseMediaSeconds = mediaSeconds;
    this.baseContextTime = anchorContextTime;
    this.clockEpochs = [{ baseMediaSeconds: mediaSeconds, baseContextTime: anchorContextTime }];
    this.scheduledUntil = Math.max(this.scheduledUntil, anchorContextTime);

    // AAC may have decoded slightly before the first video frame established
    // the shared clock. Flush that buffered PCM now that we know where it belongs.
    if (this.pendingAudio?.frames) this.flushAudioBatch();
  }

  private ensureStagingCapacity(channels: number, requiredFrames: number, existingFrames: number): void {
    if (this.stagingPlanes.length !== channels) {
      const capacity = Math.max(this.audioBatchFrames + 2048, requiredFrames);
      this.stagingPlanes = Array.from({ length: channels }, () => new Float32Array(capacity));
      this.stagingCapacity = capacity;
      return;
    }
    if (requiredFrames <= this.stagingCapacity) return;
    const nextCapacity = Math.max(requiredFrames, this.stagingCapacity * 2);
    for (let channel = 0; channel < channels; channel++) {
      const next = new Float32Array(nextCapacity);
      if (existingFrames > 0) {
        next.set(this.stagingPlanes[channel].subarray(0, existingFrames));
      }
      this.stagingPlanes[channel] = next;
    }
    this.stagingCapacity = nextCapacity;
  }

  enableLibav(codec: string): void {
    this.live = true;
    this.configured = true;
    this._status = `libav ${codec}`;
  }

  pushPcm(frame: any, timestamp: number): void {
    const channels = frame.channels || (Array.isArray(frame.data) ? frame.data.length : 1);
    const planar = Array.isArray(frame.data);
    const format = frame.format;
    const scale = format === 1 || format === 6 ? 32768 : format === 2 || format === 7 ? 2147483648 : 1;
    this.handleOutput({
      numberOfChannels: channels, numberOfFrames: frame.nb_samples,
      sampleRate: frame.sample_rate, timestamp: timestamp * 1_000_000,
      copyTo: (out: Float32Array, options: { planeIndex: number }) => {
        const source = planar ? frame.data[options.planeIndex] : frame.data;
        for (let i = 0; i < out.length; i++) {
          const value = source[planar ? i : i * channels + options.planeIndex];
          if (format === 0 || format === 5) out[i] = (value - 128) / 128;
          else if ([1, 2, 3, 4, 6, 7, 8, 9].includes(format)) out[i] = value / scale;
          else throw new Error(`Unsupported PCM sample format ${format}`);
        }
      },
    });
  }

  private handleOutput(audioData: any): void {
    const context = this.context;
    if (!context || !this.gain) {
      audioData.close?.();
      return;
    }

    try {
      const channels = audioData.numberOfChannels;
      this.inputChannels = channels;
      const frames = audioData.numberOfFrames;
      const sampleRate = audioData.sampleRate;
      const mediaSeconds = audioData.timestamp / 1_000_000;

      const expectedNext = this.pendingAudio
        ? this.pendingAudio.startMediaSeconds + this.pendingAudio.frames / this.pendingAudio.sampleRate
        : mediaSeconds;

      if (
        this.pendingAudio &&
        (
          this.pendingAudio.sampleRate !== sampleRate ||
          this.pendingAudio.channels !== channels ||
          Math.abs(mediaSeconds - expectedNext) > 0.050
        )
      ) {
        if (this.baseMediaSeconds === null && Math.abs(mediaSeconds - expectedNext) > 0.5) {
          // PTS discontinuity during initial preroll: discard stale pre-jump PCM.
          this.pendingAudio = null;
        } else {
          this.flushAudioBatch();
        }
      }

      if (!this.pendingAudio) {
        this.pendingAudio = {
          sampleRate,
          channels,
          startMediaSeconds: mediaSeconds,
          frames: 0,
        };
      }

      const existingFrames = this.pendingAudio.frames;
      this.ensureStagingCapacity(channels, existingFrames + frames, existingFrames);

      for (let channel = 0; channel < channels; channel++) {
        audioData.copyTo(
          this.stagingPlanes[channel].subarray(existingFrames, existingFrames + frames),
          {
            planeIndex: channel,
            format: "f32-planar",
          },
        );
      }
      this.pendingAudio.frames = existingFrames + frames;

      if (this.pendingAudio.frames >= this.audioBatchFrames) {
        this.flushAudioBatch();
      }
    } catch (error) {
      this._status = `native audio output failed: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      audioData.close?.();
    }
  }

  private flushAudioBatch(): void {
    const pending = this.pendingAudio;
    const context = this.context;
    const gain = this.gain;
    if (!pending || !context || !gain || !pending.frames) return;
    this.pendingAudio = null;

    // Accumulate decoded PCM before video establishes the shared clock.
    // Do not make and discard AudioBuffers while waiting for preroll.
    if (this.baseMediaSeconds === null) {
      this.pendingAudio = pending;
      return;
    }

    try {
      const buffer = stereoBuffer(context, this.stagingPlanes, pending.frames, pending.sampleRate);

      const mediaSeconds = pending.startMediaSeconds;
      if (this.live) {
        const now = context.currentTime;
        const wasScheduled = this.scheduledAudioBatches > 0;
        let start = wasScheduled ? this.scheduledUntil : Math.max(now + 0.005, this.baseContextTime + mediaSeconds - this.baseMediaSeconds);
        const jump = this.lastMediaEnd !== null && Math.abs(mediaSeconds - this.lastMediaEnd) > 0.25;
        const underrun = wasScheduled && start < now + 0.005;
        if (underrun) {
          this.underruns++;
          this.targetLead = Math.min(1.5, this.targetLead + 0.1);
          start = now + 0.02;
        }
        if (jump) this.discontinuities++;
        // Update the video clock whenever timestamps jump or the output timeline
        // had to be restarted. Audio is never trimmed to catch up with video.
        if (!wasScheduled || jump || start !== this.scheduledUntil) {
          this.baseMediaSeconds = mediaSeconds;
          this.baseContextTime = start;
          this.clockEpochs.push({ baseMediaSeconds: mediaSeconds, baseContextTime: start });
          if (this.clockEpochs.length > 4) this.clockEpochs.shift();
        }
        const source = context.createBufferSource();
        source.buffer = buffer;
        // Fade the restart to avoid an abrupt click after an unavoidable underrun.
        const envelope = context.createGain();
        envelope.gain.setValueAtTime(underrun ? 0 : 1, start);
        if (underrun) envelope.gain.linearRampToValueAtTime(1, start + 0.005);
        source.connect(envelope);
        envelope.connect(gain);
        source.onended = () => { source.disconnect(); envelope.disconnect(); };
        source.start(start);
        this.scheduledUntil = start + buffer.duration;
        this.lastMediaEnd = mediaSeconds + buffer.duration;
        this.scheduledAudioBatches++;
        this.scheduledAudioSeconds += buffer.duration;
        return;
      }
      let startAt = this.baseContextTime + (mediaSeconds - this.baseMediaSeconds);
      const nowContext = context.currentTime;
      const earliest = nowContext + 0.005;
      const expectedContinuous = Math.max(this.scheduledUntil, earliest);
      let offsetSeconds = 0;

      // Detect #EXT-X-DISCONTINUITY, 33-bit MPEG-TS PTS wraparound (~26.5h),
      // or severe >4s jumps so audio appends a new clock epoch instead of
      // discarding all subsequent audio or scheduling it hours ahead.
      if (Math.abs(startAt - expectedContinuous) > 4.0) {
        const anchorContextTime = Math.max(this.scheduledUntil, nowContext + 0.020);
        this.baseMediaSeconds = mediaSeconds;
        this.baseContextTime = anchorContextTime;
        this.clockEpochs.push({
          baseMediaSeconds: mediaSeconds,
          baseContextTime: anchorContextTime,
        });
        if (this.clockEpochs.length > 4) this.clockEpochs.shift();
        this.discontinuities++;
        startAt = anchorContextTime;
      }

      // If decoding/demux delivered this batch late, trim the stale beginning
      // rather than pushing the whole batch later. Pushing late audio was the
      // source of the stable ~1.5 s sync error.
      if (startAt < earliest) {
        offsetSeconds = earliest - startAt;
        this.discardedAudioSeconds += Math.min(offsetSeconds, buffer.duration);
        this.discardedAudioBatches++;
        if (offsetSeconds >= buffer.duration) return;
        startAt = earliest;
      }

      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(gain);
      source.onended = () => {
        source.disconnect();
      };
      source.start(startAt, offsetSeconds);
      this.scheduledAudioBatches++;
      this.scheduledAudioSeconds += buffer.duration - offsetSeconds;
      this.scheduledUntil = Math.max(this.scheduledUntil, startAt + buffer.duration - offsetSeconds);
    } catch (error) {
      this._status = `native audio output failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  targetWallMs(mediaSeconds: number): number | null {
    const context = this.context;
    if (
      !context ||
      !this.clockEpochs.length ||
      context.state !== "running" ||
      !Number.isFinite(mediaSeconds)
    ) {
      return null;
    }

    const clock = this.getSpeakerClock();
    if (!clock) return null;
    const now = performance.now();
    const speakerContextNow = clock.contextTime + (now - clock.wallMs) / 1000;

    // Prefer the newest clock epoch when within 4s of speaker time; fall back
    // to earlier epochs while pre-discontinuity video frames finish draining.
    let bestDeltaSec: number | null = null;
    for (let i = this.clockEpochs.length - 1; i >= 0; i--) {
      const epoch = this.clockEpochs[i];
      const targetContextTime = epoch.baseContextTime + (mediaSeconds - epoch.baseMediaSeconds);
      const deltaSec = targetContextTime - speakerContextNow;
      if (Math.abs(deltaSec) <= 4.0) {
        return clock.wallMs + (targetContextTime - clock.contextTime) * 1000;
      }
      if (bestDeltaSec === null || Math.abs(deltaSec) < Math.abs(bestDeltaSec)) {
        bestDeltaSec = deltaSec;
      }
    }

    if (bestDeltaSec !== null && Math.abs(bestDeltaSec) <= 10.0) {
      return now + bestDeltaSec * 1000;
    }
    return null;
  }

  stop(): void {
    if (this.decoder) {
      try {
        this.decoder.close();
      } catch {
        // Best effort.
      }
      this.decoder = null;
    }
    if (this.context) {
      void this.context.close().catch(() => {});
      this.context = null;
    }
    this.gain = null;
    this.pendingAudio = null;
    this.stagingPlanes = [];
    this.stagingCapacity = 0;
    this.baseMediaSeconds = null;
    this.baseContextTime = 0;
    this.clockEpochs = [];
    this.discontinuities = 0;
    this.scheduledUntil = 0;
    this.discardedAudioSeconds = 0;
    this.scheduledAudioSeconds = 0;
    this.scheduledAudioBatches = 0;
    this.discardedAudioBatches = 0;
    this.nextInputTimestampUs = null;
    this.configured = false;
  }
}

class YuvRenderer {
  private gl: WebGLRenderingContext | WebGL2RenderingContext;
  private gl2: WebGL2RenderingContext | null;
  private program: WebGLProgram;
  private textures: WebGLTexture[];
  private textureSizes: Array<[number, number] | null> = [null, null, null];
  private scratchPlanes: Array<Uint8Array | null> = [null, null, null];
  private isHdUniform: WebGLUniformLocation | null;
  private rgbUniform: WebGLUniformLocation | null;
  private lastIsHd: boolean | null = null;
  private viewportKey = "";
  private cssWidth = 0;
  private cssHeight = 0;
  private resizeObserver: ResizeObserver | null = null;
  readonly backend: "GL2" | "GL1";

  constructor(private canvas: HTMLCanvasElement) {
    const attrs: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "high-performance",
    };
    const gl2 = canvas.getContext("webgl2", attrs);
    const gl = gl2 ?? canvas.getContext("webgl", attrs);
    if (!gl) throw new Error("WebGL unavailable");
    this.gl = gl;
    this.gl2 = gl2;
    this.backend = gl2 ? "GL2" : "GL1";

    this.cssWidth = canvas.clientWidth;
    this.cssHeight = canvas.clientHeight;
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        this.cssWidth = entry.contentRect.width;
        this.cssHeight = entry.contentRect.height;
      });
      this.resizeObserver.observe(canvas);
    }

    const vertex = `
      attribute vec2 aPos;
      varying vec2 vUV;
      void main() {
        vUV = (aPos + 1.0) * 0.5;
        vUV.y = 1.0 - vUV.y;
        gl_Position = vec4(aPos, 0.0, 1.0);
      }
    `;
    const fragment = `
      precision mediump float;
      varying vec2 vUV;
      uniform sampler2D yTex;
      uniform sampler2D uTex;
      uniform sampler2D vTex;
      uniform float uIsHd;
      uniform float uRgb;
      void main() {
        if (uRgb > 0.5) { gl_FragColor = texture2D(yTex, vUV); return; }
        float y = (texture2D(yTex, vUV).r - 0.062745) * 1.164384;
        float u = (texture2D(uTex, vUV).r - 0.501961) * 1.138393;
        float v = (texture2D(vTex, vUV).r - 0.501961) * 1.138393;
        vec3 rgb601 = vec3(
          y + 1.402 * v,
          y - 0.344136 * u - 0.714136 * v,
          y + 1.772 * u
        );
        vec3 rgb709 = vec3(
          y + 1.5748 * v,
          y - 0.187324 * u - 0.468124 * v,
          y + 1.8556 * u
        );
        gl_FragColor = vec4(mix(rgb601, rgb709, uIsHd), 1.0);
      }
    `;

    const compileShader = (type: number, source: string): WebGLShader => {
      const shader = gl.createShader(type);
      if (!shader) throw new Error("Could not create WebGL shader");
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(shader) || "WebGL shader compile failed");
      }
      return shader;
    };

    const program = gl.createProgram();
    if (!program) throw new Error("Could not create WebGL program");
    gl.attachShader(program, compileShader(gl.VERTEX_SHADER, vertex));
    gl.attachShader(program, compileShader(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || "WebGL program link failed");
    }
    this.program = program;
    gl.useProgram(program);
    this.isHdUniform = gl.getUniformLocation(program, "uIsHd");
    this.rgbUniform = gl.getUniformLocation(program, "uRgb");

    const buffer = gl.createBuffer();
    if (!buffer) throw new Error("Could not create WebGL buffer");
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, "aPos");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

    const makeTexture = (unit: number, uniform: string): WebGLTexture => {
      const texture = gl.createTexture();
      if (!texture) throw new Error("Could not create WebGL texture");
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.uniform1i(gl.getUniformLocation(program, uniform), unit);
      return texture;
    };

    this.textures = [makeTexture(0, "yTex"), makeTexture(1, "uTex"), makeTexture(2, "vTex")];
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  }

  private packPlaneWebGL1(frame: any, index: number, width: number, height: number, layout: any): Uint8Array {
    if (layout.stride === width) {
      return frame.data.subarray(layout.offset, layout.offset + width * height);
    }

    const needed = width * height;
    let out = this.scratchPlanes[index];
    if (!out || out.byteLength !== needed) {
      out = new Uint8Array(needed);
      this.scratchPlanes[index] = out;
    }
    const src: Uint8Array = frame.data;
    const baseOffset: number = layout.offset;
    const stride: number = layout.stride;
    for (let y = 0; y < height; y++) {
      const rowStart = baseOffset + y * stride;
      out.set(src.subarray(rowStart, rowStart + width), y * width);
    }
    return out;
  }

  private uploadPlane(frame: any, unit: number, width: number, height: number): void {
    const layout = frame.layout?.[unit];
    if (!layout) throw new Error(`Decoded frame is missing YUV plane ${unit}`);

    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, this.textures[unit]);

    const oldSize = this.textureSizes[unit];
    const resized = !oldSize || oldSize[0] !== width || oldSize[1] !== height;

    if (this.gl2) {
      // Zero-copy upload: WebGL2 UNPACK_ROW_LENGTH handles FFmpeg stride padding
      // directly on the GPU without per-frame CPU row copies or GC allocations.
      const gl2 = this.gl2;
      const requiredBytes = height > 0 ? (height - 1) * layout.stride + width : 0;
      const endOffset = Math.min(
        frame.data.byteLength,
        layout.offset + Math.max(requiredBytes, layout.stride * height),
      );
      const data = frame.data.subarray(layout.offset, endOffset);
      gl2.pixelStorei(gl2.UNPACK_ROW_LENGTH, layout.stride === width ? 0 : layout.stride);
      if (resized) {
        gl2.texImage2D(gl2.TEXTURE_2D, 0, gl2.R8, width, height, 0, gl2.RED, gl2.UNSIGNED_BYTE, data);
        this.textureSizes[unit] = [width, height];
      } else {
        gl2.texSubImage2D(gl2.TEXTURE_2D, 0, 0, 0, width, height, gl2.RED, gl2.UNSIGNED_BYTE, data);
      }
      return;
    }

    const data = this.packPlaneWebGL1(frame, unit, width, height, layout);
    if (resized) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, width, height, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, data);
      this.textureSizes[unit] = [width, height];
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.LUMINANCE, gl.UNSIGNED_BYTE, data);
    }
  }

  renderVideoFrame(frame: VideoFrame): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.textures[0]);
    if (this.gl2) this.gl2.pixelStorei(this.gl2.UNPACK_ROW_LENGTH, 0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    this.textureSizes[0] = null;
    gl.uniform1f(this.rgbUniform, 1);
    this.draw(frame.displayWidth, frame.displayHeight);
  }

  render(frame: any): void {
    this.gl.uniform1f(this.rgbUniform, 0);
    if (frame.format !== 0) {
      throw new Error(`WASM beta currently requires YUV420P; decoder returned pixel format ${frame.format}`);
    }

    const width = frame.width as number;
    const height = frame.height as number;
    const chromaWidth = width >> 1;
    const chromaHeight = height >> 1;

    this.uploadPlane(frame, 0, width, height);
    this.uploadPlane(frame, 1, chromaWidth, chromaHeight);
    this.uploadPlane(frame, 2, chromaWidth, chromaHeight);

    const isHd = height >= 720;
    if (isHd !== this.lastIsHd && this.isHdUniform) {
      this.gl.uniform1f(this.isHdUniform, isHd ? 1.0 : 0.0);
      this.lastIsHd = isHd;
    }

    this.draw(width, height);
  }

  private draw(width: number, height: number): void {
    if (this.cssWidth <= 0 || this.cssHeight <= 0) {
      this.cssWidth = this.canvas.clientWidth;
      this.cssHeight = this.canvas.clientHeight;
    }
    const pixelWidth = Math.max(1, Math.round(this.cssWidth));
    const pixelHeight = Math.max(1, Math.round(this.cssHeight));
    if (this.canvas.width !== pixelWidth || this.canvas.height !== pixelHeight) {
      this.canvas.width = pixelWidth;
      this.canvas.height = pixelHeight;
      this.viewportKey = "";
    }

    const scale = Math.min(pixelWidth / width, pixelHeight / height);
    const outputWidth = Math.round(width * scale);
    const outputHeight = Math.round(height * scale);
    const x = Math.floor((pixelWidth - outputWidth) / 2);
    const y = Math.floor((pixelHeight - outputHeight) / 2);
    const viewportKey = `${x},${y},${outputWidth},${outputHeight},${pixelWidth},${pixelHeight}`;

    const gl = this.gl;
    if (viewportKey !== this.viewportKey) {
      gl.viewport(0, 0, pixelWidth, pixelHeight);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.viewport(x, y, outputWidth, outputHeight);
      this.viewportKey = viewportKey;
    }

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  clear(): void {
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.viewportKey = "";
  }
}

export class WasmHlsPlayer {
  private renderer: YuvRenderer | null = null;
  private libav: any = null;
  private generation = 0;
  private isPaused = false;
  private isMuted = false;
  private audio: NativeAacAudio | null = null;
  private abortController: AbortController | null = null;
  private wakeDecode: (() => void) | null = null;
  private mediaDuration = 0;
  private mediaTime = 0;
  private seekSeconds: number | null = null;
  private pcm: PcmOutput | null = null;
  private audioCodec = "";
  private audioPath = "direct";

  get audioInfo(): { codec: string; state: string; sampleRate: number | null; needsGesture: boolean; path: string; buffered: number; underruns: number; channels: number } {
    const context = this.pcm?.audioContext ?? this.audio?.audioContext;
    return { path: this.audioPath, buffered: this.audio?.audioStats.aheadMs ?? 0, underruns: this.audio?.audioStats.underruns ?? 0, channels: this.audio?.audioStats.channels ?? 0, codec: this.audioCodec || "probing", state: context?.state ?? "unavailable", sampleRate: context?.sampleRate ?? null, needsGesture: !this.isPaused && context?.state === "suspended" };
  }

  soundTest(): void { this.audio?.soundTest(); }

  enableSound(): void {
    this.audio?.resume();
    this.pcm?.resume();
  }

  get duration(): number {
    return this.mediaDuration;
  }

  get currentTime(): number {
    return this.mediaTime;
  }

  /** Ask the MP4 demuxer to jump. Ignored until a file is open. */
  seek(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    this.seekSeconds = seconds;
    this.mediaTime = seconds;
    this.isPaused = false;
    this.audio?.resume();
    this.pcm?.resume();
    this.wakeDecode?.();
  }

  constructor(private canvas: HTMLCanvasElement) {}

  get paused(): boolean {
    return this.isPaused;
  }

  play(): void {
    this.isPaused = false;
    this.audio?.resume();
    this.pcm?.resume();
    this.wakeDecode?.();
  }

  pause(): void {
    this.isPaused = true;
    this.audio?.suspend();
    this.pcm?.suspend();
  }

  toggle(): void {
    if (this.isPaused) this.play();
    else this.pause();
  }

  setMuted(muted: boolean): void {
    this.isMuted = muted;
    this.audio?.setMuted(muted);
    this.pcm?.setMuted(muted);
  }

  get muted(): boolean {
    return this.isMuted;
  }

  stop(): void {
    this.generation++;
    this.audioCodec = "";
    this.isPaused = false;
    this.abortController?.abort();
    this.abortController = null;
    this.wakeDecode?.();
    this.wakeDecode = null;
    this.audio?.stop();
    this.audio = null;
    this.pcm?.stop();
    this.pcm = null;
    this.renderer?.clear();
    if (this.libav?.terminate) {
      try {
        this.libav.terminate();
      } catch {
        // Best effort cleanup.
      }
    }
    this.libav = null;
  }

  async load(url: string): Promise<void> {
    this.stop();
    this.audioPath = relayBaseOf(url) ? "relay" : "direct";
    const generation = this.generation;
    const abortController = new AbortController();
    this.abortController = abortController;
    const { signal } = abortController;

    // Prime native audio while this call is still on the channel-click gesture;
    // Chromium may otherwise leave AudioContext suspended by autoplay policy.
    this.audio = new NativeAacAudio(this.isMuted);
    emitStatus({ message: `WASM beta: loading decoder… · ${this.audio.status}` });

    await loadLibAV();
    if (generation !== this.generation) return;

    const factory = window.LibAV?.LibAV;
    if (!factory) throw new Error("libav.js loaded without LibAV factory");

    this.renderer ??= new YuvRenderer(this.canvas);

    // HLS transport now lives in the page, so libav can safely go back to its
    // worker. Keeping H.264 decode off the UI thread is important for stable rAF.
    const libav = await factory();
    if (generation !== this.generation) {
      libav.terminate?.();
      return;
    }
    this.libav = libav;

    emitStatus({ message: "WASM beta: probing HLS playlist…" });
    let hlsDiagnostic = "probe unavailable";
    let mediaProbe: HlsProbe;
    try {
      const resolved = await resolveH264MediaPlaylist(url, signal);
      hlsDiagnostic = resolved.diagnostic;
      mediaProbe = resolved.probe;
      emitStatus({ message: `WASM beta: ${hlsDiagnostic} · fetching media segments…` });
    } catch (error) {
      if (generation !== this.generation || signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`HLS probe failed: ${message}`);
    }

    let snapshot: Awaited<ReturnType<typeof buildMediaSnapshot>>;
    try {
      snapshot = await buildMediaSnapshot(mediaProbe, signal);
    } catch (error) {
      if (generation !== this.generation || signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`HLS media fetch failed (${hlsDiagnostic}): ${message}`);
    }
    if (generation !== this.generation || signal.aborted) return;

    const readerName = `wasm-live-${generation}.${snapshot.container === "mpegts" ? "ts" : "mp4"}`;
    await libav.mkreaderdev(readerName);
    await libav.ff_reader_dev_send(readerName, snapshot.data);

    const seen = new Set<string>(snapshot.seenKeys);
    const seenOrder: string[] = [...snapshot.seenKeys];
    const markSeen = (key: string): void => {
      if (seen.has(key)) return;
      seen.add(key);
      seenOrder.push(key);
      if (seenOrder.length > 200) {
        const oldest = seenOrder.shift();
        if (oldest !== undefined) seen.delete(oldest);
      }
    };

    let currentInitUrl = snapshot.initUrl;
    let feedPromise: Promise<void> | null = null;
    let deliveredSegments = snapshot.segmentCount;

    type PrefetchedChunk = { data: Uint8Array | null; isSegment: boolean };
    const prefetchQueue: PrefetchedChunk[] = [];
    let prefetchBytes = 0;
    const maxPrefetchChunks = 2;
    const maxPrefetchBytes = 12 * 1024 * 1024;
    let prefetchDone = snapshot.endList;
    if (prefetchDone) {
      prefetchQueue.push({ data: null, isSegment: false });
    }

    let wakePrefetch: (() => void) | null = null;
    let wakeReader: (() => void) | null = null;
    const notifyPrefetch = (): void => {
      const fn = wakePrefetch;
      wakePrefetch = null;
      fn?.();
    };
    const notifyReader = (): void => {
      const fn = wakeReader;
      wakeReader = null;
      fn?.();
    };
    signal.addEventListener("abort", () => {
      notifyPrefetch();
      notifyReader();
    }, { once: true });

    // Background HLS segment prefetcher: keeps 1-2 upcoming segments buffered
    // so libav.onread receives bytes immediately without stalling demux on HTTP.
    const prefetchLoop = async (): Promise<void> => {
      let retryDelayMs = 500;
      while (generation === this.generation && !signal.aborted && !prefetchDone) {
        if (prefetchQueue.length >= maxPrefetchChunks || prefetchBytes >= maxPrefetchBytes) {
          await new Promise<void>((resolve) => {
            wakePrefetch = resolve;
          });
          continue;
        }

        try {
          const latestProbe = await probePlaylist(mediaProbe.url, signal);
          if (generation !== this.generation || signal.aborted) break;
          const parsed = parseMediaSegments(latestProbe);
          retryDelayMs = 500;

          if (parsed.initUrl && parsed.initUrl !== currentInitUrl) {
            const init = await fetchBytes(parsed.initUrl, "HLS init segment", signal);
            if (generation !== this.generation || signal.aborted) break;
            currentInitUrl = parsed.initUrl;
            prefetchQueue.push({ data: init.data, isSegment: false });
            prefetchBytes += init.data.byteLength;
            notifyReader();
            continue;
          }

          const pending = parsed.segments.filter((segment) => !seen.has(segment.key));
          if (pending.length) {
            const slots = Math.max(1, maxPrefetchChunks - prefetchQueue.length);
            const toFetch = pending.slice(0, slots);
            const fetchedList = await Promise.all(
              toFetch.map((segment) => fetchBytes(segment.url, `HLS segment ${segment.sequence}`, signal)),
            );
            if (generation !== this.generation || signal.aborted) break;

            for (let i = 0; i < toFetch.length; i++) {
              const data = fetchedList[i].data;
              markSeen(toFetch[i].key);
              prefetchQueue.push({ data, isSegment: true });
              prefetchBytes += data.byteLength;
            }
            notifyReader();
            continue;
          }

          if (parsed.endList) {
            prefetchDone = true;
            prefetchQueue.push({ data: null, isSegment: false });
            notifyReader();
            break;
          }

          const target = parsed.targetDuration || snapshot.targetDuration || 2;
          await sleep(Math.max(400, Math.min(2500, target * 400)), signal);
        } catch {
          if (generation !== this.generation || signal.aborted) break;
          await sleep(retryDelayMs, signal);
          retryDelayMs = Math.min(3000, retryDelayMs * 2);
        }
      }
    };
    void prefetchLoop();

    const feedMore = (): Promise<void> => {
      if (feedPromise) return feedPromise;

      feedPromise = (async () => {
        while (generation === this.generation && !signal.aborted) {
          if (prefetchQueue.length) {
            const next = prefetchQueue.shift()!;
            if (next.data) prefetchBytes = Math.max(0, prefetchBytes - next.data.byteLength);
            notifyPrefetch();
            await libav.ff_reader_dev_send(readerName, next.data);
            if (next.isSegment) deliveredSegments++;
            return;
          }

          if (prefetchDone) {
            await libav.ff_reader_dev_send(readerName, null);
            return;
          }

          notifyPrefetch();
          await new Promise<void>((resolve) => {
            wakeReader = resolve;
          });
        }

        try {
          await libav.ff_reader_dev_send(readerName, null);
        } catch {
          // libav may already have been terminated.
        }
      })().finally(() => {
        feedPromise = null;
      });

      return feedPromise;
    };

    libav.onread = (name: string) => {
      if (name !== readerName) return;
      return feedMore();
    };

    emitStatus({
      message: `WASM beta: ${hlsDiagnostic} · ${snapshot.diagnostic} · opening live media stream…`,
    });

    let formatContext: any;
    let streams: any[];
    try {
      [formatContext, streams] = await libav.ff_init_demuxer_file(readerName);
    } catch (error) {
      if (generation !== this.generation || signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not open live ${snapshot.container} stream (${snapshot.diagnostic}): ${message}`);
    }
    if (generation !== this.generation) return;

    const videoType = typeof libav.AVMEDIA_TYPE_VIDEO === "number" ? libav.AVMEDIA_TYPE_VIDEO : 0;
    const streamSummary = streams
      .map((candidate: any, index: number) => `${index}:type=${candidate.codec_type},codec=${candidate.codec_id}`)
      .join(" ");
    const videoIndex = streams.findIndex((candidate: any) => Number(candidate.codec_type) === videoType);
    if (videoIndex < 0) {
      throw new Error(
        `No video stream found (${hlsDiagnostic}; videoType=${videoType}; streams=${streamSummary || "none"})`,
      );
    }

    const stream = streams[videoIndex];

    const audioType = typeof libav.AVMEDIA_TYPE_AUDIO === "number" ? libav.AVMEDIA_TYPE_AUDIO : 1;
    let audioIndex = -1;
    let audioCodec = "";
    for (let i = 0; i < streams.length; i++) {
      if (Number(streams[i].codec_type) !== audioType) continue;
      const name = await libav.avcodec_get_name(streams[i].codec_id);
      if (["ac3", "eac3", "mp2", "mp3", "aac"].includes(name)) {
        audioIndex = i;
        audioCodec = name;
        break;
      }
    }
    this.audioCodec = audioCodec || "none";
    const audioStream = audioIndex >= 0 ? streams[audioIndex] : null;
    let liveAudioDecoder: { context: any; packet: any; frame: any } | null = null;
    if (this.audio && audioStream) {
      try {
        const [, context, packet, frame] = await libav.ff_init_decoder(audioStream.codec_id, { codecpar: audioStream.codecpar });
        liveAudioDecoder = { context, packet, frame };
        this.audio.enableLibav(audioCodec);
      } catch (error) {
        this.audio.disable(`audio decoder failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (this.audio) {
      this.audio.disable("no supported audio track");
    }

    const [, codecContext, packet, frame] = await libav.ff_init_decoder(stream.codec_id, {
      codecpar: stream.codecpar,
      time_base: [stream.time_base_num, stream.time_base_den],
    });

    let decodedFrames = 0;
    let presentedFrames = 0;
    let droppedFrames = 0;
    let heldFrames = 0;
    let decodeMs = 0;
    let lastMediaSeconds: number | null = null;
    let estimatedFrameMs = 1000 / 30;
    let avDriftMs = 0;
    let avDriftEma = 0;
    let hasDriftSample = false;
    let pllSlewMs = 0;
    let holdingForAudio = false;
    let resumeWaitStartedAt: number | null = null;
    let outOfEpochFrames = 0;
    let lastStatusAt = 0;
    let lastRafTimestamp: number | null = null;
    let cadenceBudgetMs = 0;
    let renderMsEma = 0;
    let syncState: "waiting" | "armed" | "running" = "waiting";
    let videoStartWallMs: number | null = null;
    let initialSyncMs = 0;
    let startupSkipped = 0;
    let syncWaitStartedAt: number | null = null;

    const PLL_DEADBAND_MS = 25;
    const PLL_HARD_THRESHOLD_MS = 250;
    const PLL_SLEW_GAIN = 0.02;
    const PLL_MAX_SLEW_MS = 1.5;

    type QueuedVideoFrame = {
      frame: any;
      mediaSeconds: number | null;
    };

    const frameQueue: QueuedVideoFrame[] = [];
    // Keep compressed H.264 packets separate from the decoded-frame queue.
    // Demux must be free to supply AAC even while video is buffered ahead.
    const compressedVideoQueue: any[] = [];
    let compressedVideoBytes = 0;
    let demuxEof = false;
    let decoderFlushed = false;
    const presentationTimes: number[] = [];
    const rafTimes: number[] = [];

    const waitForWork = (maxMs: number): Promise<void> => {
      if (generation !== this.generation || signal.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (this.wakeDecode === done) this.wakeDecode = null;
          resolve();
        };
        const timer = setTimeout(done, maxMs);
        this.wakeDecode = done;
      });
    };

    // rAF-budget presenter with gentle closed-loop PLL. The browser provides a
    // stable 60 Hz callback, and per-frame PTS deltas drive cadence without
    // per-frame gating on quantized AudioContext.currentTime. A low-pass
    // filtered 3-zone PLL quietly absorbs crystal skew, stalls, and dropped
    // source frames without introducing judder.
    const present = (timestamp: number): void => {
      if (generation !== this.generation) return;

      rafTimes.push(timestamp);
      while (rafTimes.length > 2 && rafTimes[0] < timestamp - 5000) rafTimes.shift();

      if (lastRafTimestamp === null) lastRafTimestamp = timestamp;
      const rafDelta = Math.max(0, Math.min(100, timestamp - lastRafTimestamp));
      lastRafTimestamp = timestamp;
      const now = performance.now();

      // Delay initial startup until WebCodecs has delivered enough decoded AAC
      // to cover the video head (or until a bounded timeout for an unusable /
      // missing audio track).
      if (!this.isPaused && frameQueue.length && syncState === "waiting") {
        if (syncWaitStartedAt === null) syncWaitStartedAt = now;
        const headMediaSeconds = frameQueue[0].mediaSeconds;
        const audioReady = !audioStream ||
          (headMediaSeconds !== null && this.audio?.readyForVideo(headMediaSeconds, 0.45));
        const timedOut = now - syncWaitStartedAt >= 3500;

        if (audioReady || timedOut) {
          const leadMs = audioReady && audioStream
            ? (this.audio?.recommendedLeadMs() ?? 250)
            : 50;
          videoStartWallMs = now + leadMs;
          initialSyncMs = leadMs;
          if (headMediaSeconds !== null) this.audio?.setMasterClock(headMediaSeconds, videoStartWallMs);
          syncState = "armed";
          cadenceBudgetMs = 0;
        }
      }

      let justStarted = false;
      if (!this.isPaused && syncState === "armed" && videoStartWallMs !== null) {
        if (now + 2 >= videoStartWallMs) {
          syncState = "running";
          const overshootMs = Math.max(-2, Math.min(estimatedFrameMs, now - videoStartWallMs));
          cadenceBudgetMs = estimatedFrameMs + overshootMs;
          lastRafTimestamp = timestamp;
          justStarted = true;
        }
      }

      // Align pause/resume with async AudioContext.resume() so video doesn't
      // advance ahead while the audio hardware is still waking up.
      const waitingForAudioResume =
        !this.isPaused &&
        syncState === "running" &&
        !!audioStream &&
        !!this.audio &&
        !this.audio.isClockRunning;
      if (waitingForAudioResume) {
        if (resumeWaitStartedAt === null) resumeWaitStartedAt = now;
      } else {
        resumeWaitStartedAt = null;
      }
      const audioResumeBlocked = waitingForAudioResume && (now - (resumeWaitStartedAt ?? now) < 1500);

      if (this.isPaused || audioResumeBlocked) {
        cadenceBudgetMs = 0;
        holdingForAudio = false;
      } else if (syncState === "running" && !justStarted) {
        cadenceBudgetMs = Math.min(
          cadenceBudgetMs + rafDelta,
          Math.max(estimatedFrameMs * 2, 40),
        );
      }

      // Zone 3 hard recovery (> 250 ms sustained drift): drop stale frames when
      // video is behind audio, or hold presenting when video is ahead of audio.
      if (!this.isPaused && !audioResumeBlocked && syncState === "running" && frameQueue.length) {
        if (hasDriftSample && avDriftEma < -PLL_HARD_THRESHOLD_MS && frameQueue.length > 1) {
          let droppedNow = 0;
          while (frameQueue.length > 1) {
            const headMedia = frameQueue[0].mediaSeconds;
            const headTarget = headMedia !== null ? (this.audio?.targetWallMs(headMedia) ?? null) : null;
            if (headTarget === null) break;
            if (headTarget - now >= -estimatedFrameMs) break;
            frameQueue.shift();
            droppedFrames++;
            droppedNow++;
          }
          if (droppedNow > 0) {
            this.wakeDecode?.();
            const headMedia = frameQueue[0].mediaSeconds;
            const headTarget = headMedia !== null ? (this.audio?.targetWallMs(headMedia) ?? null) : null;
            if (headTarget !== null) {
              avDriftMs = headTarget - now;
              avDriftEma = avDriftMs;
            } else {
              avDriftEma = 0;
            }
            cadenceBudgetMs = Math.max(cadenceBudgetMs, estimatedFrameMs);
          }
        }

        if (holdingForAudio || (hasDriftSample && avDriftEma > PLL_HARD_THRESHOLD_MS)) {
          const headMedia = frameQueue[0].mediaSeconds;
          const headTarget = headMedia !== null ? (this.audio?.targetWallMs(headMedia) ?? null) : null;
          if (headTarget === null) {
            holdingForAudio = false;
          } else {
            const headDrift = headTarget - now;
            if (headDrift > (holdingForAudio ? 10 : PLL_DEADBAND_MS)) {
              holdingForAudio = true;
              heldFrames++;
              avDriftMs = headDrift;
              cadenceBudgetMs = Math.min(cadenceBudgetMs, estimatedFrameMs);
            } else {
              holdingForAudio = false;
              avDriftMs = headDrift;
              avDriftEma = headDrift;
              cadenceBudgetMs = Math.max(cadenceBudgetMs, estimatedFrameMs);
            }
          }
        }
      }

      if (
        !this.isPaused &&
        !audioResumeBlocked &&
        !holdingForAudio &&
        syncState === "running" &&
        frameQueue.length &&
        cadenceBudgetMs + 0.5 >= estimatedFrameMs
      ) {
        const queued = frameQueue.shift()!;
        this.wakeDecode?.();

        // Use per-frame PTS delta when available (clamped to [4, 250] ms),
        // falling back to estimatedFrameMs across discontinuities or single-frame queues.
        let frameDurationMs = estimatedFrameMs;
        const next = frameQueue[0];
        if (
          queued.mediaSeconds !== null &&
          next &&
          next.mediaSeconds !== null &&
          Number.isFinite(queued.mediaSeconds) &&
          Number.isFinite(next.mediaSeconds)
        ) {
          const ptsDeltaMs = (next.mediaSeconds - queued.mediaSeconds) * 1000;
          if (ptsDeltaMs >= 4 && ptsDeltaMs <= 250) {
            frameDurationMs = ptsDeltaMs;
          }
        }

        // Zone 1 (|avDriftEma| <= 25 ms): deadband (untouched cadence).
        // Zone 2 (25–250 ms): gentle micro-slew (~30–45 ms/s healing without judder).
        if (hasDriftSample && Math.abs(avDriftEma) > PLL_DEADBAND_MS) {
          const maxSlew = Math.min(PLL_MAX_SLEW_MS, frameDurationMs * 0.05);
          pllSlewMs = Math.max(-maxSlew, Math.min(maxSlew, avDriftEma * PLL_SLEW_GAIN));
        } else {
          pllSlewMs = 0;
        }

        const effectiveFrameMs = Math.max(4, frameDurationMs + pllSlewMs);
        // Preserve signed remainder instead of clamping to 0 so 29.97 fps on
        // 60 Hz display does not creep ahead on every early-trigger frame.
        const minRemainder = -Math.max(estimatedFrameMs, effectiveFrameMs);
        cadenceBudgetMs = Math.max(minRemainder, cadenceBudgetMs - effectiveFrameMs);

        const renderStart = performance.now();
        this.renderer!.render(queued.frame);
        const renderMs = performance.now() - renderStart;
        renderMsEma = renderMsEma
          ? renderMsEma * 0.9 + renderMs * 0.1
          : renderMs;

        presentedFrames++;

        const presentedAt = performance.now();
        presentationTimes.push(presentedAt);
        while (presentationTimes.length > 2 && presentationTimes[0] < presentedAt - 5000) {
          presentationTimes.shift();
        }

        if (queued.mediaSeconds !== null && this.audio?.hasMasterClock) {
          const target = this.audio.targetWallMs(queued.mediaSeconds);
          if (target !== null) {
            outOfEpochFrames = 0;
            avDriftMs = target - presentedAt;
            avDriftEma = hasDriftSample
              ? avDriftEma * 0.95 + avDriftMs * 0.05
              : avDriftMs;
            hasDriftSample = true;
          } else if (this.audio.isClockRunning) {
            outOfEpochFrames++;
            if (outOfEpochFrames >= 5) {
              outOfEpochFrames = 0;
              if (!this.audio.isLive) this.audio.setMasterClock(queued.mediaSeconds, presentedAt);
              avDriftMs = 0;
              avDriftEma = 0;
              hasDriftSample = false;
            }
          }
        }

          if (presentedFrames === 1) {
            window.dispatchEvent(new CustomEvent("wasm:media"));
          }
          if (presentedFrames === 1 || presentedAt - lastStatusAt >= 1000) {
            lastStatusAt = presentedAt;
          const windowMs = presentationTimes.length > 1
            ? presentationTimes[presentationTimes.length - 1] - presentationTimes[0]
            : 0;
          const displayFps = windowMs > 0 ? (presentationTimes.length - 1) * 1000 / windowMs : 0;
          const decodeFps = decodeMs > 0 ? decodedFrames / (decodeMs / 1000) : 0;
          const rafWindowMs = rafTimes.length > 1 ? rafTimes[rafTimes.length - 1] - rafTimes[0] : 0;
          const rafFps = rafWindowMs > 0 ? (rafTimes.length - 1) * 1000 / rafWindowMs : 0;
          const sourceFps = estimatedFrameMs > 0 ? 1000 / estimatedFrameMs : 0;
          const a = this.audio?.audioStats;
          const discLabel = a?.discontinuities ? ` · disc ${a.discontinuities}` : "";

          emitStatus({
            message: `WASM beta · ${this.renderer?.backend ?? "GL"} · ${queued.frame.width}×${queued.frame.height} · ${displayFps.toFixed(1)} display fps · ${sourceFps.toFixed(1)} source fps · ${rafFps.toFixed(1)} rAF fps · ${decodeFps.toFixed(1)} decode fps · render ${renderMsEma.toFixed(1)}ms · ${droppedFrames} dropped · q${frameQueue.length} · pf${prefetchQueue.length} · pre ${startupSkipped} · AV ${avDriftMs >= 0 ? "+" : ""}${avDriftMs.toFixed(0)}/${avDriftEma >= 0 ? "+" : ""}${avDriftEma.toFixed(0)}ms · init ${initialSyncMs >= 0 ? "+" : ""}${initialSyncMs.toFixed(0)}ms · audio ${((a?.aheadMs ?? 0) / 1000).toFixed(1)}s buffered · underruns ${a?.underruns ?? 0} · ${a?.channels ?? 0}ch · aq${a?.decoderQueue ?? 0} · vpk${compressedVideoQueue.length}${discLabel} · live HLS · ${this.audio?.status ?? "video only"}`,
            frames: presentedFrames,
            decodedFrames,
            droppedFrames,
            heldFrames,
            width: queued.frame.width,
            height: queued.frame.height,
            displayFps,
            sourceFps,
            rafFps,
            decodeFps,
            renderMs: renderMsEma,
            frameMs: estimatedFrameMs,
            queueDepth: frameQueue.length,
            prefetchedSegments: prefetchQueue.length,
            rendererBackend: this.renderer?.backend,
            avDriftMs,
            avDriftEma,
            pllSlewMs,
            initialSyncMs,
            startupSkipped,
            audioStats: a,
            compressedVideoPackets: compressedVideoQueue.length,
            deliveredSegments,
          });
        }
      }

      requestAnimationFrame(present);
    };
    requestAnimationFrame(present);

    emitStatus({
      message: `WASM beta: decoding H.264 (${this.renderer.backend}) · shared-clock source-cadence rAF queue · ${this.audio?.status ?? "video only"} · ${snapshot.segmentCount}-segment startup buffer${snapshot.seconds ? ` / ~${snapshot.seconds.toFixed(1)}s` : ""}`,
      width: stream.codecpar?.width,
      height: stream.codecpar?.height,
    });

    const enqueueDecoded = (frames: any[]): void => {
      decodedFrames += frames.length;
      for (const decoded of frames) {
        if (generation !== this.generation) return;
        const framePts = frameTimestamp(libav, decoded);
        const tbNum = decoded.time_base_num || stream.time_base_num;
        const tbDen = decoded.time_base_den || stream.time_base_den;
        const mediaSeconds = framePts !== null && tbNum && tbDen
          ? framePts * tbNum / tbDen
          : null;

        if (mediaSeconds !== null && Number.isFinite(mediaSeconds)) {
          if (lastMediaSeconds !== null) {
            const deltaMs = (mediaSeconds - lastMediaSeconds) * 1000;
            if (deltaMs >= 4 && deltaMs <= 250) {
              estimatedFrameMs = estimatedFrameMs * 0.85 + deltaMs * 0.15;
            }
          }
          lastMediaSeconds = mediaSeconds;
        }
        frameQueue.push({ frame: decoded, mediaSeconds });
      }
    };

    while (generation === this.generation) {
      while (this.isPaused && generation === this.generation) await waitForWork(200);
      if (generation !== this.generation) break;

      // Only decode small batches of compressed packets to keep a lean video
      // presentation cushion. Small batches (3 packets) keep worker turn-around
      // short so AAC demux is never starved and IPC bursts stay small.
      if (compressedVideoQueue.length && frameQueue.length < 10 && (syncState === "waiting" || !audioStream || (this.audio?.bufferedAheadSeconds ?? 0) >= (this.audio?.liveTargetLead ?? 1.2))) {
        const batch = compressedVideoQueue.splice(0, 3);
        for (const p of batch) compressedVideoBytes -= p.data?.byteLength || 0;
        const decodeStart = performance.now();
        const frames = await libav.ff_decode_multi(codecContext, packet, frame, batch, {
          fin: false,
          copyoutFrame: "video",
        });
        decodeMs += performance.now() - decodeStart;
        enqueueDecoded(frames);
        continue;
      }

      if (demuxEof) {
        if (!compressedVideoQueue.length && !decoderFlushed) {
          decoderFlushed = true;
          const decodeStart = performance.now();
          const frames = await libav.ff_decode_multi(codecContext, packet, frame, [], {
            fin: true,
            copyoutFrame: "video",
          });
          decodeMs += performance.now() - decodeStart;
          enqueueDecoded(frames);
        }
        if (!frameQueue.length && !compressedVideoQueue.length) {
          emitStatus({ message: "WASM beta: stream ended (HLS source reached EOF)" });
          break;
        }
        await waitForWork(50);
        continue;
      }

      // Read ahead until AAC has at least 0.8s scheduled. HLS segments deliver
      // interleaved video/audio in bursts, so decoding exactly one video queue
      // worth of packets is not enough to keep audio fed. Compressed H.264 is
      // cheap to queue; raw YUV420 is not. Bound the compressed queue to 12 MiB.
      const audioAhead = this.audio?.bufferedAheadSeconds ?? 0;
      const needsAudio = !!audioStream && syncState !== "waiting";
      const shouldReadAhead = syncState === "waiting" || (needsAudio && audioAhead < (this.audio?.liveTargetLead ?? 1.2));
      const videoNeedsPackets = compressedVideoQueue.length < 12 && frameQueue.length < 14;

      if (compressedVideoBytes >= 12 * 1024 * 1024 ||
          (!shouldReadAhead && !videoNeedsPackets)) {
        await waitForWork(50);
        continue;
      }

      const [result, packets] = await libav.ff_read_frame_multi(formatContext, packet, { limit: 64 * 1024 });
      if (generation !== this.generation) break;

      if (audioStream && audioIndex >= 0 && this.audio) {
        try {
          if (liveAudioDecoder) {
            const decoded = await libav.ff_decode_multi(liveAudioDecoder.context, liveAudioDecoder.packet, liveAudioDecoder.frame, packets[audioIndex] || [], { fin: false });
            for (const sample of decoded) {
              const pts = frameTimestamp(libav, sample);
              if (pts !== null) this.audio.pushPcm(sample, pts * (sample.time_base_num || audioStream.time_base_num || 1) / (sample.time_base_den || audioStream.time_base_den || 1));
            }
          }
        } catch (error) {
          this.audio.disable(`native audio failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      const videoPackets = packets[videoIndex] || [];
      for (const p of videoPackets) {
        compressedVideoQueue.push(p);
        compressedVideoBytes += p.data?.byteLength || 0;
      }
      if (result === libav.AVERROR_EOF) demuxEof = true;
    }
  }

  /**
   * Play a progressive MP4 through random-access Range reads. The H.264 build
   * includes the mp4 demuxer; block reads let libav pull the moov atom wherever
   * it sits and seek without downloading the whole file.
   */
  async loadMp4(url: string, startAt = 0): Promise<void> {
    this.stop();
    const generation = this.generation;
    const abortController = new AbortController();
    this.abortController = abortController;
    const { signal } = abortController;
    this.mediaDuration = 0;
    this.mediaTime = 0;
    this.seekSeconds = startAt > 1 ? startAt : null;

    this.audio = new NativeAacAudio(this.isMuted);
    emitStatus({ message: "WASM beta: opening movie…" });
    await loadLibAV();
    if (generation !== this.generation) return;

    const factory = window.LibAV?.LibAV;
    if (!factory) throw new Error("libav.js loaded without LibAV factory");
    this.renderer ??= new YuvRenderer(this.canvas);
    const libav = await factory();
    if (generation !== this.generation) {
      libav.terminate?.();
      return;
    }
    this.libav = libav;

    const fileSize = await movieByteLength(url, signal);
    if (generation !== this.generation || signal.aborted) return;
    const readerName = `wasm-mp4-${generation}.mp4`;
    // Coalesce libav's small random reads into bounded 2 MiB HTTP ranges.
    // Keep the next range in flight while the demuxer consumes the current one.
    const chunkSize = 2 * 1024 * 1024;
    const chunks = new Map<number, Promise<Uint8Array>>();
    const getChunk = (offset: number): Promise<Uint8Array> => {
      let pending = chunks.get(offset);
      if (!pending) {
        pending = (async () => {
          const end = Math.min(fileSize - 1, offset + chunkSize - 1);
          const response = await fetch(url, {
            headers: { Range: `bytes=${offset}-${end}` }, cache: "no-store", signal,
          });
          if (response.status !== 206) {
            await response.body?.cancel();
            throw new Error(`movie Range request returned HTTP ${response.status}, expected 206`);
          }
          return new Uint8Array(await response.arrayBuffer());
        })();
        chunks.set(offset, pending);
        void pending.catch(() => chunks.delete(offset));
        while (chunks.size > 8) chunks.delete(chunks.keys().next().value!);
      }
      return pending;
    };
    libav.onblockread = async (name: string, pos: number, len: number) => {
      if (name !== readerName || signal.aborted) return;
      const offset = Math.floor(pos / chunkSize) * chunkSize;
      const data = await getChunk(offset);
      for (let ahead = 1; ahead <= 3; ahead++) {
        if (offset + ahead * chunkSize < fileSize) void getChunk(offset + ahead * chunkSize).catch(() => {});
      }
      const length = Math.max(1, Number(len) || 65536);
      await libav.ff_block_reader_dev_send(name, pos, data.subarray(pos - offset, pos - offset + length));
    };
    await libav.mkblockreaderdev(readerName, fileSize);
    if (generation !== this.generation || signal.aborted) return;

    emitStatus({ message: `WASM beta: demuxing · ${(fileSize / 1024 / 1024).toFixed(0)} MiB` });
    const [formatContext, streams] = await libav.ff_init_demuxer_file(readerName);
    if (generation !== this.generation) return;

    const videoType = typeof libav.AVMEDIA_TYPE_VIDEO === "number" ? libav.AVMEDIA_TYPE_VIDEO : 0;
    const videoIndex = streams.findIndex((candidate: any) => Number(candidate.codec_type) === videoType);
    if (videoIndex < 0) throw new Error("No video stream in movie");
    const stream = streams[videoIndex];
    const audioType = typeof libav.AVMEDIA_TYPE_AUDIO === "number" ? libav.AVMEDIA_TYPE_AUDIO : 1;
    // Prefer an audio stream we can decode; Matroska often lists TrueHD first
    // and includes an AC-3 compatibility track after it.
    let audioIndex = -1;
    let audioCodec = "";
    for (let i = 0; i < streams.length; i++) {
      if (Number(streams[i].codec_type) !== audioType) continue;
      const name = String(await libav.avcodec_get_name(streams[i].codec_id) || "");
      if (audioIndex < 0 || ["aac", "mp3", "mp2", "opus", "ac3", "eac3", "flac"].includes(name)) {
        audioIndex = i;
        audioCodec = name;
      }
      if (["aac", "mp3", "mp2", "opus", "ac3", "eac3", "flac"].includes(name)) break;
    }
    this.audioCodec = audioCodec || "none";
    const audioStream = audioIndex >= 0 ? streams[audioIndex] : null;
    const videoCodec = String(await libav.avcodec_get_name(stream.codec_id) || "video");
    const container = (url.split("?")[0].split(".").pop() || "file").split("/").pop() || "file";
    const hevc = /hevc|h265/i.test(videoCodec);
    this.audioCodec = audioCodec || "none";
    const codecLabel = [videoCodec.toUpperCase(), audioCodec ? audioCodec.toUpperCase() : "", container.toUpperCase()]
      .filter(Boolean)
      .join(" · ") + (hevc ? " · may be slow" : "");
    window.dispatchEvent(new CustomEvent("wasm:codec", { detail: { label: codecLabel, video: videoCodec, audio: audioCodec } }));
    let audioDecoder: { context: any; packet: any; frame: any } | null = null;
    const libavAudio = ["mp3", "mp2", "opus", "ac3", "eac3", "flac"].includes(audioCodec);
    if (this.audio && audioStream && audioCodec === "aac") {
      try {
        const audioCodecpar = await libav.ff_copyout_codecpar(audioStream.codecpar);
        await this.audio.prepare(audioCodec, audioCodecpar, "mp4");
      } catch (error) {
        this.audio.disable(`native audio setup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (audioStream && libavAudio) {
      this.audio?.disable(`${audioCodec} via libav`);
      try {
        const [, audioContext, audioPacket, audioFrame] = await libav.ff_init_decoder(audioStream.codec_id, {
          codecpar: audioStream.codecpar,
        });
        audioDecoder = { context: audioContext, packet: audioPacket, frame: audioFrame };
        if (!this.audio?.audioContext || !this.audio.outputGain) throw new Error("Web Audio unavailable");
        this.pcm = new PcmOutput(this.isMuted, this.audio.audioContext, this.audio.outputGain);
      } catch (error) {
        emitStatus({ message: `Audio decoder failed (${audioCodec}): ${error instanceof Error ? error.message : String(error)}` });
      }
    } else if (audioStream) {
      this.audio?.disable(`audio ${audioCodec || "unknown"} not decoded`);
    } else {
      this.audio?.disable("no audio track");
    }

    const tbNum = stream.time_base_num || 1;
    const tbDen = stream.time_base_den || 1;
    // libav.js already converts AVStream.duration into seconds.
    const saneDuration = (value: number): number =>
      Number.isFinite(value) && value > 0.05 && value < 48 * 3600 ? value : 0;
    const durationLow = await libav.AVFormatContext_duration(formatContext);
    const durationHigh = await libav.AVFormatContext_durationhi(formatContext);
    const formatDuration = libav.i64tof64(durationLow, durationHigh) / 1_000_000;
    this.mediaDuration = saneDuration(Number(stream.duration))
      || saneDuration(Number(stream.duration_time_base) * tbNum / tbDen)
      || saneDuration(formatDuration);

    const [, codecContext, packet, frame] = await libav.ff_init_decoder(stream.codec_id, {
      codecpar: stream.codecpar,
      time_base: [tbNum, tbDen],
    });

    const queue: Array<{ frame: any; mediaSeconds: number | null; web?: boolean }> = [];
    let webDecoder: VideoDecoder | null = null;
    let webFailed = false;
    let decoderEpoch = 0;
    let webConfig: VideoDecoderConfig | null = null;
    const enqueue = (item: { frame: any; mediaSeconds: number | null; web?: boolean }) => {
      const index = queue.findIndex(other => item.mediaSeconds !== null && (other.mediaSeconds === null || item.mediaSeconds < other.mediaSeconds));
      if (index < 0) queue.push(item); else queue.splice(index, 0, item);
    };
    const clearQueue = () => { for (const item of queue) if (item.web) item.frame.close(); queue.length = 0; };
    const codecpar = await libav.ff_copyout_codecpar(stream.codecpar);
    const extra = codecpar.extradata as Uint8Array | undefined;
    const decoderPreference = localStorage.getItem("tesla-iptv.decoder") || "auto";
    // HEVCDecoderConfigurationRecord supplies the RFC 6381 profile, compatibility,
    // tier, level and constraint fields required by WebCodecs (hvc1 format).
    let webCodec = "";
    if (extra && extra[0] === 1 && videoCodec === "h264" && extra.length >= 4) {
      webCodec = `avc1.${Array.from(extra.slice(1, 4), (n: number) => n.toString(16).padStart(2, "0")).join("")}`;
    } else if (extra && extra[0] === 1 && videoCodec === "hevc" && extra.length >= 23) {
      const space = ["", "A", "B", "C"][extra[1] >> 6];
      const profile = extra[1] & 31;
      let compatibility = 0;
      for (let bit = 0; bit < 32; bit++) {
        if (extra[2 + (bit >> 3)] & (0x80 >> (bit & 7))) compatibility += 2 ** bit;
      }
      const constraints = Array.from(extra.slice(6, 12));
      while (constraints.length && constraints[constraints.length - 1] === 0) constraints.pop();
      const suffix = constraints.map(n => `.${n.toString(16).toUpperCase().padStart(2, "0")}`).join("");
      webCodec = `hvc1.${space}${profile}.${compatibility.toString(16).toUpperCase()}.${extra[1] & 32 ? "H" : "L"}${extra[12]}${suffix}`;
    }
    if (decoderPreference !== "software" && webCodec && typeof VideoDecoder !== "undefined" && extra) {
      const codec = webCodec;
      let config: VideoDecoderConfig = { codec, description: extra, hardwareAcceleration: "prefer-hardware" };
      try {
        if (!(await VideoDecoder.isConfigSupported(config)).supported) config = { ...config, hardwareAcceleration: "no-preference" };
        if ((await VideoDecoder.isConfigSupported(config)).supported) {
          const epoch = decoderEpoch;
          webDecoder = new VideoDecoder({ output: frame => {
            if (generation !== this.generation || epoch !== decoderEpoch) { frame.close(); return; }
            enqueue({ frame, mediaSeconds: frame.timestamp / 1e6, web: true });
          }, error: () => { webFailed = true; } });
          webDecoder.configure(config);
          webConfig = config;
        }
      } catch { webDecoder?.close(); webDecoder = null; }
    }
    if (decoderPreference === "hardware" && !webDecoder) {
      this.stop();
      throw new Error("WebCodecs decoder unavailable; choose Auto or Software");
    }
    const decoderName = () => webDecoder ? "WebCodecs" : "libav";
    let anchorMedia: number | null = null;
    let anchorWall = 0;
    let presented = false;
    let demuxEof = false;
    let lastProgressAt = 0;
    let displayed = 0;
    let dropped = 0;
    let statsStart = performance.now();
    let avOffset: number | null = null;
    let pausedAt: number | null = null;

    const applySeek = async (): Promise<void> => {
      if (this.seekSeconds === null) return;
      const target = this.seekSeconds;
      this.seekSeconds = null;
      const ts = Math.max(0, Math.round(target * tbDen / tbNum));
      const flags = typeof libav.AVSEEK_FLAG_BACKWARD === "number" ? libav.AVSEEK_FLAG_BACKWARD : 1;
      // libav.js takes a 64-bit timestamp as (low, high) before the flags.
      const seekResult = await libav.av_seek_frame(formatContext, videoIndex, ts >>> 0, Math.floor(ts / 4294967296), flags);
      if (typeof seekResult === "number" && seekResult < 0) {
        throw new Error(`av_seek_frame ${seekResult}`);
      }
      await libav.avcodec_flush_buffers(codecContext);
      if (audioDecoder) await libav.avcodec_flush_buffers(audioDecoder.context);
      this.pcm?.reset();
      clearQueue();
      if (webDecoder && webDecoder.state !== "closed") { webDecoder.reset(); webDecoder.configure(webConfig!); }
      anchorMedia = null;
      this.mediaTime = target;
    };

    const present = (now: number) => {
      if (generation !== this.generation) return;
      if (this.isPaused) pausedAt ??= now;
      else if (pausedAt !== null) { anchorWall += now - pausedAt; pausedAt = null; }
      const dueFor = (media: number | null): number => {
        if (media === null || anchorMedia === null) return now;
        return this.pcm?.targetWallMs(media) ?? this.audio?.targetWallMs(media) ?? anchorWall + (media - anchorMedia) * 1000;
      };
      if (!this.isPaused && queue.length) {
        while (queue.length > 1 && anchorMedia !== null && queue[1].mediaSeconds !== null &&
          dueFor(queue[1].mediaSeconds) < now - 40) {
          const discarded = queue.shift();
          if (discarded?.web) discarded.frame.close();
          dropped++;
        }
        const head = queue[0];
        const media = head.mediaSeconds;
        if (anchorMedia === null || media === null) {
          anchorMedia = media ?? 0;
          anchorWall = now + 100;
          if (!this.pcm && audioCodec === "aac") this.audio?.setMasterClock(anchorMedia, anchorWall);
        }
        const due = dueFor(media);
        if (now + 12 >= due) {
          queue.shift();
          if (head.web) { try { this.renderer?.renderVideoFrame(head.frame); } finally { head.frame.close(); } }
          else this.renderer?.render(head.frame);
          displayed++;
          avOffset = (this.pcm?.targetWallMs(media ?? 0) ?? this.audio?.targetWallMs(media ?? 0)) != null ? now - due : null;
          if (media !== null) this.mediaTime = media;
          if (!presented) {
            presented = true;
            window.dispatchEvent(new CustomEvent("wasm:media"));
          }
        }
      }
      if (now - lastProgressAt > 250) {
        lastProgressAt = now;
        emitStatus({ message: `${codecLabel} · ${decoderName()} · ${(displayed / Math.max(0.001, (now - statsStart) / 1000)).toFixed(1)} fps · ${dropped} dropped`, frames: displayed, displayFps: displayed / Math.max(0.001, (now - statsStart) / 1000), droppedFrames: dropped, decoder: decoderName(), avOffsetMs: avOffset, queueDepth: queue.length, decodeQueue: webDecoder?.decodeQueueSize || 0 });
        window.dispatchEvent(new CustomEvent("wasm:progress", {
          detail: { current: this.mediaTime, duration: this.mediaDuration },
        }));
      }
      if (generation === this.generation) requestAnimationFrame(present);
    };
    requestAnimationFrame(present);

    while (generation === this.generation && !signal.aborted) {
      if (webFailed) {
        if (decoderPreference === "hardware") {
          this.stop();
          throw new Error("WebCodecs decoder failed; choose Auto or Software");
        }
        decoderEpoch++;
        if (webDecoder && webDecoder.state !== "closed") webDecoder.close();
        webDecoder = null;
        webFailed = false;
        this.seekSeconds = this.mediaTime;
      }
      if (this.isPaused && this.seekSeconds === null) {
        await sleep(40, signal);
        continue;
      }
      if (this.seekSeconds !== null) {
        try {
          await applySeek();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          emitStatus({ message: `WASM seek failed: ${message}` });
        }
        continue;
      }
      if (queue.length + (webDecoder?.decodeQueueSize || 0) >= 48) {
        await sleep(20, signal);
        continue;
      }
      const [result, packets] = await libav.ff_read_frame_multi(formatContext, packet, { limit: 256 * 1024 });
      if (generation !== this.generation) break;
      const audioPackets = packets[audioIndex] || [];
      if (audioDecoder && this.pcm && audioPackets.length) {
        try {
          const samples = await libav.ff_decode_multi(
            audioDecoder.context,
            audioDecoder.packet,
            audioDecoder.frame,
            audioPackets,
            {},
          );
          for (const sample of samples) {
            const pts = frameTimestamp(libav, sample);
            const media = pts === null ? null : pts * (sample.time_base_num || audioStream.time_base_num || 1) / (sample.time_base_den || audioStream.time_base_den || 1);
            this.pcm.push(sample, media);
          }
        } catch (error) {
          this.pcm.stop();
          this.pcm = null;
          audioDecoder = null;
          emitStatus({ message: `Audio decode failed: ${error instanceof Error ? error.message : String(error)}` });
        }
      } else if (audioStream && this.audio && audioCodec === "aac") {
        try {
          await this.audio.pushPackets(audioPackets, audioStream, libav);
        } catch (error) {
          this.audio.disable(`native audio failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const videoPackets = packets[videoIndex] || [];
      if (videoPackets.length) {
        if (webDecoder) {
          try {
            for (const pkt of videoPackets) {
              while (webDecoder && webDecoder.decodeQueueSize >= 16 && generation === this.generation && !signal.aborted) await sleep(5, signal);
              if (!webDecoder || generation !== this.generation || signal.aborted) break;
              const timestamp = packetTimestampUs(libav, pkt, stream);
              if (timestamp === null) continue;
              webDecoder.decode(new EncodedVideoChunk({ type: (pkt.flags & 1) ? "key" : "delta", timestamp, data: pkt.data }));
            }
          } catch { webFailed = true; }
        } else {
          const frames = await libav.ff_decode_multi(codecContext, packet, frame, videoPackets, { copyoutFrame: "video" });
          for (const decoded of frames) {
            const pts = frameTimestamp(libav, decoded);
            enqueue({ frame: decoded, mediaSeconds: pts !== null && tbDen ? pts * tbNum / tbDen : null });
          }
        }
      }
      if (result === libav.AVERROR_EOF && !videoPackets.length) {
        if (webDecoder && webDecoder.state === "configured") await webDecoder.flush().catch(() => { webFailed = true; });
        if (webFailed) continue;
        while (queue.length && generation === this.generation && !signal.aborted) await sleep(20, signal);
        emitStatus({ message: "WASM beta: movie ended" });
        break;
      }
    }
    if (webDecoder && webDecoder.state !== "closed") webDecoder.close();
    clearQueue();
  }
}

/** Schedules libav-decoded PCM through WebAudio. */
class PcmOutput {
  private context: AudioContext | null = null;
  private gain: GainNode | null = null;
  private nextTime = 0;
  private sources: AudioBufferSourceNode[] = [];
  private anchorMedia: number | null = null;
  private anchorContext = 0;

  constructor(_muted: boolean, context: AudioContext, gain: GainNode) {
    this.context = context;
    this.gain = gain;
    this.nextTime = context.currentTime;
    void context.resume().catch(() => {});
  }

  get audioContext(): AudioContext | null { return this.context; }

  resume(): void { void this.context?.resume().catch(() => {}); }

  suspend(): void { void this.context?.suspend().catch(() => {}); }

  setMuted(muted: boolean): void {
    if (this.gain) this.gain.gain.value = muted ? 0 : 1;
  }

  reset(): void {
    for (const source of this.sources) {
      try { source.stop(); } catch { /* already ended */ }
    }
    this.sources = [];
    this.anchorMedia = null;
    if (this.context) this.nextTime = this.context.currentTime;
  }

  stop(): void {
    this.reset();
    this.context = null;
    this.gain = null;
  }

  targetWallMs(media: number): number | null {
    const context = this.context;
    if (!context || context.state !== "running" || this.anchorMedia === null) return null;
    const now = performance.now();
    const timestamp = context.getOutputTimestamp?.();
    const speaker = timestamp && (timestamp.contextTime ?? 0) > 0 && (timestamp.performanceTime ?? 0) > 0
      ? timestamp.contextTime! + (now - timestamp.performanceTime!) / 1000
      : context.currentTime - Math.max(0, Math.min(0.5, (context.baseLatency || 0) + (context.outputLatency || 0)));
    return now + (this.anchorContext + media - this.anchorMedia - speaker) * 1000;
  }

  push(frame: { format?: number; data?: any; nb_samples?: number; channels?: number; sample_rate?: number }, media: number | null): void {
    if (!this.context || !this.gain || !frame?.nb_samples || !frame.data) return;
    const samples = frame.nb_samples;
    const planar = Array.isArray(frame.data);
    const channels = frame.channels || (planar ? frame.data.length : 1);
    const rate = frame.sample_rate || 48000;
    const planes = Array.from({ length: channels }, () => new Float32Array(samples));
    // FFmpeg AVSampleFormat: packed and planar variants share a sample type.
    const format = frame.format;
    const scale = format === 1 || format === 6 ? 32768
      : format === 2 || format === 7 ? 2147483648 : 1;
    for (let channel = 0; channel < channels; channel++) {
      const out = planes[channel];
      const source = planar ? frame.data[channel] : frame.data;
      if (!source) continue;
      for (let i = 0; i < samples; i++) {
        const value = source[planar ? i : i * channels + channel];
        // U8 is unsigned; integer formats are signed. Float and double are
        // already normalized. Unsupported formats fail audibly rather than
        // silently producing invalid samples.
        if (format === 0 || format === 5) out[i] = (value - 128) / 128;
        else if ([1, 2, 3, 4, 6, 7, 8, 9].includes(format ?? -1)) out[i] = value / scale;
        else throw new Error(`Unsupported PCM sample format ${format}`);
      }
    }
    const buffer = stereoBuffer(this.context, planes, samples, rate);
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.gain);
    const start = Math.max(this.context.currentTime + 0.05, this.nextTime);
    if (this.anchorMedia === null && media !== null && Number.isFinite(media)) {
      this.anchorMedia = media;
      this.anchorContext = start;
    }
    node.start(start);
    this.nextTime = start + samples / rate;
    this.sources.push(node);
    node.onended = () => {
      const index = this.sources.indexOf(node);
      if (index >= 0) this.sources.splice(index, 1);
    };
  }
}

async function movieByteLength(url: string, signal: AbortSignal): Promise<number> {
  const response = await fetch(url, {
    headers: { Range: "bytes=0-0" },
    cache: "no-store",
    signal,
  });
  if (response.status !== 206) {
    await response.body?.cancel();
    throw new Error(`movie Range request returned HTTP ${response.status}, expected 206`);
  }
  const total = Number((response.headers.get("content-range") || "").split("/")[1]);
  if (Number.isFinite(total) && total > 0) return total;
  const length = Number(response.headers.get("content-length"));
  if (response.ok && Number.isFinite(length) && length > 1) return length;
  throw new Error("relay did not report the movie size");
}
