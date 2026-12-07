import Hls from "hls.js";

export type RenderMode = "video" | "canvas";

/**
 * Plays an HLS (or native) stream into a <video> element and optionally blits
 * frames onto a <canvas>.
 *
 * In "canvas" mode the <video> is pushed off-screen but keeps playing
 * (audio + decode continue); we drawImage() its current frame to a visible
 * canvas every animation frame. Because the visible surface is a canvas — not
 * a video element — Tesla's in-motion video suppression does not apply to it.
 */
export class Player {
  mode: RenderMode = "video";

  private videoElement: HTMLVideoElement | null = null;
  private mutedValue = false;
  private get video(): HTMLVideoElement {
    if (!this.videoElement) {
      this.videoElement = this.createVideo();
      this.videoElement.muted = this.mutedValue;
    }
    return this.videoElement;
  }
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private hls: Hls | null = null;
  private raf = 0;
  private vfc = 0;
  private cssWidth = 0;
  private cssHeight = 0;
  private resizeObserver: ResizeObserver | null = null;
  private lastUrl: string | null = null;
  private alive = false;

  constructor(private createVideo: () => HTMLVideoElement, canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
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
  }

  get url(): string | null {
    return this.lastUrl;
  }

  private fail(detail: unknown): void {
    if (!this.alive) return;
    window.dispatchEvent(new CustomEvent("player:error", { detail }));
  }

  load(url: string): void {
    this.stop();
    this.alive = true;
    this.lastUrl = url;
    const v = this.video;

    if (Hls.isSupported()) {
      const hls = new Hls({
        // Live-tolerant defaults; works for VOD too.
        maxBufferLength: 30,
      });
      this.hls = hls;
      let mediaRetried = false;
      hls.loadSource(url);
      hls.attachMedia(v);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!this.alive) return;
        void v.play().catch(() => {
          // Unmuted autoplay was blocked (play() runs after the manifest
          // fetch, outside the click gesture). Retry muted so the picture
          // still starts; the user unmutes from the controls.
          v.muted = true;
          void v.play().catch(() => {});
        });
      });
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!this.alive || !data.fatal) return;
        // One in-player recovery for a decode glitch. Network failures,
        // including mixed-content blocks, surface so the page can try the relay.
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRetried) {
          mediaRetried = true;
          hls.recoverMediaError();
          return;
        }
        this.fail(data);
      });
    } else if (v.canPlayType("application/vnd.apple.mpegurl")) {
      v.src = url;
      v.onerror = () => this.fail({ message: "video load failed" });
      v.addEventListener("loadedmetadata", () => {
        if (!this.alive) return;
        void v.play().catch(() => {
          v.muted = true;
          void v.play().catch(() => {});
        });
      }, { once: true });
    } else {
      this.fail({ message: "HLS not supported" });
    }

    // Re-apply the current render mode: stop() above cancelled the canvas blit.
    this.setMode(this.mode);
  }

  /** Progressive MP4/M4V. The URL is already relayed; do not run it through hls.js. */
  loadFile(url: string, startSec = 0): void {
    this.stop();
    this.alive = true;
    this.lastUrl = url;
    const v = this.video;
    const start = () => {
      if (!this.alive) return;
      if (startSec > 1 && Number.isFinite(v.duration) && startSec < v.duration - 2) {
        try {
          v.currentTime = startSec;
        } catch {
          // The browser can reject a seek before the media is seekable.
        }
      }
      void v.play().catch(() => {
        v.muted = true;
        void v.play().catch(() => {});
      });
    };
    v.onerror = () => this.fail({ message: "video load failed" });
    v.onloadedmetadata = start;
    v.src = url;
    this.setMode(this.mode);
  }

  setMode(mode: RenderMode): void {
    this.mode = mode;
    this.videoElement?.classList.toggle("offscreen", mode === "canvas");
    this.canvas.classList.toggle("active", mode === "canvas");
    if (mode === "canvas" && this.videoElement) this.startBlit();
    else this.stopBlit();
  }

  private drawFrame(): void {
    const v = this.video;
    const c = this.canvas;
    const ctx = this.ctx;
    if (!ctx) return;

    if (this.cssWidth <= 0 || this.cssHeight <= 0) {
      this.cssWidth = c.clientWidth;
      this.cssHeight = c.clientHeight;
    }
    const w = this.cssWidth;
    const h = this.cssHeight;
    if (w > 0 && h > 0 && v.videoWidth > 0 && v.videoHeight > 0) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pw = Math.round(w * dpr);
      const ph = Math.round(h * dpr);
      if (c.width !== pw || c.height !== ph) {
        c.width = pw;
        c.height = ph;
      }
      // Contain-fit the frame, letterboxed on black.
      const s = Math.min(pw / v.videoWidth, ph / v.videoHeight);
      const dw = v.videoWidth * s;
      const dh = v.videoHeight * s;
      const dx = (pw - dw) / 2;
      const dy = (ph - dh) / 2;
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, pw, ph);
      ctx.drawImage(v, dx, dy, dw, dh);
    }
  }

  private startBlit(): void {
    this.stopBlit();
    const v = this.video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    };
    if (!this.ctx) return;

    if (typeof v.requestVideoFrameCallback === "function") {
      this.drawFrame();
      const onFrame = () => {
        this.drawFrame();
        this.vfc = v.requestVideoFrameCallback!(onFrame);
      };
      this.vfc = v.requestVideoFrameCallback(onFrame);
      return;
    }

    const blit = () => {
      this.drawFrame();
      this.raf = requestAnimationFrame(blit);
    };
    this.raf = requestAnimationFrame(blit);
  }

  private stopBlit(): void {
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    if (this.vfc) {
      const v = this.video as HTMLVideoElement & {
        cancelVideoFrameCallback?: (id: number) => void;
      };
      v.cancelVideoFrameCallback?.(this.vfc);
      this.vfc = 0;
    }
    if (this.ctx) {
      this.ctx.fillStyle = "#000";
      this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  play(): void {
    if (this.videoElement) void this.videoElement.play().catch(() => {});
  }

  pause(): void {
    this.videoElement?.pause();
  }

  toggle(): void {
    if (this.paused) this.play();
    else this.pause();
  }

  get paused(): boolean {
    return this.videoElement?.paused ?? true;
  }

  setMuted(m: boolean): void {
    this.mutedValue = m;
    if (this.videoElement) this.videoElement.muted = m;
  }

  get muted(): boolean {
    return this.videoElement?.muted ?? this.mutedValue;
  }

  stop(): void {
    this.alive = false;
    this.stopBlit();
    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }
    const v = this.videoElement;
    if (!v) return;
    this.mutedValue = v.muted;
    v.onerror = null;
    v.pause();
    v.removeAttribute("src");
    v.load();
    v.remove();
    this.videoElement = null;
  }
}
