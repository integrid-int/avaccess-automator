/** Box-first Sports Routing helpers for the iPad console. */

import { getAssignmentForTv } from "./assignment-store.js?v=20";
import { isGuideEpgFresh } from "./panel-data.js?v=26";
import {
  boxNumberForEncoder,
  encoderIdForBox,
  findSameChannelRoute,
  listBusyBoxNumbers,
  takeImpactSummary,
} from "./route-planner.js?v=27";

/**
 * Next local clock time the box channel status should refresh.
 * That is the following :00 or :30, never a 30-minute delay from whenever
 * the panel opened.
 */
export function nextBoxChannelStatusAt(now = new Date()) {
  const date = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  const next = new Date(date.getTime());
  next.setSeconds(0, 0);
  if (date.getMinutes() < 30) next.setMinutes(30);
  else {
    next.setMinutes(0);
    next.setHours(next.getHours() + 1);
  }
  return next.getTime();
}

/** A sports game is treated as still on that channel for this long after tipoff. */
const SPORTS_AIRING_MS = 4 * 60 * 60 * 1000;

/** Guide rows that name the channel but not the event. NFL Ticket often looks like this. */
const GUIDE_PLACEHOLDER_TITLES = new Set([
  "local programming",
  "to be announced",
  "tba",
  "paid programming",
]);

export const ROOM_SNAPSHOT_SCRIPT = "avaccess_room_snapshot";

export function emptyBoxMap() {
  return {};
}

export function normalizeBoxMap(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key, value] of Object.entries(raw)) {
    const box = Number(key);
    if (!Number.isInteger(box) || box < 1 || box > 10) continue;
    if (!value) continue;
    out[String(box)] = String(value);
  }
  return out;
}

export function assignmentsFromSnapshot(snapshot) {
  const next = {};
  for (const box of snapshot?.boxes || []) {
    const encoderId = box.encoderId;
    if (!encoderId) continue;
    const tvs = [...(box.tvs || [])].map(Number).filter((n) => n >= 1 && n <= 35);
    if (!tvs.length) continue;
    // Never invent occupancy from unknown status alone.
    if (box.status === "unknown" && !tvs.length) continue;
    next[encoderId] = {
      encoderId,
      boxNumber: box.boxNumber,
      label: box.title || box.station || (box.channel ? `Ch ${box.channel}` : `Box ${box.boxNumber}`),
      channel: box.channel || "",
      station: box.station || "",
      title: box.title || "",
      status: box.status || "unknown",
      tvs: tvs.sort((a, b) => a - b),
      updatedAt: snapshot.generatedAt || new Date().toISOString(),
    };
  }
  return next;
}

function filled(value) {
  return String(value ?? "").trim();
}

function firstFilled(...values) {
  for (const value of values) {
    const text = filled(value);
    if (text) return text;
  }
  return "";
}

function channelsMatch(left, right) {
  const a = String(left ?? "").trim();
  const b = String(right ?? "").trim();
  if (!a || !b) return false;
  return a === b || a.split(/[-.]/)[0] === b.split(/[-.]/)[0];
}

function channelMajor(channel) {
  const text = filled(channel);
  if (!text) return "";
  return text.split(/[-.]/)[0].split(/\s+/)[0];
}

/** A saved label that names a show, not the station, channel, or box number. */
export function readableGameLabel(label, { station, channel } = {}) {
  const text = filled(label);
  if (!text) return "";
  const stationName = filled(station);
  if (stationName && text.toLowerCase() === stationName.toLowerCase()) return "";
  const major = channelMajor(channel);
  const lowered = text.toLowerCase();
  if (major && (lowered === major.toLowerCase() || lowered === `ch ${major}`.toLowerCase())) return "";
  if (filled(channel) && lowered === filled(channel).toLowerCase()) return "";
  if (/^box \d+$/i.test(text)) return "";
  if (/^ch [\d.-]+$/i.test(text)) return "";
  return text;
}

/**
 * What the operator should read as the program already on a box.
 * Title wins, then a saved game label, then station, then channel.
 * Blank means the box has no known program.
 */
export function programLabelForBox({ title, station, channel, label, status } = {}) {
  const programTitle = filled(title);
  if (programTitle) return programTitle;
  const gameLabel = readableGameLabel(label, { station, channel });
  if (gameLabel) return gameLabel;
  const stationName = filled(station);
  if (stationName) return stationName;
  const major = channelMajor(channel);
  if (major) return `Ch ${major}`;
  if (status === "offline") return "Offline";
  return "";
}

export function boxDetailHeading(model) {
  const n = model?.boxNumber ?? "";
  if (model?.programLabel && model.programLabel !== "Offline") {
    return `Box ${n} — ${model.programLabel}`;
  }
  if (model?.status === "offline" || model?.programLabel === "Offline") return `Box ${n} — Offline`;
  return `Box ${n} — Unknown`;
}

function guideEntryForChannel(guideEpg, channel) {
  const major = channelMajor(channel);
  if (!major || !guideEpg?.channels) return null;
  return guideEpg.channels[major] || guideEpg.channels[String(channel).trim()] || null;
}

