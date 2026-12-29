import test from "node:test";
import assert from "node:assert/strict";
import {
  applyBoxAudience,
  applyRoutePlan,
  listBusyEncoderIds,
} from "../../homeassistant/config/www/panels/assignment-store.js";
import {
  buildRoutePlan,
  encoderIdForBox,
  listBusyBoxNumbers,
  stripedTvs,
  takeImpactSummary,
} from "../../homeassistant/config/www/panels/route-planner.js";
import {
  assignmentsFromSnapshot,
  boxDetailHeading,
  boxTabModel,
  findProgramGame,
  impactForBoxEdit,
  nextBoxChannelStatusAt,
  openingProgress,
  togglePendingTv,
} from "../../homeassistant/config/www/panels/box-board.js";

const BOX_MAP = {
  1: "ENC-05",
  2: "ENC-06",
  3: "ENC-04",
  4: "ENC-01",
  5: "ENC-02",
  6: "ENC-07",
  7: "ENC-09",
  8: "ENC-03",
  9: "ENC-08",
  10: "ENC-10",
};

const PROGRAM = {
  kind: "game",
  id: "g1",
  label: "Duke @ UNC",
  channel: "612",
  channelNumber: "612",
};

test("physical box map is not ENC ordinal", () => {
  assert.equal(encoderIdForBox(1, BOX_MAP), "ENC-05");
  assert.equal(encoderIdForBox(4, BOX_MAP), "ENC-01");
});

test("box_edit merges pending without replace prompt", () => {
  const assignments = {
    "ENC-01": { encoderId: "ENC-01", boxNumber: 4, label: "ESPN", channel: "206", tvs: [1, 2, 3] },
    "ENC-05": { encoderId: "ENC-05", boxNumber: 1, label: "Other", channel: "209", tvs: [8] },
  };
  const plan = buildRoutePlan({
    mode: "box_edit",
    programs: [PROGRAM],
    boxNumber: 4,
    boxMap: BOX_MAP,
    assignments,
    existingTvs: [1, 2, 3],
    pendingTvs: [8],
  });
  assert.equal(plan.error, undefined);
  assert.equal(plan.slots[0].encoderId, "ENC-01");
  assert.deepEqual(plan.slots[0].tvs, [1, 2, 3, 8]);
  assert.deepEqual(plan.slots[0].switchTvs, [8]);
  assert.equal(plan.replaced, undefined);
});

test("box_edit never asks to replace when all boxes busy", () => {
  const assignments = {};
  for (let box = 1; box <= 10; box += 1) {
    const enc = encoderIdForBox(box, BOX_MAP);
    assignments[enc] = {
      encoderId: enc,
      boxNumber: box,
      label: `Box ${box}`,
      channel: String(200 + box),
      tvs: [box],
    };
  }
  const plan = buildRoutePlan({
    mode: "box_edit",
    programs: [PROGRAM],
    boxNumber: 4,
    boxMap: BOX_MAP,
    assignments,
    existingTvs: [4],
    pendingTvs: [20],
  });
  assert.equal(plan.error, undefined);
  assert.equal(plan.replaceChoices, undefined);
  assert.deepEqual(plan.slots[0].tvs, [4, 20]);
});

test("opening 6 uses physical boxes 1-6 and stripe sizes", () => {
  const programs = Array.from({ length: 6 }, (_, i) => ({
    ...PROGRAM,
    id: `g${i + 1}`,
    channelNumber: String(600 + i),
  }));
  const plan = buildRoutePlan({
    mode: "preset_6",
    programs,
    boxMap: BOX_MAP,
  });
  assert.equal(plan.slots.length, 6);
  assert.equal(plan.slots[0].encoderId, "ENC-05");
  assert.equal(plan.slots[0].boxNumber, 1);
  assert.equal(plan.slots[5].boxNumber, 6);
  assert.equal(plan.slots[0].tvs.length, 6);
  assert.equal(plan.slots[5].tvs.length, 5);
  assert.deepEqual(plan.slots[0].tvs, stripedTvs(6, 1));
  assert.deepEqual(plan.freeBoxes, [7, 8, 9, 10]);
});

