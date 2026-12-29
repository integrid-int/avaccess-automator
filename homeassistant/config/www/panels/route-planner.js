const ALL_ENCODERS = Array.from({ length: 10 }, (_, i) => `ENC-${String(i + 1).padStart(2, "0")}`);
const ALL_BOXES = Array.from({ length: 10 }, (_, i) => i + 1);

export function stripedTvs(stripeCount, encoderOrdinal) {
  return Array.from({ length: 35 }, (_, i) => i + 1).filter(
    (tv) => (tv - 1) % stripeCount === encoderOrdinal - 1
  );
}

export function encoderIdForOrdinal(ordinal) {
  return `ENC-${String(ordinal).padStart(2, "0")}`;
}

/** Resolve physical DirecTV box → encoder via panel boxMap (`{ "1": "ENC-05", ... }`). */
export function encoderIdForBox(boxNumber, boxMap = null) {
  const n = Number(boxNumber);
  if (!Number.isInteger(n) || n < 1 || n > 10) return null;
  if (boxMap && typeof boxMap === "object") {
    const mapped = boxMap[String(n)] ?? boxMap[n];
    if (mapped) return String(mapped);
  }
  // Fallback only when no map is loaded: ENC ordinal matches box (wrong for this site).
  return encoderIdForOrdinal(n);
}

export function boxNumberForEncoder(encoderId, boxMap = null) {
  if (!encoderId || !boxMap || typeof boxMap !== "object") return null;
  for (const [box, enc] of Object.entries(boxMap)) {
    if (enc === encoderId) {
      const n = Number(box);
      return Number.isInteger(n) ? n : null;
    }
  }
  return null;
}

export function listFreeEncoders(busyEncoderIds, { includeSpare = true } = {}) {
  const busy = new Set(busyEncoderIds);
  const pool = includeSpare ? ALL_ENCODERS : ALL_ENCODERS.slice(0, 9);
  return pool.filter((id) => !busy.has(id));
}

export function listFreeBoxes(busyBoxNumbers, { includeSpare = true } = {}) {
  const busy = new Set((busyBoxNumbers || []).map(Number));
  const pool = includeSpare ? ALL_BOXES : ALL_BOXES.slice(0, 9);
  return pool.filter((box) => !busy.has(box));
}

export function listBusyBoxNumbers(assignments, boxMap = null) {
  const boxes = new Set();
  for (const [id, route] of Object.entries(assignments || {})) {
    if (!(route?.tvs?.length > 0)) continue;
    const encoderId = route.encoderId || id;
    const fromRoute = Number(route.boxNumber);
    if (Number.isInteger(fromRoute) && fromRoute >= 1 && fromRoute <= 10) {
      boxes.add(fromRoute);
      continue;
    }
    const mapped = boxNumberForEncoder(encoderId, boxMap);
    if (mapped != null) boxes.add(mapped);
  }
  return [...boxes].sort((a, b) => a - b);
}

function programHasTuneChannel(program) {
  const n = program?.channelNumber;
  return n != null && String(n).trim() !== "";
}

function missingChannelError(programs) {
  const missing = (Array.isArray(programs) ? programs : []).filter(
    (program) => program && !programHasTuneChannel(program)
  );
  if (!missing.length) return "";
  if (missing.length === 1) {
    const label = missing[0].label || missing[0].id || "selected program";
    return `Cannot Take: ${label} has no DirecTV channel`;
  }
  return `Cannot Take: ${missing.length} selected programs have no DirecTV channel`;
}

function finishPlan(plan, programs) {
  const error = missingChannelError(programs);
  if (!error) return plan;
  return { ...plan, slots: [], error };
}

function attachFallbacks(plan, busyEncoderIds) {
  if (plan.error || !plan.slots?.length) return plan;
  const claimed = new Set(plan.slots.map((slot) => slot.encoderId));
  const fallbackEncoderIds = listFreeEncoders(busyEncoderIds, { includeSpare: true }).filter(
    (id) => !claimed.has(id)
  );
  return { ...plan, fallbackEncoderIds };
}