/**
 * Guide program for this channel, or null when the guide does not list it.
 * A placeholder such as "Local Programming" counts as not listed, so NFL Ticket
 * can fall through to the sports slate.
 */
export function guideProgramTitle(guideEpg, channel, nowMs = Date.now()) {
  if (!isGuideEpgFresh(guideEpg, nowMs)) return null;
  const entry = guideEntryForChannel(guideEpg, channel);
  if (!entry) return null;
  const title = filled(entry.now?.title);
  if (!title || GUIDE_PLACEHOLDER_TITLES.has(title.toLowerCase())) return null;
  return title;
}

function flattenSportsGames(sports) {
  if (!Array.isArray(sports)) return [];
  const games = [];
  for (const item of sports) {
    if (Array.isArray(item?.games)) {
      games.push(...item.games);
    } else if (item && (item.channelNumber != null || item.channel || item.home || item.away)) {
      games.push(item);
    }
  }
  return games;
}

function pickSportsGame(games, nowMs) {
  const timed = [];
  const untimed = [];
  for (const game of games) {
    const start = Date.parse(game?.startsAt);
    if (Number.isNaN(start)) untimed.push(game);
    else timed.push({ game, start });
  }
  const airing = timed
    .filter((item) => item.start <= nowMs && nowMs < item.start + SPORTS_AIRING_MS)
    .sort((a, b) => b.start - a.start);
  if (airing.length) return airing[0].game;
  const upcoming = timed.filter((item) => item.start > nowMs).sort((a, b) => a.start - b.start);
  if (upcoming.length) return upcoming[0].game;
  const past = timed.filter((item) => item.start <= nowMs).sort((a, b) => b.start - a.start);
  if (past.length) return past[0].game;
  return untimed[0] || null;
}

/** Sports-slate game on this channel. Used only when the guide does not list it. */
export function sportsProgramTitle(sports, channel, nowMs = Date.now()) {
  const matches = flattenSportsGames(sports).filter((game) => gameOnChannel(game, channel));
  const game = pickSportsGame(matches, nowMs);
  return game ? gameTitle(game) : null;
}

/**
 * Program name for a tuned channel.
 * Fresh guide listing wins. A channel the guide does not carry (NFL Ticket)
 * uses the sports slate. Otherwise the box keeps its own label.
 */
export function applyChannelStatus(model, { guideEpg, sports, nowMs = Date.now() } = {}) {
  if (!model) return model;
  if (!filled(model.channel)) {
    return { ...model, programSource: model.programLabel ? "box" : "" };
  }
  const fromGuide = guideProgramTitle(guideEpg, model.channel, nowMs);
  if (fromGuide) {
    return { ...model, title: fromGuide, programLabel: fromGuide, programSource: "guide" };
  }
  const fromSports = sportsProgramTitle(sports, model.channel, nowMs);
  if (fromSports) {
    return { ...model, title: fromSports, programLabel: fromSports, programSource: "sports" };
  }
  return { ...model, programSource: "box" };
}

function normalizeProgramLabel(value) {
  return filled(value)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\s+(?:at|vs\.?|versus)\s+/g, " @ ");
}

function gameTitle(game) {
  if (!game) return "";
  if (game.home) return `${game.away} @ ${game.home}`;
  return filled(game.away || game.label || game.title);
}

function gameOnChannel(game, channel) {
  const major = channelMajor(channel);
  if (!major) return false;
  if (channelMajor(game?.channelNumber) === major) return true;
  const text = filled(game?.channel);
  if (!text) return false;
  return text === major || text.startsWith(`${major} `) || text.startsWith(`${major}-`);
}

/**
 * Slate game already playing on this box, matched by title or saved game label.
 * A channel with no program title does not pick a game out of the slate.
 */
export function findProgramGame(model, games = []) {
  const title = firstFilled(model?.title, readableGameLabel(model?.label, model));
  if (!title) return null;
  const wanted = normalizeProgramLabel(title);
  const matches = (games || []).filter((game) => {
    if (normalizeProgramLabel(gameTitle(game)) === wanted) return true;
    return Boolean(filled(game?.title) && normalizeProgramLabel(game.title) === wanted);
  });
  if (!matches.length) return null;
  const onChannel = matches.filter((game) => gameOnChannel(game, model?.channel));
  return onChannel[0] || matches[0];
}

/**
 * Occupancy the planner should trust. The room snapshot is what the box tabs
 * show. Local routes fill boxes the snapshot does not, and same-channel TVs
 * already added in this session stay on that box.
 */
export function routingAssignments(assignments, snapshot) {
  const next = { ...(assignments || {}) };
  for (const [id, snap] of Object.entries(assignmentsFromSnapshot(snapshot))) {
    const local = next[id];
    if (local?.tvs?.length && channelsMatch(local.channel, snap.channel)) {
      next[id] = {
        ...local,
        ...snap,
        channel: snap.channel || local.channel,
        tvs: [...new Set([...(local.tvs || []), ...snap.tvs])].sort((a, b) => a - b),
      };
    } else {
      next[id] = snap;
    }
  }
  return next;
}