test("opening 6 refuses fewer than six picks", () => {
  const plan = buildRoutePlan({
    mode: "preset_6",
    programs: [PROGRAM, PROGRAM],
    boxMap: BOX_MAP,
  });
  assert.match(plan.error, /Pick 6/);
  assert.equal(plan.slots.length, 0);
});

test("add program uses lowest free box; only then replace choices", () => {
  const assignments = {
    "ENC-05": { encoderId: "ENC-05", boxNumber: 1, label: "A", channel: "206", tvs: [1] },
  };
  const free = buildRoutePlan({
    mode: "adhoc",
    programs: [PROGRAM],
    selectedTvs: [2],
    assignments,
    busyBoxNumbers: listBusyBoxNumbers(assignments, BOX_MAP),
    boxMap: BOX_MAP,
  });
  assert.equal(free.slots[0].boxNumber, 2);
  assert.equal(free.slots[0].encoderId, "ENC-06");

  const full = {};
  for (let box = 1; box <= 10; box += 1) {
    const enc = encoderIdForBox(box, BOX_MAP);
    full[enc] = { encoderId: enc, boxNumber: box, label: `B${box}`, channel: "200", tvs: [box] };
  }
  const blocked = buildRoutePlan({
    mode: "adhoc",
    programs: [PROGRAM],
    selectedTvs: [20],
    assignments: full,
    busyBoxNumbers: listBusyBoxNumbers(full, BOX_MAP),
    boxMap: BOX_MAP,
  });
  assert.match(blocked.error, /No free encoders/);
  assert.ok(blocked.replaceChoices.length >= 9);
});

test("take impact labels match Option A copy", () => {
  assert.equal(
    takeImpactSummary({ existingTvs: [1, 2, 3], pendingTvs: [8], channelChanged: false }).label,
    "Take — Move 1 TV"
  );
  assert.equal(
    takeImpactSummary({ existingTvs: [1, 2, 3], pendingTvs: [8], channelChanged: true }).label,
    "Take — Change 4 TVs"
  );
  assert.equal(takeImpactSummary({ setAll: true }).label, "Take — Set all 35 TVs");
});

test("pending toggle does not remove existing membership", () => {
  assert.deepEqual(togglePendingTv([8], 1, [1, 2, 3]), [8]);
  assert.deepEqual(togglePendingTv([8], 8, [1, 2, 3]), []);
  assert.deepEqual(togglePendingTv([], 9, [1, 2, 3]), [9]);
});

test("applyBoxAudience preserves existing TVs", () => {
  const start = {
    "ENC-01": { encoderId: "ENC-01", label: "ESPN", channel: "206", tvs: [1, 2] },
  };
  const next = applyBoxAudience(start, {
    routeId: "ENC-01",
    kind: "channel",
    label: "ESPN",
    channel: "206",
    tvs: [8],
    preserveTvs: [1, 2],
  });
  assert.deepEqual(next["ENC-01"].tvs, [1, 2, 8]);
});

test("opening progress gates Take", () => {
  assert.equal(openingProgress([]).ready, false);
  assert.equal(openingProgress([1, 2, 3, 4, 5, 6]).ready, true);
});

test("snapshot occupancy never invents free boxes from unknown", () => {
  const snap = {
    generatedAt: "2026-03-16T00:00:00Z",
    boxes: [
      { boxNumber: 1, encoderId: "ENC-05", status: "unknown", tvs: [], channel: null },
      { boxNumber: 4, encoderId: "ENC-01", status: "available", tvs: [1, 2], channel: "206" },
    ],
  };
  const assignments = assignmentsFromSnapshot(snap);
  assert.equal(assignments["ENC-05"], undefined);
  assert.deepEqual(assignments["ENC-01"].tvs, [1, 2]);
  assert.equal(listBusyEncoderIds(assignments).includes("ENC-05"), false);
});