function slot(index, encoderId, program, tvs, extra = {}) {
  const sorted = [...tvs].sort((a, b) => a - b);
  const switchTvs = Array.isArray(extra.switchTvs)
    ? [...extra.switchTvs].sort((a, b) => a - b)
    : sorted;
  const skipTune = Boolean(extra.skipTune);
  return {
    index,
    encoderId,
    program,
    tvs: sorted,
    switchTvs,
    skipTune,
    boxNumber: extra.boxNumber ?? null,
    tune:
      skipTune || !programHasTuneChannel(program)
        ? null
        : { channelNumber: String(program.channelNumber).trim() },
    udp: null,
    status: "planned",
  };
}

export function listReplaceChoices(assignments, { selectedTvs = null, boxMap = null } = {}) {
  if (!assignments || typeof assignments !== "object") return [];
  const keep = encoderKeptWhenSelectionIsPartial(assignments, selectedTvs);
  return Object.entries(assignments)
    .filter(([, route]) => (route?.tvs?.length ?? 0) > 0)
    .map(([id, route]) => {
      const encoderId = route.encoderId || id;
      const boxNumber =
        Number.isInteger(Number(route.boxNumber)) && Number(route.boxNumber) >= 1
          ? Number(route.boxNumber)
          : boxNumberForEncoder(encoderId, boxMap);
      return {
        encoderId,
        boxNumber,
        label: route.label || (boxNumber != null ? `Box ${boxNumber}` : encoderId),
        channel: route.channel || "",
        tvs: [...route.tvs].sort((a, b) => a - b),
      };
    })
    .filter((choice) => choice.encoderId !== keep)
    .sort((a, b) => {
      const ba = a.boxNumber ?? 99;
      const bb = b.boxNumber ?? 99;
      if (ba !== bb) return ba - bb;
      return String(a.encoderId).localeCompare(String(b.encoderId));
    });
}

function singleEncoderForTvs(assignments, tvs) {
  if (!assignments || !tvs.length) return null;
  let encoderId = null;
  for (const tv of tvs) {
    let found = null;
    for (const [id, route] of Object.entries(assignments)) {
      if (route?.tvs?.includes(tv)) {
        found = route.encoderId || id;
        break;
      }
    }
    if (!found) return null;
    if (encoderId && encoderId !== found) return null;
    encoderId = found;
  }
  return encoderId;
}

function replacedProgram(assignments, encoderId, tvs) {
  const route = assignments?.[encoderId];
  if (!route) return null;
  const oldTvs = [...(route.tvs || [])];
  return {
    encoderId,
    label: route.label || encoderId,
    channel: route.channel || "",
    offTvs: oldTvs.filter((tv) => !tvs.includes(tv)).sort((a, b) => a - b),
  };
}

function encoderKeptWhenSelectionIsPartial(assignments, selectedTvs) {
  if (!Array.isArray(selectedTvs) || !selectedTvs.length) return null;
  const tvs = [...new Set(selectedTvs)];
  const covered = singleEncoderForTvs(assignments, tvs);
  if (!covered) return null;
  const info = replacedProgram(assignments, covered, tvs);
  return info?.offTvs?.length ? covered : null;
}

export function leftoverTvsKeepShowingCopy(replaced) {
  const count = replaced?.offTvs?.length ?? 0;
  if (!count) return "";
  const tvs = count === 1 ? "1 TV" : `${count} TVs`;
  return `${tvs} will keep showing the retuned program until reassigned`;
}

export function planNeedsReuseConfirm(plan) {
  return (plan?.replaced?.offTvs?.length ?? 0) > 0;
}

