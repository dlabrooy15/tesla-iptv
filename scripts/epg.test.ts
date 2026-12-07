import assert from "node:assert/strict";
import test from "node:test";
import {
  EpgCache,
  decodeEpgText,
  epgLine,
  formatEpgRange,
  nowAndNext,
  parseShortEpg,
  xtreamStreamId,
} from "../src/epg.ts";

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

const now = Date.parse("2026-12-07T18:10:00Z");

test("short EPG decodes base64 and prefers unix timestamps", () => {
  const programs = parseShortEpg({
    epg_listings: [
      {
        title: b64("FOX News Live"),
        description: b64("The day's news."),
        start: "2026-12-07 18:00:00",
        end: "2026-12-07 19:00:00",
        start_timestamp: String(Date.parse("2026-12-07T18:00:00Z") / 1000),
        stop_timestamp: String(Date.parse("2026-12-07T19:00:00Z") / 1000),
      },
      {
        title: b64("The Journal"),
        description: b64("Later."),
        start_timestamp: String(Date.parse("2026-12-07T19:00:00Z") / 1000),
        stop_timestamp: String(Date.parse("2026-12-07T20:00:00Z") / 1000),
      },
    ],
  });
  assert.equal(programs.length, 2);
  assert.equal(programs[0].title, "FOX News Live");
  assert.equal(programs[0].description, "The day's news.");
  assert.equal(programs[0].start, Date.parse("2026-12-07T18:00:00Z"));
  assert.equal(epgLine(programs, now), "FOX News Live · The Journal");
  assert.equal(nowAndNext(programs, now).now?.title, "FOX News Live");
  assert.equal(xtreamStreamId("x963330"), "963330");
  assert.equal(xtreamStreamId("ch1"), null);
  assert.equal(decodeEpgText("Already plain"), "Already plain");
});

test("guide times format in an explicit time zone", () => {
  const start = Date.parse("2026-12-07T18:00:00Z");
  const end = Date.parse("2026-12-07T19:00:00Z");
  assert.equal(formatEpgRange(start, end, "UTC", "en-US"), "6:00 PM – 7:00 PM");
  assert.equal(formatEpgRange(start, end, "America/New_York", "en-US"), "1:00 PM – 2:00 PM");
});

test("EPG cache lasts ten minutes and drops when the current show ends", () => {
  const cache = new EpgCache();
  const programs = parseShortEpg({
    epg_listings: [{
      title: b64("Now"),
      description: "",
      start_timestamp: String((now - 60_000) / 1000),
      stop_timestamp: String((now + 30 * 60_000) / 1000),
    }],
  });
  cache.remember("7", programs, now);
  assert.equal(cache.peek("7", now + 5 * 60_000)?.[0].title, "Now");
  assert.equal(cache.peek("7", now + 11 * 60_000), null);
  assert.equal(cache.peek("7", now + 31 * 60_000), null);
});