test("same-channel box add skips tune", () => {
  const assignments = {
    "ENC-01": { encoderId: "ENC-01", boxNumber: 4, label: "ESPN", channel: "612", tvs: [1, 2, 3] },
  };
  const plan = buildRoutePlan({
    mode: "box_edit",
    programs: [PROGRAM],
    boxNumber: 4,
    boxMap: BOX_MAP,
    assignments,
    existingTvs: [1, 2, 3],
    pendingTvs: [8],
  });
  assert.equal(plan.slots[0].skipTune, true);
  assert.deepEqual(plan.slots[0].switchTvs, [8]);
  assert.equal(impactForBoxEdit({
    existingTvs: [1, 2, 3],
    pendingTvs: [8],
    channelChanged: false,
  }).label, "Take — Move 1 TV");
});

test("applyRoutePlan stores boxNumber on slots", () => {
  const plan = buildRoutePlan({
    mode: "preset_6",
    programs: Array.from({ length: 6 }, (_, i) => ({
      ...PROGRAM,
      id: `p${i}`,
      channelNumber: String(200 + i),
    })),
    boxMap: BOX_MAP,
  });
  const next = applyRoutePlan({}, plan);
  assert.equal(next["ENC-05"].boxNumber, 1);
});

test("unknown box stays unknown before channel status refresh", () => {
  const model = boxTabModel(5, {
    snapshot: { boxes: [{ boxNumber: 5, status: "unknown", channel: "", station: "", title: "", tvs: [] }] },
  });
  assert.equal(model.programLabel, "");
  assert.equal(model.channel, "");
  assert.equal(boxDetailHeading(model), "Box 5 — Unknown");
});

const STATUS_NOW = new Date(2026, 11, 16, 17, 10, 0, 0).getTime();

function freshGuide(channels) {
  return { generatedAt: new Date(STATUS_NOW).toISOString(), channels };
}

test("box channel status refreshes on the local :00 and :30", () => {
  const opened = new Date(2026, 11, 16, 17, 7, 12, 400);
  const half = new Date(nextBoxChannelStatusAt(opened));
  assert.equal(half.getFullYear(), 2026);
  assert.equal(half.getMonth(), 11);
  assert.equal(half.getDate(), 16);
  assert.equal(half.getHours(), 17);
  assert.equal(half.getMinutes(), 30);
  assert.equal(half.getSeconds(), 0);
  assert.equal(half.getMilliseconds(), 0);

  const afterHalf = new Date(nextBoxChannelStatusAt(half));
  assert.equal(afterHalf.getHours(), 18);
  assert.equal(afterHalf.getMinutes(), 0);

  const late = new Date(2026, 11, 16, 23, 45, 0, 0);
  const midnight = new Date(nextBoxChannelStatusAt(late));
  assert.equal(midnight.getDate(), 17);
  assert.equal(midnight.getHours(), 0);
  assert.equal(midnight.getMinutes(), 0);
});

test("box program uses the guide now title when the channel is listed", () => {
  const snapshot = {
    boxes: [{
      boxNumber: 1,
      encoderId: "ENC-05",
      channel: "206",
      station: "ESPN",
      title: "Demo game",
      status: "available",
      tvs: [1, 2, 3],
    }],
  };
  const model = boxTabModel(1, {
    snapshot,
    boxMap: BOX_MAP,
    guideEpg: freshGuide({ 206: { now: { title: "NHL Hockey" } } }),
    sports: [{
      games: [{ away: "Duke", home: "Virginia", channelNumber: "206", startsAt: new Date(STATUS_NOW).toISOString() }],
    }],
    nowMs: STATUS_NOW,
  });
  assert.equal(model.programLabel, "NHL Hockey");
  assert.equal(model.programSource, "guide");
  assert.equal(boxDetailHeading(model), "Box 1 — NHL Hockey");
});