export function shortStation(box) {
  if (!box) return "—";
  if (box.status === "offline") return "Offline";
  if (box.status === "unknown" && !box.channel && !box.station) return "Unknown";
  const station = String(box.station || "").trim();
  if (station) return station.length > 8 ? station.slice(0, 8) : station;
  const channel = String(box.channel || "").trim();
  return channel || "Available";
}

export function boxStatusWord(box) {
  const status = box?.status || "unknown";
  if (status === "available") return "Available";
  if (status === "offline") return "Offline";
  return "Unknown";
}

export function boxTabModel(boxNumber, { snapshot, assignments, boxMap, guideEpg, sports, nowMs } = {}) {
  const fromSnap = (snapshot?.boxes || []).find((item) => item.boxNumber === boxNumber);
  const encoderId = fromSnap?.encoderId || encoderIdForBox(boxNumber, boxMap);
  const route =
    (encoderId && assignments?.[encoderId]) ||
    Object.values(assignments || {}).find((route) => Number(route.boxNumber) === boxNumber);
  const tvs = fromSnap?.tvs?.length
    ? [...fromSnap.tvs]
    : [...(route?.tvs || [])];
  // A snapshot that reports the box as unknown, with no program fields, wins
  // over a saved assignment so the UI does not invent a show.
  const snapHasNoProgram =
    fromSnap &&
    (fromSnap.status === "unknown" || !fromSnap.status) &&
    !firstFilled(fromSnap.title, fromSnap.station, fromSnap.channel);
  const title = snapHasNoProgram ? "" : firstFilled(fromSnap?.title, route?.title);
  const station = snapHasNoProgram ? "" : firstFilled(fromSnap?.station, route?.station);
  const channel = snapHasNoProgram ? "" : firstFilled(fromSnap?.channel, route?.channel);
  const label = snapHasNoProgram ? "" : firstFilled(route?.label);
  const status = fromSnap?.status || (route ? "available" : "unknown");
  const programLabel = programLabelForBox({ title, station, channel, label, status });
  return applyChannelStatus(
    {
      boxNumber,
      encoderId,
      channel,
      station,
      title,
      label,
      programLabel,
      status,
      tvs: tvs.sort((a, b) => a - b),
      tvCount: tvs.length,
      short: shortStation({ status, station, channel }),
      statusWord: boxStatusWord({ status }),
    },
    { guideEpg, sports, nowMs },
  );
}

export function tvTileModel(tv, { selectedBox, existingTvs, pendingTvs, assignments, boxMap } = {}) {
  const assignment = getAssignmentForTv(assignments, tv);
  const currentBox =
    Number(assignment?.boxNumber) ||
    boxNumberForEncoder(assignment?.encoderId || assignment?.routeId, boxMap);
  const onSelected = existingTvs?.includes(tv);
  const pending = pendingTvs?.includes(tv);
  return {
    tv,
    currentBox: currentBox || null,
    onSelected: Boolean(onSelected),
    pending: Boolean(pending),
    label: currentBox ? `Box ${currentBox}` : "—",
  };
}

export function mergePending(existingTvs, pendingTvs) {
  return [...new Set([...(existingTvs || []), ...(pendingTvs || [])])].sort((a, b) => a - b);
}

export function togglePendingTv(pendingTvs, tv, existingTvs = []) {
  const existing = new Set(existingTvs || []);
  if (existing.has(tv)) {
    // Existing membership is not toggled off from the destination box.
    return [...(pendingTvs || [])];
  }
  const set = new Set(pendingTvs || []);
  if (set.has(tv)) set.delete(tv);
  else set.add(tv);
  return [...set].sort((a, b) => a - b);
}

export function openingProgress(selectedPrograms) {
  const n = Array.isArray(selectedPrograms) ? selectedPrograms.filter(Boolean).length : 0;
  return { picked: Math.min(6, n), total: 6, ready: n >= 6 };
}

/** Box already showing this channel, if one has TVs on it. */
export function boxForChannel(assignments, program, boxMap = null) {
  const match = findSameChannelRoute(assignments, program, boxMap);
  if (!match) return null;
  return {
    encoderId: match.encoderId,
    boxNumber: match.boxNumber,
    channel: match.route?.channel ?? "",
    tvs: [...(match.route?.tvs || [])],
  };
}

export function impactForBoxEdit({ existingTvs, pendingTvs, channelChanged, opening }) {
  if (opening) {
    return takeImpactSummary({ setAll: true, existingTvs: [], pendingTvs: Array.from({ length: 35 }, (_, i) => i + 1) });
  }
  return takeImpactSummary({ existingTvs, pendingTvs, channelChanged });
}

export function busyBoxesFromState(assignments, boxMap, snapshot) {
  if (snapshot?.boxes?.length) {
    return snapshot.boxes
      .filter((box) => (box.tvs?.length || 0) > 0 || box.status === "available")
      .filter((box) => (box.tvs?.length || 0) > 0)
      .map((box) => box.boxNumber);
  }
  return listBusyBoxNumbers(assignments, boxMap);
}