export function reuseConfirmKey(plan) {
  const off = plan?.replaced?.offTvs ?? [];
  if (!off.length) return "";
  const encoderId = plan.slots?.[0]?.encoderId ?? plan.replaced?.encoderId ?? "";
  const channel = plan.slots?.[0]?.tune?.channelNumber ?? "";
  return `${encoderId}:${channel}:${off.join(",")}`;
}

function routeForBox(assignments, boxNumber, boxMap) {
  if (!assignments) return null;
  for (const [id, route] of Object.entries(assignments)) {
    if (!(route?.tvs?.length > 0)) continue;
    const encoderId = route.encoderId || id;
    const fromRoute = Number(route.boxNumber);
    if (Number.isInteger(fromRoute) && fromRoute === boxNumber) {
      return { routeId: id, encoderId, ...route };
    }
    if (boxNumberForEncoder(encoderId, boxMap) === boxNumber) {
      return { routeId: id, encoderId, ...route };
    }
  }
  return null;
}

function sameChannel(routeChannel, program) {
  const left = String(routeChannel ?? "").trim();
  const right = String(program?.channelNumber ?? program?.channel ?? "").trim();
  if (!left || !right) return false;
  return left === right || left.split(/[-.]/)[0] === right.split(/[-.]/)[0];
}

function routeBoxNumber(route, encoderId, boxMap) {
  const fromRoute = Number(route?.boxNumber);
  if (Number.isInteger(fromRoute) && fromRoute >= 1 && fromRoute <= 10) return fromRoute;
  return boxNumberForEncoder(encoderId, boxMap);
}

/**
 * Box already showing this channel. Prefer the box the user is editing when
 * it matches; otherwise the lowest box number.
 */
export function findSameChannelRoute(
  assignments,
  program,
  boxMap = null,
  { preferBoxNumber = null, preferEncoderId = null } = {}
) {
  if (!programHasTuneChannel(program) || !assignments) return null;
  const matches = [];
  for (const [id, route] of Object.entries(assignments)) {
    if (!(route?.tvs?.length > 0)) continue;
    if (!sameChannel(route.channel, program)) continue;
    const encoderId = route.encoderId || id;
    matches.push({
      routeId: id,
      encoderId,
      boxNumber: routeBoxNumber(route, encoderId, boxMap),
      route,
    });
  }
  if (!matches.length) return null;
  matches.sort((a, b) => {
    const left = a.boxNumber ?? 99;
    const right = b.boxNumber ?? 99;
    if (left !== right) return left - right;
    return String(a.encoderId).localeCompare(String(b.encoderId));
  });
  const preferred = matches.find(
    (item) =>
      (preferEncoderId && item.encoderId === preferEncoderId) ||
      (preferBoxNumber != null && item.boxNumber === Number(preferBoxNumber))
  );
  return preferred || matches[0];
}

function sameChannelJoinPlan({ mode, commit, program, chosenTvs, match, warnings, busyEncoderIds }) {
  const existing = [...new Set(match.route.tvs || [])].sort((a, b) => a - b);
  const chosen = [...new Set(chosenTvs || [])].filter((tv) => Number.isInteger(tv));
  const switchTvs = chosen.filter((tv) => !existing.includes(tv)).sort((a, b) => a - b);
  const impact = takeImpactSummary({
    existingTvs: existing,
    pendingTvs: switchTvs,
    channelChanged: false,
  });
  if (!switchTvs.length) {
    return {
      mode,
      commit,
      slots: [],
      warnings,
      error: "No changes to apply",
      impact,
    };
  }
  const audience = [...new Set([...existing, ...switchTvs])].sort((a, b) => a - b);
  return attachFallbacks(
    finishPlan(
      {
        mode,
        commit,
        slots: [
          slot(1, match.encoderId, program, audience, {
            boxNumber: match.boxNumber,
            switchTvs,
            skipTune: true,
          }),
        ],
        warnings,
        impact,
      },
      [program]
    ),
    busyEncoderIds
  );
}