test("NFL Ticket channel missing from the guide uses the sports slate", () => {
  const snapshot = {
    boxes: [{ boxNumber: 2, channel: "9550", station: "9550", title: "", status: "available", tvs: [] }],
  };
  const model = boxTabModel(2, {
    snapshot,
    guideEpg: freshGuide({ 206: { now: { title: "NHL Hockey" } } }),
    sports: [{
      games: [
        { away: "Patriots", home: "Bears", channelNumber: 9550, startsAt: new Date(STATUS_NOW - 60 * 60 * 1000).toISOString() },
        { away: "Old", home: "Game", channelNumber: 9550, startsAt: new Date(STATUS_NOW - 8 * 60 * 60 * 1000).toISOString() },
      ],
    }],
    nowMs: STATUS_NOW,
  });
  assert.equal(model.programLabel, "Patriots @ Bears");
  assert.equal(model.programSource, "sports");
  assert.equal(boxDetailHeading(model), "Box 2 — Patriots @ Bears");
  assert.equal(findProgramGame(model, [{ away: "Patriots", home: "Bears", channelNumber: "9550" }]).away, "Patriots");
});

test("Local Programming on an NFL Ticket channel falls back to sports", () => {
  const snapshot = {
    boxes: [{
      boxNumber: 3,
      channel: "9554",
      station: "NFL Sunday Ticket 705",
      title: "Local Programming",
      status: "available",
      tvs: [],
    }],
  };
  const model = boxTabModel(3, {
    snapshot,
    guideEpg: freshGuide({ 9554: { now: { title: "Local Programming" } } }),
    sports: [{
      games: [{ away: "Bengals", home: "Ravens", channelNumber: "9554", startsAt: new Date(STATUS_NOW).toISOString() }],
    }],
    nowMs: STATUS_NOW,
  });
  assert.equal(model.programLabel, "Bengals @ Ravens");
  assert.equal(model.programSource, "sports");
});

test("sports fallback uses the next game when none is on now", () => {
  const model = boxTabModel(2, {
    snapshot: { boxes: [{ boxNumber: 2, channel: "9550", status: "available", tvs: [] }] },
    guideEpg: freshGuide({}),
    sports: [{
      games: [
        { away: "Earlier", home: "Game", channelNumber: "9550", startsAt: new Date(STATUS_NOW - 6 * 60 * 60 * 1000).toISOString() },
        { away: "Next", home: "Game", channelNumber: "9550", startsAt: new Date(STATUS_NOW + 2 * 60 * 60 * 1000).toISOString() },
      ],
    }],
    nowMs: STATUS_NOW,
  });
  assert.equal(model.programLabel, "Next @ Game");
});

test("a stale guide does not override the box, and sports can", () => {
  const snapshot = {
    boxes: [{ boxNumber: 1, channel: "206", station: "ESPN", title: "Demo game", status: "available", tvs: [1] }],
  };
  const guideEpg = {
    generatedAt: new Date(STATUS_NOW - 7 * 60 * 60 * 1000).toISOString(),
    channels: { 206: { now: { title: "NHL Hockey" } } },
  };
  const withoutSports = boxTabModel(1, { snapshot, guideEpg, sports: [], nowMs: STATUS_NOW });
  assert.equal(withoutSports.programLabel, "Demo game");
  assert.equal(withoutSports.programSource, "box");
  const withSports = boxTabModel(1, {
    snapshot,
    guideEpg,
    sports: [{
      games: [{ away: "Duke", home: "Virginia", channelNumber: "206", startsAt: new Date(STATUS_NOW).toISOString() }],
    }],
    nowMs: STATUS_NOW,
  });
  assert.equal(withSports.programLabel, "Duke @ Virginia");
  assert.equal(withSports.programSource, "sports");
});

test("unknown box stays unknown when guide and sports list other channels", () => {
  const model = boxTabModel(5, {
    snapshot: { boxes: [{ boxNumber: 5, status: "unknown", channel: "", station: "", title: "", tvs: [] }] },
    guideEpg: freshGuide({ 206: { now: { title: "NHL Hockey" } } }),
    sports: [{
      games: [{ away: "Patriots", home: "Bears", channelNumber: "9550", startsAt: new Date(STATUS_NOW).toISOString() }],
    }],
    nowMs: STATUS_NOW,
  });
  assert.equal(model.programLabel, "");
  assert.equal(boxDetailHeading(model), "Box 5 — Unknown");
});
