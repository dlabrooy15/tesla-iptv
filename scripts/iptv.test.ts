import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import test from "node:test";
import {
  base64urlEncode,
  categoryBlocked,
  channelsFromXtream,
  decodeXtreamToken,
  encodeXtreamToken,
  episodesFromSeriesInfo,
  fetchVodTitles,
  fetchXtreamLive,
  parseM3U,
  playableExtension,
  readProgress,
  titlesFromVodStreams,
  writeProgress,
  xtreamAssetUrl,
  xtreamLiveUrl,
} from "../src/iptv.ts";

const demo = {
  server: "http://panel.example:8080/",
  username: "demo",
  password: "p@ss/word",
};

test("parseM3U keeps a normal entry and a title that contains commas", () => {
  const text = [
    "#EXTM3U",
    '#EXTINF:-1 tvg-logo="http://img.example/a.png" group-title="News",Example',
    "http://stream.example/a.m3u8",
    '#EXTINF:-1 group-title="Sports",Game, Night',
    "http://stream.example/g.m3u8",
    "",
  ].join("\n");
  const channels = parseM3U(text);
  assert.equal(channels.length, 2);
  assert.deepEqual(
    { name: channels[0].name, logo: channels[0].logo, group: channels[0].group, url: channels[0].url },
    {
      name: "Example",
      logo: "http://img.example/a.png",
      group: "News",
      url: "http://stream.example/a.m3u8",
    },
  );
  assert.equal(channels[1].name, "Game, Night");
  assert.equal(channels[1].group, "Sports");
});

test("parseM3U does not split on a comma inside quoted attributes", () => {
  const text = [
    "#EXTM3U",
    '#EXTINF:-1 tvg-name="12/6 - ESPN FC @ Dec 06, 5:00PM ET" tvg-logo="https://cdn.example/logo.png" group-title="Sports",12/6 - ESPN FC @ Dec 06, 5:00PM ET',
    "https://cdn.example/live/2.m3u8",
    "",
  ].join("\n");
  const [ch] = parseM3U(text);
  assert.equal(ch.name, "12/6 - ESPN FC @ Dec 06, 5:00PM ET");
  assert.equal(ch.logo, "https://cdn.example/logo.png");
  assert.equal(ch.group, "Sports");
  assert.equal(ch.url, "https://cdn.example/live/2.m3u8");
  assert.equal(ch.name.includes("tvg-logo"), false);
});

test("parseM3U trims attributes leaked onto a quoted title", () => {
  const text = [
    "#EXTM3U",
    '#EXTINF:-1 tvg-id="" tvg-name="12/6 - ESPN FC @ Dec 06 5:00PM ET" tvg-logo="" group-title="",12/6 - ESPN FC @ Dec 06 5:00PM ET" tvg-logo="https://cdn.example/espn.png" group-title="Sports"',
    "https://cdn.example/live/1.m3u8",
    "",
  ].join("\n");
  const [ch] = parseM3U(text);
  assert.equal(ch.name, "12/6 - ESPN FC @ Dec 06 5:00PM ET");
  assert.equal(ch.logo, "https://cdn.example/espn.png");
  assert.equal(ch.group, "Sports");
  assert.equal(ch.url, "https://cdn.example/live/1.m3u8");
});

test("xtream token round-trips and matches the documented encoding", () => {
  const token = encodeXtreamToken(demo);
  const expected = base64urlEncode(JSON.stringify({
    server: "http://panel.example:8080",
    username: "demo",
    password: "p@ss/word",
  }));
  assert.equal(token, expected);
  assert.deepEqual(decodeXtreamToken(token), {
    server: "http://panel.example:8080",
    username: "demo",
    password: "p@ss/word",
  });
  assert.equal(xtreamLiveUrl(demo, 55), "http://panel.example:8080/live/demo/p%40ss%2Fword/55.m3u8");
});

test("channelsFromXtream maps live rows to m3u8 and ignores junk", () => {
  const channels = channelsFromXtream(
    [{ category_id: "7", category_name: "Sports" }, { category_id: 8, category_name: "" }],
    [
      { name: " ESPN ", stream_id: 55, stream_icon: " http://img.example/a.png ", category_id: "7" },
      { name: "", stream_id: 0, stream_icon: "", category_id: 8 },
      { name: "skip" },
      { name: "VOD should not be requested separately", stream_id: 9, category_id: 99 },
    ],
    demo,
  );
  assert.equal(channels.length, 3);
  assert.equal(channels[0].name, "ESPN");
  assert.equal(channels[0].group, "Sports");
  assert.equal(channels[0].logo, "http://img.example/a.png");
  assert.equal(channels[0].url, "http://panel.example:8080/live/demo/p%40ss%2Fword/55.m3u8");
  assert.equal(channels[1].name, "Channel 0");
  assert.equal(channels[1].group, "General");
  assert.equal(channels[2].group, "General");
  assert.equal(channels.every((ch) => ch.url.endsWith(".m3u8")), true);
});

test("22k live entries build and scan quickly", () => {
  const streams = Array.from({ length: 22000 }, (_, i) => ({
    name: `Channel ${i}`,
    stream_id: i + 1,
    stream_icon: i % 2 ? "http://img.example/a.png" : "",
    category_id: 3,
  }));
  const started = performance.now();
  const list = channelsFromXtream([{ category_id: 3, category_name: "News" }], streams, {
    server: "http://panel.example:8080",
    username: "demo",
    password: "secret",
  });
  const built = performance.now() - started;
  assert.equal(list.length, 22000);
  assert.ok(built < 1000, `build took ${built.toFixed(1)}ms`);
  assert.equal(list[21999].url, "http://panel.example:8080/live/demo/secret/22000.m3u8");
  const scanStarted = performance.now();
  let hits = 0;
  for (const ch of list) if (ch.nameKey && ch.nameKey.includes("channel 21999")) hits++;
  const scanned = performance.now() - scanStarted;
  assert.equal(hits, 1);
  assert.ok(scanned < 80, `scan took ${scanned.toFixed(1)}ms`);
});

