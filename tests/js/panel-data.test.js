import test from "node:test";
import assert from "node:assert/strict";
import {
  SPECTRUM_ZIP,
  SPORTS,
  GUIDE_CHANNELS,
  PRESETS,
  filterGuideChannels,
  mergeGuideWithEpg,
  isGuideEpgFresh,
  isSportsScheduleFresh,
  SPORTS_STALE_MS,
  takeBlockReason,
} from "../../homeassistant/config/www/panels/panel-data.js";

test("spectrum zip is 27403 and sports include nhl/mlb/wnba", () => {
  assert.equal(SPECTRUM_ZIP, "27403");
  const ids = SPORTS.map((s) => s.id);
  for (const id of ["nfl", "cfb", "nba", "nhl", "mlb", "wnba"]) {
    assert.ok(ids.includes(id));
  }
});

test("guide filter matches channel number or name", () => {
  const hits = filterGuideChannels(GUIDE_CHANNELS, "espn");
  assert.ok(hits.some((c) => c.number === "206"));
});

test("presets expose 1_all / 2_four_programs / 5 / 6 / 8 / 3_nine_programs", () => {
  assert.deepEqual(
    PRESETS.map((p) => p.id),
    ["1_all", "2_four_programs", "5_five_programs", "6_six_programs", "8_eight_programs", "3_nine_programs"]
  );
});

test("presets expose programCapacity and stripeCount for groups", () => {
  const byId = Object.fromEntries(PRESETS.map((p) => [p.id, p]));
  assert.equal(byId["1_all"].programCapacity, 1);
  assert.equal(byId["1_all"].stripeCount, null);
  assert.equal(byId["2_four_programs"].programCapacity, 4);
  assert.equal(byId["2_four_programs"].stripeCount, 4);
  assert.equal(byId["5_five_programs"].programCapacity, 5);
  assert.equal(byId["5_five_programs"].stripeCount, 5);
  assert.equal(byId["6_six_programs"].programCapacity, 6);
  assert.equal(byId["6_six_programs"].stripeCount, 6);
  assert.equal(byId["8_eight_programs"].programCapacity, 8);
  assert.equal(byId["8_eight_programs"].stripeCount, 8);
  assert.equal(byId["3_nine_programs"].programCapacity, 9);
  assert.equal(byId["3_nine_programs"].stripeCount, 9);
  assert.equal(byId["2_four_programs"].blocks, undefined);
});

test("mergeGuideWithEpg attaches now/next when feed fresh", () => {
  const nowMs = Date.parse("2026-08-10T18:30:00Z");
  const feed = {
    zip: "27403",
    generatedAt: "2026-08-10T18:00:00Z",
    channels: {
      "206": {
        number: "206",
        now: { title: "SportsCenter" },
        next: { title: "NFL Live" },
      },
    },
  };
  const { channels, epgAvailable } = mergeGuideWithEpg(GUIDE_CHANNELS, feed, nowMs);
  assert.equal(epgAvailable, true);
  const espn = channels.find((c) => c.number === "206");
  assert.equal(espn.nowTitle, "SportsCenter");
  assert.equal(espn.nextTitle, "NFL Live");
});

test("mergeGuideWithEpg marks unavailable when stale", () => {
  const nowMs = Date.parse("2026-08-11T12:00:00Z");
  const feed = { zip: "27403", generatedAt: "2026-08-10T18:00:00Z", channels: {} };
  const { epgAvailable } = mergeGuideWithEpg(GUIDE_CHANNELS, feed, nowMs);
  assert.equal(epgAvailable, false);
  assert.equal(isGuideEpgFresh(feed, nowMs), false);
});

test("sports schedule older than 24h is stale", () => {
  const nowMs = Date.parse("2026-10-22T00:00:00Z");
  assert.equal(SPORTS_STALE_MS, 24 * 60 * 60 * 1000);
  assert.equal(isSportsScheduleFresh({ generatedAt: "2026-10-21T00:00:00Z" }, nowMs), true);
  assert.equal(isSportsScheduleFresh({ generatedAt: "2026-10-20T23:59:59Z" }, nowMs), false);
});

test("takeBlockReason is exported for the panel Take guard", () => {
  assert.equal(typeof takeBlockReason, "function");
  assert.equal(
    takeBlockReason({
      programs: [{ id: "g1", label: "A @ B", channelNumber: "206" }],
      liveCommit: true,
      usingSportsFallback: false,
    }),
    ""
  );
});

test("filterGuideChannels matches now/next titles", () => {
  const rows = [
    {
      number: "206",
      name: "ESPN",
      category: "Sports",
      nowTitle: "SportsCenter",
      nextTitle: "NFL Live",
    },
  ];
  assert.equal(filterGuideChannels(rows, "sportscenter").length, 1);
  assert.equal(filterGuideChannels(rows, "nfl live").length, 1);
});
