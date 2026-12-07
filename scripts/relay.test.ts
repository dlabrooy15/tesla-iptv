import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_RELAY,
  LS_RELAY,
  playbackTarget,
  readRelayBase,
  relayedUrl,
  relayNeeded,
  rememberRelay,
  resolveMediaUrl,
  relayLogo,
  writeRelayBase,
} from "../src/relay.ts";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear() {
      values.clear();
    },
    getItem(key: string) {
      return values.has(key) ? values.get(key)! : null;
    },
    key(index: number) {
      return [...values.keys()][index] ?? null;
    },
    removeItem(key: string) {
      values.delete(key);
    },
    setItem(key: string, value: string) {
      values.set(key, value);
    },
  };
}

const channel = "https://panel.example/live/demo/secret/963330.m3u8";

test("unset relay setting uses the public worker and blank disables it", () => {
  const storage = memoryStorage();
  assert.equal(readRelayBase(storage), DEFAULT_RELAY);
  writeRelayBase(storage, DEFAULT_RELAY);
  assert.equal(storage.getItem(LS_RELAY), null);
  writeRelayBase(storage, "");
  assert.equal(readRelayBase(storage), "");
  writeRelayBase(storage, "https://relay.example/");
  assert.equal(readRelayBase(storage), "https://relay.example");
});

test("relay URL wraps an absolute stream once", () => {
  const once = relayedUrl(DEFAULT_RELAY, channel);
  assert.equal(once, `${DEFAULT_RELAY}/?u=${encodeURIComponent(channel)}`);
  assert.equal(relayedUrl(DEFAULT_RELAY, once), once);
  assert.equal(relayedUrl("", channel), channel);
  assert.deepEqual(playbackTarget(DEFAULT_RELAY, channel, false), { url: channel, viaRelay: false });
  assert.deepEqual(playbackTarget(DEFAULT_RELAY, channel, true), { url: once, viaRelay: true });
  assert.deepEqual(playbackTarget("", channel, true), { url: channel, viaRelay: false });
});

test("remembered channels skip the direct attempt", () => {
  const storage = memoryStorage();
  assert.equal(relayNeeded(storage, channel), false);
  rememberRelay(storage, channel);
  rememberRelay(storage, channel);
  assert.equal(relayNeeded(storage, channel), true);
  assert.equal(relayNeeded(storage, channel + "/other"), false);
});

test("relayed playlists keep segment and variant fetches on the relay", () => {
  const playlist = relayedUrl(DEFAULT_RELAY, "http://206.212.248.89/play/hls/news.m3u8");
  const segment = resolveMediaUrl(playlist, playlist, "seg-1.ts");
  assert.equal(
    segment,
    relayedUrl(DEFAULT_RELAY, "http://206.212.248.89/play/hls/seg-1.ts"),
  );
  const already = relayedUrl(DEFAULT_RELAY, "http://206.212.248.89/play/hls/seg-2.ts");
  assert.equal(resolveMediaUrl(playlist, playlist, already), already);
  const variant = resolveMediaUrl(playlist, playlist, "http://206.212.248.89/play/hls/hi.m3u8");
  assert.equal(variant, relayedUrl(DEFAULT_RELAY, "http://206.212.248.89/play/hls/hi.m3u8"));
  assert.equal(resolveMediaUrl(channel, channel, "seg-1.ts"), "https://panel.example/live/demo/secret/seg-1.ts");
});

test("only plain-http logos are rewritten", () => {
  assert.equal(relayLogo(DEFAULT_RELAY, "http://cdn.example/logo.png"), relayedUrl(DEFAULT_RELAY, "http://cdn.example/logo.png"));
  assert.equal(relayLogo(DEFAULT_RELAY, "https://cdn.example/logo.png"), "https://cdn.example/logo.png");
  assert.equal(relayLogo("", "http://cdn.example/logo.png"), "http://cdn.example/logo.png");
  assert.equal(relayLogo(DEFAULT_RELAY, undefined), undefined);
});