test("fetchXtreamLive uses only the live player_api actions", async () => {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    seen.push(`${url.pathname}?${url.searchParams.get("action")}`);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Content-Type", "application/json");
    const action = url.searchParams.get("action");
    if (url.pathname === "/player_api.php" && action === "get_live_categories") {
      res.end(JSON.stringify([{ category_id: "1", category_name: "Sports" }]));
      return;
    }
    if (url.pathname === "/player_api.php" && action === "get_live_streams") {
      assert.equal(url.searchParams.get("username"), "demo");
      assert.equal(url.searchParams.get("password"), "secret");
      res.end(JSON.stringify([
        { name: "ESPN", stream_id: 55, stream_icon: "http://img.example/a.png", category_id: "1" },
      ]));
      return;
    }
    res.statusCode = 404;
    res.end("[]");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  try {
    const list = await fetchXtreamLive({
      server: `http://127.0.0.1:${port}`,
      username: "demo",
      password: "secret",
    });
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "ESPN");
    assert.equal(list[0].group, "Sports");
    assert.equal(list[0].logo, "http://img.example/a.png");
    assert.equal(list[0].url, `http://127.0.0.1:${port}/live/demo/secret/55.m3u8`);
    assert.deepEqual(seen.sort(), [
      "/player_api.php?get_live_categories",
      "/player_api.php?get_live_streams",
    ]);
  } finally {
    server.close();
  }
});

test("catalog hides adult and 4K categories and non-mp4 movies", () => {
  assert.equal(categoryBlocked("ADULT XXX"), true);
  assert.equal(categoryBlocked("18+"), true);
  assert.equal(categoryBlocked("4K Movies"), true);
  assert.equal(categoryBlocked("UHD Action"), true);
  assert.equal(categoryBlocked("Action"), false);
  assert.equal(playableExtension("MP4"), "mp4");
  assert.equal(playableExtension(".m4v"), "m4v");
  assert.equal(playableExtension("mkv"), "mkv");
  assert.equal(playableExtension("avi"), "avi");
  const titles = titlesFromVodStreams([
    { name: "Playable Feature", stream_id: 4242, stream_icon: "http://img.example/a.jpg", container_extension: "mp4" },
    { name: "Matroska", stream_id: 99, container_extension: "mkv" },
    { name: "Avi", stream_id: 100, container_extension: "avi" },
    { name: "Phone Clip", stream_id: 4243, container_extension: "m4v" },
  ], demo);
  assert.deepEqual(titles.map((title) => title.id), ["4242", "99", "100", "4243"]);
  assert.equal(titles[1].url, "http://panel.example:8080/movie/demo/p%40ss%2Fword/99.mkv");
  assert.equal(titles[0].url, "http://panel.example:8080/movie/demo/p%40ss%2Fword/4242.mp4");
  assert.equal(xtreamAssetUrl(demo, "series", 8801, "mp4"), "http://panel.example:8080/series/demo/p%40ss%2Fword/8801.mp4");
});

test("series info keeps mp4 episodes in season order", () => {
  const episodes = episodesFromSeriesInfo({
    episodes: {
      "2": [{ id: 20, episode_num: 1, title: "Second", container_extension: "mp4" }],
      "1": [
        { id: 11, episode_num: 2, title: "Two", container_extension: "mkv" },
        { id: 10, episode_num: 1, title: "Pilot", container_extension: "mp4", info: { movie_image: "http://img.example/p.jpg" } },
      ],
    },
  }, demo);
  assert.deepEqual(episodes.map((episode) => episode.id), ["10", "11", "20"]);
  assert.equal(episodes[0].detail, "S01E01");
  assert.equal(episodes[0].poster, "http://img.example/p.jpg");
  assert.equal(episodes[0].url, "http://panel.example:8080/series/demo/p%40ss%2Fword/10.mp4");
});

test("movie category fetch asks only for that category", async () => {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    seen.push(`${url.searchParams.get("action")}:${url.searchParams.get("category_id")}`);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify([
      { name: "Only MP4", stream_id: 555, container_extension: "mp4" },
      { name: "Skip", stream_id: 556, container_extension: "flv" },
    ]));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  try {
    const titles = await fetchVodTitles({ server: `http://127.0.0.1:${port}`, username: "demo", password: "secret" }, "7");
    assert.deepEqual(titles.map((title) => title.extension), ["mp4", "flv"]);
    assert.equal(titles[0].id, "555");
    assert.deepEqual(seen, ["get_vod_streams:7"]);
  } finally {
    server.close();
  }
});

test("resume positions are stored per title", () => {
  const storage = new Map<string, string>();
  const mem = {
    get length() { return storage.size; },
    clear() { storage.clear(); },
    getItem(key: string) { return storage.get(key) ?? null; },
    key(index: number) { return [...storage.keys()][index] ?? null; },
    removeItem(key: string) { storage.delete(key); },
    setItem(key: string, value: string) { storage.set(key, value); },
  };
  assert.equal(readProgress(mem, "vod:1"), 0);
  writeProgress(mem, "vod:1", 3);
  assert.equal(readProgress(mem, "vod:1"), 0);
  writeProgress(mem, "vod:1", 95);
  assert.equal(readProgress(mem, "vod:1"), 95);
});