/**
 * Impact counts for Take labels.
 * - pendingOnly: TVs being added/moved (Move N)
 * - fullGroup: existing + pending when channel also changes (Change N)
 * - setAll: opening preset covers the wall
 */
export function takeImpactSummary({
  existingTvs = [],
  pendingTvs = [],
  channelChanged = false,
  setAll = false,
} = {}) {
  const existing = new Set(existingTvs);
  const pending = [...new Set(pendingTvs)].filter((tv) => !existing.has(tv));
  const full = [...new Set([...existing, ...pending])].sort((a, b) => a - b);
  if (setAll) {
    return {
      kind: "set_all",
      count: full.length || 35,
      label: `Take — Set all ${full.length || 35} TVs`,
      affectedTvs: full.length ? full : Array.from({ length: 35 }, (_, i) => i + 1),
    };
  }
  if (!full.length) {
    return { kind: "none", count: 0, label: "Take", affectedTvs: [] };
  }
  if (channelChanged) {
    const n = full.length;
    return {
      kind: "change",
      count: n,
      label: n === 1 ? "Take — Change 1 TV" : `Take — Change ${n} TVs`,
      affectedTvs: full,
    };
  }
  if (pending.length) {
    const n = pending.length;
    return {
      kind: "move",
      count: n,
      label: n === 1 ? "Take — Move 1 TV" : `Take — Move ${n} TVs`,
      affectedTvs: pending,
    };
  }
  return {
    kind: "noop",
    count: 0,
    label: "Take — No changes",
    affectedTvs: [],
  };
}

export function buildRoutePlan({
  mode,
  programs,
  selectedTvs = [],
  busyEncoderIds = [],
  busyBoxNumbers = null,
  assignments = null,
  replaceEncoderId = null,
  replaceBoxNumber = null,
  boxNumber = null,
  boxMap = null,
  existingTvs = null,
  pendingTvs = null,
  commit = "dry_run",
}) {
  const warnings = [];
  const list = Array.isArray(programs) ? [...programs] : [];

  if (mode === "preset_1" || mode === "all") {
    if (!list[0]) return { mode, commit, slots: [], warnings, error: "No program selected" };
    const encoderId = encoderIdForBox(1, boxMap) || "ENC-01";
    return attachFallbacks(
      finishPlan(
        {
          mode: "preset_1",
          commit,
          slots: [
            slot(1, encoderId, list[0], Array.from({ length: 35 }, (_, i) => i + 1), {
              boxNumber: 1,
              switchTvs: Array.from({ length: 35 }, (_, i) => i + 1),
            }),
          ],
          warnings,
        },
        [list[0]]
      ),
      busyEncoderIds
    );
  }

  // Opening setup: physical Boxes 1–6, stripe 6/6/6/6/6/5. Boxes 7–10 freed without retune.
  if (mode === "preset_6" || mode === "opening_6") {
    if (list.length < 6) {
      return {
        mode: "preset_6",
        commit,
        slots: [],
        warnings,
        error: "Pick 6 programs before Take",
      };
    }
    if (list.length > 6) {
      warnings.push(`Ignored ${list.length - 6} extra program(s); cap is 6`);
    }
    const chosen = list.slice(0, 6);
    return attachFallbacks(
      finishPlan(
        {
          mode: "preset_6",
          commit,
          slots: chosen.map((program, i) => {
            const box = i + 1;
            const encoderId = encoderIdForBox(box, boxMap);
            if (!encoderId) {
              return null;
            }
            return slot(i + 1, encoderId, program, stripedTvs(6, i + 1), {
              boxNumber: box,
              switchTvs: stripedTvs(6, i + 1),
            });
          }).filter(Boolean),
          warnings,
          freeBoxes: [7, 8, 9, 10],
        },
        chosen
      ),
      busyEncoderIds
    );
  }

  // Legacy stripe presets (kept for tests / older plans; panel no longer offers them).
  const stripeCount = { preset_2: 4, preset_5: 5, preset_8: 8, preset_3: 9 }[mode];
  if (stripeCount) {
    const n = stripeCount;
    if (list.length === 0) return { mode, commit, slots: [], warnings, error: "No program selected" };
    if (list.length > n) {
      warnings.push(`Ignored ${list.length - n} extra program(s); cap is ${n}`);
    }
    const chosen = list.slice(0, n);
    return attachFallbacks(
      finishPlan(
        {
          mode,
          commit,
          slots: chosen.map((program, i) =>
            slot(i + 1, encoderIdForOrdinal(i + 1), program, stripedTvs(n, i + 1))
          ),
          warnings,
        },
        chosen
      ),
      busyEncoderIds
    );
  }

  // Numbered-box edit: never prompt for replacement; retune the whole highlighted group.
  if (mode === "box_edit") {
    if (!list[0]) return { mode, commit, slots: [], warnings, error: "No program selected" };
    const box = Number(boxNumber);
    if (!Number.isInteger(box) || box < 1 || box > 10) {
      return { mode, commit, slots: [], warnings, error: "No box selected" };
    }
    const encoderId = encoderIdForBox(box, boxMap);
    if (!encoderId) {
      return { mode, commit, slots: [], warnings, error: `Box ${box} has no encoder mapping` };
    }
    const match = findSameChannelRoute(assignments, list[0], boxMap, {
      preferBoxNumber: box,
      preferEncoderId: encoderId,
    });
    if (match && match.encoderId !== encoderId && match.boxNumber !== box) {
      const pending = Array.isArray(pendingTvs) ? [...new Set(pendingTvs)] : [];
      if (!pending.length) {
        return { mode, commit, slots: [], warnings, error: "No TVs selected" };
      }
      return sameChannelJoinPlan({
        mode,
        commit,
        program: list[0],
        chosenTvs: pending,
        match,
        warnings,
        busyEncoderIds,
      });
    }
    const existing = Array.isArray(existingTvs)
      ? [...new Set(existingTvs)]
      : [...(routeForBox(assignments, box, boxMap)?.tvs || [])];
    const pending = Array.isArray(pendingTvs)
      ? [...new Set(pendingTvs)]
      : [...new Set(selectedTvs)].filter((tv) => !existing.includes(tv));
    const audience = [...new Set([...existing, ...pending])].sort((a, b) => a - b);
    if (!audience.length) {
      return { mode, commit, slots: [], warnings, error: "No TVs selected" };
    }
    const current = routeForBox(assignments, box, boxMap);
    const channelChanged = !current || !sameChannel(current?.channel, list[0]);
    // RXs already on this encoder stay; only pending additions need a source switch.
    const switchTvs = pending.filter((tv) => !existing.includes(tv));
    if (!channelChanged && !switchTvs.length) {
      return { mode, commit, slots: [], warnings, error: "No changes to apply" };
    }
    return attachFallbacks(
      finishPlan(
        {
          mode,
          commit,
          slots: [
            slot(1, encoderId, list[0], audience, {
              boxNumber: box,
              switchTvs,
              skipTune: !channelChanged,
            }),
          ],
          warnings,
          impact: takeImpactSummary({
            existingTvs: existing,
            pendingTvs: pending,
            channelChanged,
          }),
        },
        [list[0]]
      ),
      busyEncoderIds
    );
  }

  if (mode === "adhoc" || mode === "add_program") {
    if (!list[0]) return { mode, commit, slots: [], warnings, error: "No program selected" };
    const tvs = [...new Set(selectedTvs)].sort((a, b) => a - b);
    if (tvs.length === 0) return { mode, commit, slots: [], warnings, error: "No TVs selected" };

    const sameChannelMatch = findSameChannelRoute(assignments, list[0], boxMap);
    if (sameChannelMatch) {
      return sameChannelJoinPlan({
        mode: "adhoc",
        commit,
        program: list[0],
        chosenTvs: tvs,
        match: sameChannelMatch,
        warnings,
        busyEncoderIds,
      });
    }

    let encoderId = null;
    let box = null;
    let replaced = null;
    const busyBoxes =
      busyBoxNumbers ??
      listBusyBoxNumbers(assignments, boxMap);

    if (replaceBoxNumber != null || replaceEncoderId) {
      const choices = listReplaceChoices(assignments, { selectedTvs: tvs, boxMap });
      if (replaceBoxNumber != null) {
        const choice = choices.find((item) => item.boxNumber === Number(replaceBoxNumber));
        if (!choice) {
          return {
            mode,
            commit,
            slots: [],
            warnings,
            error: "Choose a box to replace",
            replaceChoices: choices,
          };
        }
        encoderId = choice.encoderId;
        box = choice.boxNumber;
      } else {
        if (!choices.some((choice) => choice.encoderId === replaceEncoderId)) {
          const stillOn = listReplaceChoices(assignments, { boxMap }).some(
            (choice) => choice.encoderId === replaceEncoderId
          );
          if (stillOn) {
            return {
              mode,
              commit,
              slots: [],
              warnings,
              error: "No free encoders",
              replaceChoices: choices,
            };
          }
          return { mode, commit, slots: [], warnings, error: "Choose a program to replace" };
        }
        encoderId = replaceEncoderId;
        box = boxNumberForEncoder(encoderId, boxMap);
        const info = replacedProgram(assignments, replaceEncoderId, tvs);
        if (info?.offTvs?.length) replaced = { ...info, explicit: true };
      }
      if (replaceBoxNumber != null) {
        const info = replacedProgram(assignments, encoderId, tvs);
        if (info?.offTvs?.length) replaced = { ...info, explicit: true };
      }
    } else {
      const busyEnc = new Set(busyEncoderIds || []);
      for (const busyBox of busyBoxes) {
        const mapped = encoderIdForBox(busyBox, boxMap);
        if (mapped) busyEnc.add(mapped);
      }
      const freeBoxes = listFreeBoxes(busyBoxes, { includeSpare: true });
      let pickedBox = null;
      let pickedEnc = null;
      for (const candidate of freeBoxes) {
        const enc = encoderIdForBox(candidate, boxMap);
        if (!enc || busyEnc.has(enc)) continue;
        pickedBox = candidate;
        pickedEnc = enc;
        break;
      }
      if (pickedEnc) {
        box = pickedBox;
        encoderId = pickedEnc;
      } else {
        const free = listFreeEncoders([...busyEnc], { includeSpare: true });
        if (free.length > 0) {
          encoderId = free[0];
          box = boxNumberForEncoder(encoderId, boxMap);
        } else {
          const covered = singleEncoderForTvs(assignments, tvs);
          const info = covered ? replacedProgram(assignments, covered, tvs) : null;
          // Retune only when the selection is that box's whole audience.
          if (covered && !info?.offTvs?.length) {
            encoderId = covered;
            box = boxNumberForEncoder(encoderId, boxMap);
          } else {
            return {
              mode,
              commit,
              slots: [],
              warnings,
              error: "No free encoders",
              replaceChoices: listReplaceChoices(assignments, { selectedTvs: tvs, boxMap }),
            };
          }
        }
      }
    }

    if (!encoderId) {
      return { mode, commit, slots: [], warnings, error: "No free encoders" };
    }

    return attachFallbacks(
      finishPlan(
        {
          mode: "adhoc",
          commit,
          slots: [slot(1, encoderId, list[0], tvs, { boxNumber: box, switchTvs: tvs })],
          warnings,
          ...(replaced ? { replaced } : {}),
        },
        [list[0]]
      ),
      busyEncoderIds
    );
  }

  return { mode, commit, slots: [], warnings, error: `Unknown mode: ${mode}` };
}
