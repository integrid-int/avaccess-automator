import {
  applyAssignment,
  applyRoutePlan,
  createEmptyAssignments,
  getAssignmentForProgram,
  getAssignmentForTv,
  listBusyEncoderIds,
  loadAssignments,
  resolveSendPresetId,
  saveAssignments,
} from "./assignment-store.js?v=20";
import {
  GUIDE_CHANNELS,
  PRACTICE_STORAGE_KEY,
  PRESETS,
  SPECTRUM_ZIP,
  SPORTS,
  STORAGE_KEY,
  TOKENS,
  filterGuideChannels,
  isSportsScheduleFresh,
  mergeGuideWithEpg,
  range,
  SPORTS_FALLBACK_BANNER,
  SPORTS_STALE_BANNER,
  takeBlockReason,
} from "./panel-data.js?v=26";
import {
  buildRoutePlan,
  leftoverTvsKeepShowingCopy,
  listReplaceChoices,
  planNeedsReuseConfirm,
  reuseConfirmKey,
  takeImpactSummary,
} from "./route-planner.js?v=27";
import {
  createInFlightLock,
  isTakeArmed,
  liveCommitFromStates,
  liveCommitToggleArgs,
  runDryRunSend,
  runLiveSendSafe,
} from "./live-execute.js?v=22";
import {
  assignmentsFromSnapshot,
  boxDetailHeading,
  nextBoxChannelStatusAt,
  boxForChannel,
  boxTabModel,
  busyBoxesFromState,
  emptyBoxMap,
  findProgramGame,
  impactForBoxEdit,
  mergePending,
  normalizeBoxMap,
  openingProgress,
  routingAssignments,
  ROOM_SNAPSHOT_SCRIPT,
  togglePendingTv,
  tvTileModel,
} from "./box-board.js?v=6";
import {
  captureScrollPositions,
  commitModeBanner,
  restoreScrollPositions,
  teamInitials,
} from "./panel-view.js?v=1";
import { ROOM_CSS, cecCallArgs, parseCecReport, roomScreenHtml } from "./room-cec.js?v=1";

const DEFAULT_STATE = {
  screen: "browse-sport",
  sportId: SPORTS[0]?.id ?? null,
  leagueId: "all",
  guideQuery: "",
  selectedContent: null,
  selectedTvs: [],
  selectedPresetId: null,
  destMode: "tvs",
  contentMode: "sports",
  entryPath: "content",
  groupMode: "box_edit",
  selectedPrograms: [],
  lastPlan: null,
  liveCommit: false,
  selectedTvSetId: null,
  selectedBoxNumber: 1,
  pendingTvs: [],
  boardMode: "box", // box | add_program | opening_6
  replaceEncoderId: null,
  replaceBoxNumber: null,
  replaceDismissed: false,
  reuseConfirmKey: null,
  draftSetId: null,
  draftName: "",
  draftTvs: [],
  setError: "",
  roomOpen: false,
  roomTv: 12,
  roomConfirm: false,
  roomNote: "",
  snapshotError: "",
  snapshotAt: null,
};

const LIVE_BLOCKED_WARNING = "Live blocked: inventory not ready";
const LIVE_BLOCKED_REASON = "Live commit is off until the room inventory is set up.";
const LIVE_COMMIT_SWITCH_FAILED = "Could not change Live commit in Home Assistant.";
const INVENTORY_JSON_URL = "/local/avaccess/inventory.json";
const GUIDE_EPG_JSON_URL = "/local/avaccess/guide_epg.json";
const GUIDE_CHANNELS_JSON_URL = "/local/avaccess/guide_channels.json";
// Sports pages use the DirecTV sports-info slate only. Guide listings are TV Passport.
const SPORTS_JSON_URL = "/local/avaccess/sports_schedule.json";
const SPORTS_SOURCE = "directv-sports-info";
const TV_SETS_JSON_URL = "/local/avaccess/custom_tv_sets.json";
const TV_SETS_KEY = "avaccess-tv-sets-v1";
const TV_SETS_SOURCE = "tv-sets";
const MAX_TV_SETS = 8;
const GUIDE_SEARCH_DELAY_MS = 300;
const GUIDE_UNAVAILABLE_BANNER =
  "Guide listings unavailable — channel list only";

const SCREEN_TITLES = {
  "browse-sport": "Sports",
  "browse-guide": "Guide",
  "now-playing": "Now playing",
  "browse-tvs": "TVs",
  destination: "Destination",
  "content-picker": "Content Picker",
  "program-picker": "Program Picker",
};

class PanelHealth extends HTMLElement {
  constructor() {
    super();
    this._hass = null;
    this._panel = null;
    this._state = { ...DEFAULT_STATE };
    this._assignments = createEmptyAssignments();
    this._assignmentsKey = null;
    this._boundClick = this._onClick.bind(this);
    this._boundInput = this._onInput.bind(this);
    this._boundLogoError = this._onLogoError.bind(this);
    this._failedLogos = new Set();
    this._renderedHtml = null;
    this._boxMap = emptyBoxMap();
    this._roomSnapshot = null;
    this._snapshotBusy = false;
    this._visibilityHandler = null;
    this._eventsBound = false;
    this._inventoryLiveReady = false;
    this._inventoryLoaded = false;
    this._liveCommitError = "";
    this.guideEpg = null;
    this.guideEpgAvailable = false;
    this.guideChannels = null;
    this.sportsSchedule = null;
    this.sportsGeneratedAt = null;
    this.sportsStatus = "loading";
    this._boxChannelStatusTimer = null;
    this._guideSearchTimer = null;
    this._guideQueryDraft = null;
    this._sendLock = createInFlightLock();
    this._sending = false;
    this._roomBusy = false;
    this._roomMarks = {};
  }

  get hass() {
    return this._hass;
  }

  set hass(hass) {
    this._hass = hass;
    const liveBefore = this._state.liveCommit;
    this._syncLiveCommitFromHass();
    // HA pushes state often. Rebuilding the guide while a letter is in the
    // box drops focus, so wait until the search pause finishes.
    if (this._guideSearchTimer || this._searchInputIsFocused()) {
      if (this._state.liveCommit !== liveBefore) this.render();
      return;
    }
    this.render();
  }

  set panel(panelConfig) {
    this._panel = panelConfig;
    this.render();
  }

  connectedCallback() {
    this._enableKioskFromUrl();
    this._reloadAssignments();
    this._tvSets = this._loadTvSetsFromStorage() ?? [];
    if (!this._eventsBound) {
      this.addEventListener("click", this._boundClick);
      this.addEventListener("input", this._boundInput);
      // Image error events do not bubble; capture them on the way down.
      this.addEventListener("error", this._boundLogoError, true);
      this._eventsBound = true;
    }
    if (!this._visibilityHandler) {
      this._visibilityHandler = () => {
        if (document.visibilityState === "visible") this._refreshRoomSnapshot({ quiet: true });
      };
      document.addEventListener("visibilitychange", this._visibilityHandler);
    }
    this._loadInventoryLiveReady();
    this._loadTvSets();
    this._loadGuideChannels();
    this._loadGuideEpg();
    this._loadSportsSchedule();
    this._refreshRoomSnapshot({ quiet: true });
    this._scheduleBoxChannelStatus();
    this.render();
  }

  disconnectedCallback() {
    if (this._eventsBound) {
      this.removeEventListener("click", this._boundClick);
      this.removeEventListener("input", this._boundInput);
      this.removeEventListener("error", this._boundLogoError, true);
      this._eventsBound = false;
    }
    if (this._visibilityHandler) {
      document.removeEventListener("visibilitychange", this._visibilityHandler);
      this._visibilityHandler = null;
    }
    this._clearBoxChannelStatusTimer();
    if (this._guideSearchTimer) {
      clearTimeout(this._guideSearchTimer);
      this._guideSearchTimer = null;
    }
  }

  // ?kiosk hides the Home Assistant sidebar and header. The panel fills the window.
  _enableKioskFromUrl() {
    const params = new URLSearchParams(window.location.search);
    if (!params.has("kiosk")) return;
    const enable = () => {
      window.dispatchEvent(new CustomEvent("hass-kiosk-mode", { detail: { enable: true } }));
    };
    enable();
    window.setTimeout(enable, 0);
  }

  // PRACTICE and LIVE keep separate occupancy stores; _assignments always holds
  // the store for the mode the panel is in.
  _occupancyKey() {
    return this._state.liveCommit && this._inventoryLiveReady ? STORAGE_KEY : PRACTICE_STORAGE_KEY;
  }

  _reloadAssignments() {
    const key = this._occupancyKey();
    const storage = this._storage();
    this._assignmentsKey = key;
    this._assignments = storage ? loadAssignments(storage, key) : createEmptyAssignments();
  }

  _syncOccupancyStore() {
    if (this._assignmentsKey === this._occupancyKey()) return;
    this._reloadAssignments();
    // Replace and Confirm choices were made against the other mode's boxes.
    this._state = { ...this._state, ...this._clearReplaceChoice() };
  }

  // `key` is the store the assignments were derived from. A Live send that
  // finishes after the mode switched still lands in the Live store only.
  _saveAssignments(assignments, key = this._assignmentsKey ?? this._occupancyKey()) {
    const storage = this._storage();
    if (storage) {
      saveAssignments(storage, key, assignments);
    }
    this._assignmentsKey ??= key;
    if (key === this._assignmentsKey) {
      this._assignments = assignments;
    }
  }

  _loadTvSetsFromStorage() {
    const storage = this._storage();
    if (!storage) return null;
    try {
      const raw = storage.getItem(TV_SETS_KEY);
      if (!raw) return null;
      return normalizeTvSets(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async _loadTvSets() {
    if (this._storage()?.getItem(TV_SETS_KEY)) return;
    try {
      const response = await fetch(TV_SETS_JSON_URL, { cache: "no-store" });
      if (!response.ok) return;
      const payload = await response.json();
      if (payload?.source !== TV_SETS_SOURCE) return;
      const sets = normalizeTvSets(payload);
      if (!sets.length) return;
      this._tvSets = sets;
      if (this.isConnected) this.render();
    } catch {
      // The iPad copy is the working set until Home Assistant has the file.
    }
  }

  async _persistTvSets() {
    const payload = { source: TV_SETS_SOURCE, sets: this._tvSets };
    const storage = this._storage();
    if (storage) storage.setItem(TV_SETS_KEY, JSON.stringify(payload));
    if (!this.hass?.callService) return;
    try {
      const sets_b64 = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
      await this.hass.callService("shell_command", "avaccess_save_tv_sets", { sets_b64 });
    } catch {
      // The iPad still has the sets. A new iPad picks them up after the file save works.
    }
  }

  _clearReplaceChoice() {
    return {
      replaceEncoderId: null,
      replaceBoxNumber: null,
      replaceDismissed: false,
      reuseConfirmKey: null,
    };
  }

  _clearRoomState() {
    const storage = this._storage();
    if (storage) {
      try {
        storage.removeItem(STORAGE_KEY);
        storage.removeItem(PRACTICE_STORAGE_KEY);
      } catch {
        // Occupancy is local to this iPad; a blocked store still resets the panel.
      }
    }
    this._assignments = createEmptyAssignments();
    this._roomSnapshot = null;
    this._setState({
      lastPlan: null,
      pendingTvs: [],
      selectedTvs: [],
      snapshotError: "",
      snapshotAt: null,
      ...this._clearReplaceChoice(),
    });
  }

  async _refreshRoomSnapshot({ quiet = false } = {}) {
    if (this._snapshotBusy) return;
    this._snapshotBusy = true;
    if (!quiet) this._setState({ snapshotError: "" });
    try {
      const callService = this.hass?.callService?.bind(this.hass);
      if (typeof callService !== "function") {
        if (!quiet) {
          this._setState({ snapshotError: "Home Assistant is not connected for Refresh." });
        }
        return;
      }
      const response = await callService(
        "script",
        ROOM_SNAPSHOT_SCRIPT,
        {},
        undefined,
        true,
        true
      );
      const stdout =
        response?.response?.stdout ??
        response?.stdout ??
        (typeof response === "string" ? response : null);
      let snapshot = null;
      if (typeof stdout === "string") {
        const lines = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          try {
            const parsed = JSON.parse(lines[i]);
            if (parsed && typeof parsed === "object" && Array.isArray(parsed.boxes)) {
              snapshot = parsed;
              break;
            }
          } catch {
            // keep scanning
          }
        }
      }
      if (!snapshot?.ok) {
        const err =
          snapshot?.errors?.[0] ||
          "Refresh failed: no room snapshot from Home Assistant";
        this._setState({ snapshotError: String(err) });
        return;
      }
      this._roomSnapshot = snapshot;
      const nextMap = normalizeBoxMap(snapshot.boxMap);
      if (Object.keys(nextMap).length) this._boxMap = nextMap;
      // Live only: adopt hardware occupancy when the snapshot reports known TVs.
      // An empty/unknown snapshot must not wipe routes that Take just wrote.
      if (this._state.liveCommit && this._inventoryLiveReady) {
        const fromHw = assignmentsFromSnapshot(snapshot);
        const hasMembership = Object.values(fromHw).some((route) => route?.tvs?.length);
        if (hasMembership) {
          this._saveAssignments(fromHw, STORAGE_KEY);
        }
      }
      const boxNumber = this._state.selectedBoxNumber || 1;
      const followingBox =
        this._state.boardMode === "box" &&
        (!this._state.selectedContent || String(this._state.selectedContent.id || "").startsWith("box-"));
      const boxContent = followingBox ? this._contentForBoxProgram(this._boxModel(boxNumber)) : null;
      this._setState({
        snapshotAt: snapshot.generatedAt || new Date().toISOString(),
        snapshotError: "",
        pendingTvs: [],
        ...(followingBox
          ? {
              selectedContent: boxContent,
              sportId: boxContent?.kind === "game" && boxContent.sportId ? boxContent.sportId : this._state.sportId,
              leagueId: boxContent?.kind === "game" && boxContent.sportId ? "all" : this._state.leagueId,
            }
          : {}),
      });
    } catch (error) {
      this._setState({
        snapshotError: `Refresh failed: ${error?.message ?? error}`,
      });
    } finally {
      this._snapshotBusy = false;
      if (this.isConnected) this.render();
    }
  }

  /** Guide, then sports, then the tuned channel. Fires at local :00 and :30. */
  _refreshBoxChannelStatus() {
    this._loadGuideEpg();
    this._loadSportsSchedule();
    this._refreshRoomSnapshot({ quiet: true });
  }

  _clearBoxChannelStatusTimer() {
    if (this._boxChannelStatusTimer) {
      clearTimeout(this._boxChannelStatusTimer);
      this._boxChannelStatusTimer = null;
    }
  }

  _scheduleBoxChannelStatus() {
    this._clearBoxChannelStatusTimer();
    const delay = Math.max(0, nextBoxChannelStatusAt(new Date()) - Date.now());
    this._boxChannelStatusTimer = setTimeout(() => {
      this._boxChannelStatusTimer = null;
      this._refreshBoxChannelStatus();
      if (this.isConnected) this._scheduleBoxChannelStatus();
    }, delay);
  }

  _boxLookup() {
    return {
      snapshot: this._roomSnapshot,
      assignments: this._assignments,
      boxMap: this._boxMap,
      guideEpg: this.guideEpg,
      sports: this.sportsSchedule,
    };
  }

  _selectedBoxModel() {
    return boxTabModel(this._state.selectedBoxNumber || 1, this._boxLookup());
  }

  _boxModel(boxNumber) {
    return boxTabModel(boxNumber, this._boxLookup());
  }

  /** Selected source for the program already on this box. Null when unknown. */
  _contentForBoxProgram(model) {
    if (!model?.programLabel || model.programLabel === "Offline") return null;
    const games = [];
    for (const sport of this._sports()) {
      for (const game of sport.games || []) {
        games.push({ ...game, sportId: sport.id });
      }
    }
    const game = findProgramGame(model, games);
    if (game) {
      const major = model.channel ? String(model.channel).split(/[-.]/)[0] : "";
      return {
        ...game,
        kind: "game",
        sportId: game.sportId,
        channelNumber: major || (game.channelNumber != null && String(game.channelNumber).trim()
          ? String(game.channelNumber)
          : null),
      };
    }
    if (!model.channel) {
      return {
        kind: "game",
        id: `box-${model.boxNumber}-program`,
        away: model.programLabel,
        home: "",
        channel: model.station || "",
        channelNumber: null,
        sportId: null,
      };
    }
    const major = String(model.channel).split(/[-.]/)[0];
    return {
      kind: "channel",
      id: `box-${model.boxNumber}-program`,
      number: major,
      name: model.programLabel,
      channelNumber: String(model.channel),
    };
  }

  _selectBox(boxNumber) {
    const model = this._boxModel(boxNumber);
    const content = this._contentForBoxProgram(model);
    const leaveOverlay = this._state.screen === "edit-sets" || this._state.screen === "now-playing";
    this._setState({
      boardMode: "box",
      selectedBoxNumber: boxNumber,
      pendingTvs: [],
      selectedTvs: [...(model.tvs || [])],
      selectedPresetId: null,
      selectedTvSetId: null,
      destMode: "tvs",
      groupMode: "box_edit",
      selectedContent: content,
      selectedPrograms: [],
      sportId: content?.kind === "game" && content.sportId ? content.sportId : this._state.sportId,
      leagueId: content?.kind === "game" && content.sportId ? "all" : this._state.leagueId,
      screen: leaveOverlay ? "browse-sport" : this._state.screen,
      contentMode: leaveOverlay ? "sports" : this._state.contentMode,
      ...this._clearReplaceChoice(),
    });
  }

  _showBoxProgram() {
    if (this._state.boardMode !== "box") return;
    const model = this._selectedBoxModel();
    const content = this._contentForBoxProgram(model);
    this._setState({
      selectedContent: content,
      selectedPrograms: [],
      sportId: content?.kind === "game" && content.sportId ? content.sportId : this._state.sportId,
      leagueId: content?.kind === "game" && content.sportId ? "all" : this._state.leagueId,
    });
  }

  _existingTvsForSelectedBox() {
    return this._selectedBoxModel().tvs || [];
  }

  _channelChangedForSelectedBox() {
    const content = this._state.selectedContent;
    if (!content) return false;
    const routed = routingAssignments(this._assignments, this._roomSnapshot);
    if (boxForChannel(routed, this._toProgram(content), this._boxMap)) return false;
    const box = this._selectedBoxModel();
    const next = String(content.channelNumber || content.number || content.channel || "").trim();
    const current = String(box.channel || "").trim();
    if (!current) return Boolean(next);
    if (!next) return false;
    return current !== next && current.split(/[-.]/)[0] !== next.split(/[-.]/)[0];
  }

  _gateReuseConfirm(plan) {
    if (!planNeedsReuseConfirm(plan)) return false;
    const key = reuseConfirmKey(plan);
    if (this._state.reuseConfirmKey === key) return false;
    this._setState({ lastPlan: plan, reuseConfirmKey: key });
    return true;
  }

  _storage() {
    try {
      return globalThis.localStorage ?? null;
    } catch {
      return null;
    }
  }

  _setState(nextState) {
    this._state = { ...this._state, ...nextState };
    this.render();
  }

  async _loadInventoryLiveReady() {
    try {
      const response = await fetch(INVENTORY_JSON_URL);
      if (!response.ok) {
        this._inventoryLiveReady = false;
      } else {
        const inventory = await response.json();
        this._inventoryLiveReady = isInventoryLiveReady(inventory);
      }
    } catch {
      this._inventoryLiveReady = false;
    }
    this._inventoryLoaded = true;
    if (this._state.liveCommit && !this._inventoryLiveReady) {
      this._state = { ...this._state, liveCommit: false };
    }
    this._syncLiveCommitFromHass();
    if (this.isConnected) this.render();
  }

  async _loadGuideEpg() {
    try {
      const response = await fetch(GUIDE_EPG_JSON_URL, { cache: "no-store" });
      if (!response.ok) {
        this.guideEpg = null;
        this.guideEpgAvailable = false;
      } else {
        const feed = await response.json();
        this.guideEpg = feed;
        const { epgAvailable } = mergeGuideWithEpg(this._lineup(), feed);
        this.guideEpgAvailable = epgAvailable;
      }
    } catch {
      this.guideEpg = null;
      this.guideEpgAvailable = false;
    }
    if (this.isConnected) this.render();
  }

  async _loadGuideChannels() {
    try {
      const response = await fetch(GUIDE_CHANNELS_JSON_URL, { cache: "no-store" });
      if (response.ok) {
        const payload = await response.json();
        if (payload.source === "tvpassport:5960D" && Array.isArray(payload.channels) && payload.channels.length) {
          this.guideChannels = payload.channels;
        }
      }
    } catch {
      this.guideChannels = this.guideChannels || null;
    }
    if (this.isConnected) this.render();
  }

  _lineup() {
    return this.guideChannels?.length ? this.guideChannels : GUIDE_CHANNELS;
  }

  async _loadSportsSchedule() {
    try {
      const response = await fetch(SPORTS_JSON_URL, { cache: "no-store" });
      if (response.ok) {
        const payload = await response.json();
        if (
          payload.source === SPORTS_SOURCE &&
          Array.isArray(payload.sports) &&
          payload.sports.length
        ) {
          this.sportsSchedule = payload.sports;
          this.sportsGeneratedAt = payload.generatedAt ?? null;
          this.sportsStatus = "ok";
          if (this.isConnected) this.render();
          return;
        }
      }
    } catch {
      this.sportsSchedule = this.sportsSchedule || null;
    }
    if (!this.sportsSchedule?.length) {
      this.sportsGeneratedAt = null;
      this.sportsStatus = "fallback";
    }
    if (this.isConnected) this.render();
  }

  _sports() {
    return this.sportsSchedule?.length ? this.sportsSchedule : SPORTS;
  }

  _usingSportsFallback() {
    return this.sportsStatus !== "ok";
  }

  _sportsScheduleBannerHtml() {
    if (this.sportsStatus === "fallback") {
      return `<div class="sports-schedule-banner" role="status">${escapeHtml(SPORTS_FALLBACK_BANNER)}</div>`;
    }
    if (
      this.sportsStatus === "ok" &&
      !isSportsScheduleFresh({ generatedAt: this.sportsGeneratedAt })
    ) {
      return `<div class="sports-schedule-banner" role="status">${escapeHtml(SPORTS_STALE_BANNER)}</div>`;
    }
    return "";
  }

  _selectedProgramsForTake() {
    if (this._isMultiPreset() && this._state.selectedPrograms.length) {
      return this._state.selectedPrograms;
    }
    if (this._state.selectedPrograms?.length) return this._state.selectedPrograms;
    const program = this._toProgram(this._state.selectedContent);
    return program ? [program] : [];
  }

  _guideFeedState() {
    const { channels, epgAvailable } = mergeGuideWithEpg(this._lineup(), this.guideEpg);
    const sorted = [...channels].sort(
      (a, b) => channelNumberValue(a.number) - channelNumberValue(b.number)
    );
    return {
      channels: filterGuideChannels(sorted, this._state.guideQuery),
      guideEpgAvailable: epgAvailable,
    };
  }

  _guideUnavailableBannerHtml(guideEpgAvailable) {
    if (guideEpgAvailable) return "";
    return `<div class="guide-epg-banner" role="status">${GUIDE_UNAVAILABLE_BANNER}</div>`;
  }

  // Home Assistant's boolean is the only source of truth; the panel never holds
  // a local Live flag that could disagree with what the server will allow.
  _syncLiveCommitFromHass() {
    if (this._inventoryLoaded && this._hass?.states) {
      const liveCommit = liveCommitFromStates(this._hass.states, this._inventoryLiveReady);
      if (this._state.liveCommit !== liveCommit) {
        this._state = { ...this._state, liveCommit };
      }
    }
    this._syncOccupancyStore();
  }

  async _toggleLiveCommit() {
    if (!this._inventoryLiveReady) return;
    if (typeof this.hass?.callService !== "function") {
      this._liveCommitError = LIVE_COMMIT_SWITCH_FAILED;
      this.render();
      return;
    }
    try {
      await this.hass.callService(...liveCommitToggleArgs(this._state.liveCommit));
      this._liveCommitError = "";
    } catch {
      this._liveCommitError = LIVE_COMMIT_SWITCH_FAILED;
    }
    this.render();
  }

  _renderLiveCommitToggle() {
    const ready = this._inventoryLiveReady;
    const active = this._state.liveCommit;
    const tip = ready
      ? "When on, Take tunes DirecTV and switches only the TVs that need a new source"
      : LIVE_BLOCKED_REASON;
    const switchError = ready ? this._liveCommitError : "";
    const hint = switchError
      ? switchError
      : ready
        ? active
          ? "LIVE — Take changes the TVs"
          : "PRACTICE — Take only plans; TVs do not change"
        : LIVE_BLOCKED_REASON;
    return `
      <button
        type="button"
        class="live-commit-toggle ${active ? "is-active" : ""}"
        data-action="toggle-live-commit"
        title="${escapeAttr(tip)}"
        ${ready ? "" : "disabled aria-disabled=\"true\""}
        aria-pressed="${active ? "true" : "false"}"
      >
        Live commit: ${active ? "ON" : "OFF"}
      </button>
      <span class="live-commit-hint ${ready && !switchError ? "" : "is-blocked"}" role="status">${escapeHtml(hint)}</span>
      <button type="button" class="link-button" data-action="clear-room-state">Clear room state</button>
    `;
  }

  _renderBoxTabs() {
    const selected = this._state.selectedBoxNumber || 1;
    const tabs = range(1, 10)
      .map((boxNumber) => {
        const model = this._boxModel(boxNumber);
        const on = selected === boxNumber && this._state.boardMode === "box" ? " on" : "";
        return `
          <button
            type="button"
            class="box-tab${on}"
            data-action="select-box"
            data-value="${boxNumber}"
          >
            <span class="box-tab-num">Box ${boxNumber}</span>
            <span class="box-tab-station">${escapeHtml(model.programLabel || model.short)}</span>
            <span class="box-tab-count">${model.tvCount} TV${model.tvCount === 1 ? "" : "s"}</span>
            <span class="box-tab-status">${escapeHtml(model.statusWord)}</span>
          </button>
        `;
      })
      .join("");
    const addOn = this._state.boardMode === "add_program" ? " on" : "";
    const openOn = this._state.boardMode === "opening_6" ? " on" : "";
    return `
      <div class="box-tabs-row" role="tablist" aria-label="DirecTV boxes">
        ${tabs}
        <button type="button" class="box-tab action-tab${addOn}" data-action="add-program">Add program</button>
        <button type="button" class="box-tab action-tab${openOn}" data-action="opening-6">6 Programs</button>
      </div>
    `;
  }

  _deepActiveElement() {
    let node = document.activeElement;
    while (node && node.shadowRoot && node.shadowRoot.activeElement) {
      node = node.shadowRoot.activeElement;
    }
    return node;
  }

  _searchInputIsFocused() {
    const active = this._deepActiveElement();
    return active?.dataset?.action === "guide-search";
  }

  _captureNamedCaret(action) {
    const active = this.querySelector?.(`[data-action="${action}"]`);
    if (!active || this._deepActiveElement() !== active) return null;
    return { start: active.selectionStart, end: active.selectionEnd };
  }

  _restoreNamedCaret(action, snapshot) {
    if (!snapshot) return;
    const input = this.querySelector?.(`[data-action="${action}"]`);
    if (!input) return;
    input.focus({ preventScroll: true });
    try {
      input.setSelectionRange(snapshot.start, snapshot.end);
    } catch {
      // Focus alone keeps the field usable.
    }
  }

  _captureGuideSearchCaret() {
    const active = this.querySelector?.('[data-action="guide-search"]');
    if (!active || this._deepActiveElement() !== active) return null;
    return {
      value: active.value,
      start: active.selectionStart,
      end: active.selectionEnd,
    };
  }

  _restoreGuideSearchCaret(snapshot) {
    const input = this.querySelector?.('[data-action="guide-search"]');
    if (!input) return;
    const typing = this._guideSearchTimer != null && this._guideQueryDraft != null;
    if (!snapshot && !typing) return;
    if (typing && this._guideQueryDraft !== input.value) {
      input.value = this._guideQueryDraft;
    }
    input.focus({ preventScroll: true });
    try {
      const start = snapshot?.start ?? input.value.length;
      const end = snapshot?.end ?? start;
      input.setSelectionRange(start, end);
    } catch {
      // Some input types reject selection ranges; focus alone is enough.
    }
  }

  _routeBadgeHtml(routeId) {
    const route = getAssignmentForProgram(this._assignments, routeId);
    if (!route?.tvs?.length) return "";
    const count = route.tvs.length;
    const preview = route.tvs.slice(0, 3).join(", ");
    const label = count <= 3 ? `TVs ${preview}` : `${count} TVs`;
    return `<span class="route-badge">${escapeHtml(label)}</span>`;
  }

  _teamLogoHtml(url, name, size) {
    const initials = teamInitials(name);
    if (!url || this._failedLogos.has(url)) {
      return `<span class="team-logo team-initials" aria-hidden="true">${escapeHtml(initials)}</span>`;
    }
    return `<img class="team-logo" src="${escapeAttr(url)}" alt="" width="${size}" height="${size}" loading="lazy" data-initials="${escapeAttr(initials)}">`;
  }

  _onLogoError(event) {
    const img = event.target;
    if (img?.tagName !== "IMG" || !img.classList.contains("team-logo")) return;
    const url = img.getAttribute("src");
    if (url) this._failedLogos.add(url);
    const tile = document.createElement("span");
    tile.className = "team-logo team-initials";
    tile.setAttribute("aria-hidden", "true");
    tile.textContent = img.dataset.initials || "?";
    img.replaceWith(tile);
  }

  _activeSport() {
    const sports = this._sports();
    return sports.find((sport) => sport.id === this._state.sportId) ?? sports[0];
  }

  _gamesFor(sport) {
    const games = sport?.games ?? [];
    const leagueId = this._state.leagueId || "all";
    if (leagueId === "all") return games;
    const matched = games.filter((game) => game.leagueId === leagueId);
    return matched.length ? matched : games;
  }

  _gameLabel(game) {
    if (!game?.home) return game?.away || "";
    return `${game.away} @ ${game.home}`;
  }

  _renderLeagueChips(sport) {
    const leagues = Array.isArray(sport?.leagues) ? sport.leagues : [];
    if (leagues.length < 2) return "";
    const active = this._state.leagueId || "all";
    const buttons = [
      `<button type="button" class="chip ${active === "all" ? "is-active" : ""}" data-action="select-league" data-value="all">All</button>`,
      ...leagues.map(
        (league) => `
          <button
            type="button"
            class="chip ${active === league.id ? "is-active" : ""}"
            data-action="select-league"
            data-value="${escapeAttr(league.id)}"
          >${escapeHtml(league.chipTitle ?? league.title)}</button>
        `
      ),
    ];
    return `<nav class="chips league-chips" aria-label="Leagues" data-scroll-key="league-chips:${escapeAttr(sport?.id ?? "")}">${buttons.join("")}</nav>`;
  }

  _selectedContentLabel() {
    const content = this._state.selectedContent;
    if (!content) return "No content selected";
    if (content.kind === "channel") return `${content.number} ${content.name}`;
    return this._gameLabel(content);
  }

  async _sendCec(action) {
    if (!this._state.liveCommit || this._roomBusy) return;
    if (!this._state.roomOpen) return;
    const tv = this._state.roomTv;
    this._roomBusy = true;
    this._setState({ roomNote: "Sending…", roomConfirm: false });
    try {
      const response = await this.hass.callService(...cecCallArgs(action, action.startsWith("power") ? 0 : tv));
      const report = parseCecReport(response);
      if (!report || report.ok === false) {
        const error = report?.errors?.[0] || "CEC command failed.";
        this._setState({ roomNote: error });
        return;
      }
      if (action === "up" || action === "down" || action === "mute") {
        const mark = { ...(this._roomMarks[tv] || { steps: 0, mute: false }) };
        if (action === "up") mark.steps += 1;
        if (action === "down") mark.steps -= 1;
        if (action === "mute") mark.mute = !mark.mute;
        this._roomMarks[tv] = mark;
      }
      const failed = (report.results || []).filter((row) => row && row.ok === false);
      const accepted = report.accepted ?? (report.results || []).filter((row) => row?.ok).length;
      const note = action === "power-on" || action === "power-off"
        ? `${accepted} receivers accepted.${failed.length ? ` Failed: ${failed.map((row) => row.id).join(", ")}` : ""}`
        : `Sent to TV ${tv}.`;
      this._setState({ roomNote: note });
    } catch {
      this._setState({ roomNote: "CEC command failed." });
    } finally {
      this._roomBusy = false;
      this.render();
    }
  }

  _onClick(event) {
    const target = event.target.closest?.("[data-action]");
    if (!target) return;

    const { action, value } = target.dataset;
    if (
      this._sending &&
      (action === "send-destination" ||
        action === "save-route" ||
        action === "send-plan" ||
        action === "send-tv-first")
    ) {
      return;
    }
    if (action === "open-room") {
      this._setState({ roomOpen: true, roomConfirm: false });
      return;
    }
    if (action === "close-room") {
      this._setState({ roomOpen: false, roomConfirm: false });
      return;
    }
    if (action === "room-tv") {
      const roomTv = Number(value);
      if (roomTv >= 1 && roomTv <= 35) this._setState({ roomTv });
      return;
    }
    if (action === "room-power-off") {
      if (!this._state.liveCommit || this._roomBusy) return;
      this._setState({ roomConfirm: true });
      return;
    }
    if (action === "room-cancel-off") {
      this._setState({ roomConfirm: false });
      return;
    }
    if (action === "room-power-on") {
      this._sendCec("power-on");
      return;
    }
    if (action === "room-confirm-off") {
      this._sendCec("power-off");
      return;
    }
    if (action === "room-vol") {
      this._sendCec(value);
      return;
    }
    if (action === "open-sport" || action === "select-sport") {
      // A guide row must not stay selected after the rail moves to a sport,
      // unless staff are already building a 4- or 9-program list.
      const dropChannel = !this._isMultiPreset() && this._state.selectedContent?.kind === "channel";
      this._setState({
        screen: "browse-sport",
        sportId: value || this._state.sportId,
        leagueId: "all",
        contentMode: "sports",
        entryPath: "content",
        ...(dropChannel ? { selectedContent: null, selectedPrograms: [] } : {}),
      });
      return;
    }
    if (action === "select-league") {
      this._setState({
        screen: "browse-sport",
        leagueId: value || "all",
        contentMode: "sports",
      });
      return;
    }
    if (action === "open-guide") {
      this._setState({
        screen: "browse-guide",
        contentMode: "guide",
        entryPath: "content",
      });
      return;
    }
    if (action === "open-now") {
      this._setState({ screen: "now-playing" });
      return;
    }
    if (action === "open-tvs") {
      this._setDestMode("tvs");
      this._setState({
        selectedTvSetId: null,
        selectedPrograms: [],
        ...this._clearReplaceChoice(),
      });
      return;
    }
    if (action === "open-sets") {
      const first = this._tvSets[0];
      this._setState({
        screen: "edit-sets",
        draftSetId: first?.id ?? null,
        draftName: first?.name ?? "",
        draftTvs: first ? [...first.tvs] : [],
        setError: "",
      });
      return;
    }
    if (action === "new-tv-set") {
      if (this._tvSets.length >= MAX_TV_SETS) {
        this._setState({ setError: "8 sets is the limit. Delete one first." });
        return;
      }
      this._setState({ draftSetId: null, draftName: "", draftTvs: [], setError: "" });
      return;
    }
    if (action === "edit-tv-set") {
      const set = this._tvSets.find((item) => item.id === value);
      if (!set) return;
      this._setState({
        screen: "edit-sets",
        draftSetId: set.id,
        draftName: set.name,
        draftTvs: [...set.tvs],
        setError: "",
      });
      return;
    }
    if (action === "save-tv-set") {
      this._saveTvSet();
      return;
    }
    if (action === "delete-tv-set") {
      this._deleteTvSet();
      return;
    }
    if (action === "select-tv-set") {
      this._selectTvSet(value);
      return;
    }
    if (action === "select-box") {
      const boxNumber = Number(value);
      if (!Number.isInteger(boxNumber)) return;
      this._selectBox(boxNumber);
      return;
    }
    if (action === "select-box-program") {
      this._showBoxProgram();
      return;
    }
    if (action === "add-program") {
      this._setState({
        boardMode: "add_program",
        groupMode: "adhoc",
        destMode: "tvs",
        selectedPresetId: null,
        pendingTvs: [],
        selectedTvs: [],
        ...this._clearReplaceChoice(),
      });
      return;
    }
    if (action === "opening-6") {
      this._setState({
        boardMode: "opening_6",
        groupMode: "preset_6",
        destMode: "presets",
        selectedPresetId: "6_six_programs",
        selectedPrograms: [],
        selectedContent: null,
        pendingTvs: [],
        selectedTvs: [],
        ...this._clearReplaceChoice(),
      });
      return;
    }
    if (action === "cancel-pending") {
      this._setState({ pendingTvs: [], selectedTvs: this._existingTvsForSelectedBox() });
      return;
    }
    if (action === "refresh-room") {
      this._refreshRoomSnapshot();
      return;
    }
    if (action === "choose-replace") {
      const asBox = Number(value);
      if (Number.isInteger(asBox) && asBox >= 1 && asBox <= 10) {
        this._setState({
          replaceBoxNumber: asBox,
          replaceEncoderId: null,
          replaceDismissed: false,
        });
        return;
      }
      this._setState({ replaceEncoderId: value, replaceBoxNumber: null, replaceDismissed: false });
      return;
    }
    if (action === "dismiss-replace") {
      this._setState({ replaceDismissed: true, replaceEncoderId: null });
      return;
    }
    if (action === "reopen-replace") {
      this._setState({ replaceDismissed: false });
      return;
    }
    if (action === "select-game") {
      this._selectGame(value);
      return;
    }
    if (action === "select-channel") {
      this._selectChannel(value);
      return;
    }
    if (action === "open-destination") {
      this._setState({ screen: "destination" });
      return;
    }
    if (action === "set-dest-mode") {
      this._setDestMode(value);
      return;
    }
    if (action === "set-tv-browse-mode") {
      this._setDestMode(value);
      return;
    }
    if (action === "next-choose-content") {
      if (this._state.selectedTvs.length > 0) {
        const preset = PRESETS.find((item) => item.id === this._state.selectedPresetId);
        const groupMode =
          this._state.destMode === "tvs" ? "adhoc" : (preset?.mode ?? "adhoc");
        this._setState({
          screen: "content-picker",
          selectedContent: null,
          selectedPrograms: [],
          groupMode,
        });
      }
      return;
    }
    if (action === "set-content-mode") {
      this._setState({
        contentMode: value === "guide" ? "guide" : "sports",
        selectedContent: null,
      });
      return;
    }
    if (action === "select-group") {
      this._selectGroup(value);
      return;
    }
    if (action === "toggle-program") {
      this._toggleProgram(value);
      return;
    }
    if (action === "clear-programs") {
      this._setState({ selectedPrograms: [] });
      return;
    }
    if (action === "toggle-tv") {
      this._toggleTv(Number(value));
      return;
    }
    if (action === "clear-tvs") {
      if (this._state.screen === "edit-sets") {
        this._setState({ draftTvs: [], setError: "" });
        return;
      }
      this._setState({
        selectedTvs: [],
        selectedPresetId: null,
        selectedTvSetId: null,
        groupMode: null,
        ...this._clearReplaceChoice(),
      });
      return;
    }
    if (action === "send-destination" || action === "save-route") {
      this._sendDestination();
      return;
    }
    if (action === "send-tv-first") {
      this._sendTvFirst();
      return;
    }
    if (action === "toggle-live-commit") {
      this._toggleLiveCommit();
      return;
    }
    if (action === "send-plan") {
      this._sendPlan();
      return;
    }
    if (action === "clear-room-state") {
      this._clearRoomState();
      return;
    }
    if (action === "refresh-room") {
      this._refreshRoomSnapshot();
      return;
    }
    if (action === "dismiss-plan") {
      this._setState({ lastPlan: null, reuseConfirmKey: null });
      return;
    }
    if (action === "back-browse") {
      this._backToBrowse();
    }
  }

  _onInput(event) {
    const target = event.target;
    if (target?.dataset?.action === "set-name") {
      this._setNameDraft = target.value;
      this._setState({ draftName: target.value, setError: "" });
      return;
    }
    if (target?.dataset?.action !== "guide-search") return;
    this._guideQueryDraft = target.value;
    if (this._guideSearchTimer) clearTimeout(this._guideSearchTimer);
    this._guideSearchTimer = setTimeout(() => {
      this._guideSearchTimer = null;
      const next = this._guideQueryDraft ?? "";
      if (next === this._state.guideQuery) return;
      this._setState({ guideQuery: next });
    }, GUIDE_SEARCH_DELAY_MS);
  }

  _browseScreenForContent() {
    if (this._state.entryPath === "tv") return "browse-tvs";
    return this._state.contentMode === "guide" ? "browse-guide" : "browse-sport";
  }

  _seedDestinationTvs(routeId) {
    const assignment = getAssignmentForProgram(this._assignments, routeId);
    return [...(assignment?.tvs ?? [])].sort((a, b) => a - b);
  }

  _seedDestinationMode(routeId) {
    const assignment = getAssignmentForProgram(this._assignments, routeId);
    if (!assignment?.tvs?.length) return "presets";
    return assignment.presetId ? "presets" : "tvs";
  }

  _seedDestinationPresetId(routeId) {
    return getAssignmentForProgram(this._assignments, routeId)?.presetId ?? null;
  }

  _setDestMode(value) {
    const destMode = value === "presets" ? "presets" : "tvs";
    if (destMode === "tvs") {
      this._setState({
        destMode,
        selectedPresetId: null,
        groupMode: "adhoc",
      });
      return;
    }
    const preset = PRESETS.find((item) => item.id === this._state.selectedPresetId);
    this._setState({
      destMode,
      groupMode: preset?.mode ?? null,
    });
  }

  _deriveGroupMode(destMode, selectedPresetId) {
    if (destMode === "tvs") return "adhoc";
    return PRESETS.find((item) => item.id === selectedPresetId)?.mode ?? null;
  }

  _shouldSendViaPlan() {
    const mode = this._state.destMode === "tvs" ? "adhoc" : this._state.groupMode;
    return mode === "adhoc" || PRESETS.some((preset) => preset.mode === mode);
  }

  _selectGame(gameId) {
    const game = this._sports().flatMap((item) => item.games.map((sportGame) => ({ sport: item, game: sportGame }))).find(
      (item) => item.game.id === gameId
    );
    if (!game) return;
    const selectedContent = { ...game.game, kind: "game", sportId: game.sport.id };
    if (this._state.entryPath === "tv") {
      this._setState({
        screen: "content-picker",
        selectedContent,
        sportId: game.sport.id,
        contentMode: "sports",
      });
      return;
    }
    this._setState({
      screen: "browse-sport",
      selectedContent,
      sportId: game.sport.id,
      contentMode: "sports",
      entryPath: "content",
      selectedPrograms: this._isMultiPreset() ? this._state.selectedPrograms : [],
    });
  }

  _selectChannel(channelId) {
    const channel = this._lineup().find((item) => item.id === channelId);
    if (!channel) return;
    const selectedContent = { ...channel, kind: "channel" };
    if (this._state.entryPath === "tv") {
      this._setState({
        screen: "content-picker",
        selectedContent,
        contentMode: "guide",
      });
      return;
    }
    this._setState({
      screen: "browse-guide",
      selectedContent,
      contentMode: "guide",
      entryPath: "content",
      selectedPrograms: this._isMultiPreset() ? this._state.selectedPrograms : [],
    });
  }

  _activePreset() {
    return PRESETS.find((item) => item.id === this._state.selectedPresetId) ?? null;
  }

  _programsForMultiPreset() {
    if (this._state.selectedPrograms.length) return this._state.selectedPrograms;
    const content = this._state.selectedContent;
    if (!content) return [];
    const onGuide = this._state.screen === "browse-guide";
    const matches = onGuide ? content.kind === "channel" : content.kind === "game";
    return matches ? [this._toProgram(content)] : [];
  }

  _programCapacity() {
    const preset = this._activePreset();
    if (preset) return preset.programCapacity;
    return PRESETS.find((item) => item.mode === this._state.groupMode)?.programCapacity ?? 1;
  }

  _toProgram(content) {
    if (!content) return null;
    if (content.kind === "channel") {
      return {
        id: content.id,
        kind: "channel",
        label: `${content.number} ${content.name}`,
        channel: content.number,
        channelNumber: String(content.number),
      };
    }
    return {
      id: content.id,
      kind: "game",
      sportId: content.sportId ?? null,
      label: `${content.away} @ ${content.home}`,
      channel: content.channel,
      channelNumber: content.channelNumber ? String(content.channelNumber) : null,
    };
  }

  _findContentById(contentId) {
    for (const sport of this._sports()) {
      const game = sport.games.find((item) => item.id === contentId);
      if (game) return { ...game, kind: "game", sportId: sport.id };
    }
    const channel = this._lineup().find((item) => item.id === contentId);
    if (channel) return { ...channel, kind: "channel" };
    return null;
  }

  _selectGroup(presetId) {
    const preset = PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    if (preset.programCapacity > 1) {
      const selectedPrograms = this._programsForMultiPreset();
      this._setState({
        boardMode: "opening_6",
        groupMode: preset.mode,
        selectedPresetId: presetId,
        selectedTvs: [],
        selectedTvSetId: null,
        selectedPrograms,
        destMode: "presets",
        screen: this._state.screen === "browse-guide" ? "browse-guide" : "browse-sport",
        ...this._clearReplaceChoice(),
      });
      return;
    }
    this._setState({
      boardMode: "box",
      groupMode: preset.mode,
      selectedBoxNumber: 1,
      selectedTvs: [...preset.tvs],
      pendingTvs: [...preset.tvs],
      selectedPresetId: presetId,
      selectedTvSetId: null,
      destMode: "presets",
      ...this._clearReplaceChoice(),
    });
  }

  _selectTvSet(setId) {
    const set =
      this._tvSets.find((item) => item.id === setId);
    if (!set) return;
    const screen = this._state.screen === "browse-guide" ? "browse-guide" : this._state.screen === "edit-sets" ? "browse-sport" : this._state.screen;
    if (this._state.boardMode === "box") {
      const existing = this._existingTvsForSelectedBox();
      let pending = [...(this._state.pendingTvs || [])];
      for (const tv of set.tvs) {
        if (!existing.includes(tv) && !pending.includes(tv)) pending.push(tv);
      }
      pending.sort((a, b) => a - b);
      this._setState({
        selectedTvSetId: set.id,
        pendingTvs: pending,
        selectedTvs: mergePending(existing, pending),
        selectedPresetId: null,
        destMode: "tvs",
        groupMode: "box_edit",
        screen: screen === "now-playing" ? "now-playing" : screen,
        ...this._clearReplaceChoice(),
      });
      return;
    }
    this._setState({
      selectedTvSetId: set.id,
      selectedTvs: [...set.tvs],
      pendingTvs: [...set.tvs],
      selectedPresetId: null,
      selectedPrograms: [],
      destMode: "tvs",
      groupMode: "adhoc",
      boardMode: "add_program",
      screen: screen === "now-playing" ? "now-playing" : screen,
      ...this._clearReplaceChoice(),
    });
  }

  _saveTvSet() {
    const name = String(this._state.draftName || "").trim().slice(0, 24);
    const tvs = [...new Set(this._state.draftTvs.map((tv) => Number(tv)))]
      .filter((tv) => Number.isInteger(tv) && tv >= 1 && tv <= 35)
      .sort((a, b) => a - b);
    if (!name) {
      this._setState({ setError: "Name the set." });
      return;
    }
    if (!tvs.length) {
      this._setState({ setError: "Pick at least one TV." });
      return;
    }
    const duplicate = this._tvSets.some(
      (set) => set.id !== this._state.draftSetId && set.name.toLowerCase() === name.toLowerCase()
    );
    if (duplicate) {
      this._setState({ setError: "That name is already used." });
      return;
    }
    const id = this._state.draftSetId || `set-${Date.now()}`;
    const next = this._tvSets.filter((set) => set.id !== id);
    if (!this._state.draftSetId && next.length >= MAX_TV_SETS) {
      this._setState({ setError: "8 sets is the limit. Delete one first." });
      return;
    }
    next.push({ id, name, tvs });
    next.sort((a, b) => a.name.localeCompare(b.name));
    this._tvSets = next;
    this._persistTvSets();
    this._setState({ draftSetId: id, draftName: name, draftTvs: tvs, setError: "" });
  }

  _deleteTvSet() {
    const id = this._state.draftSetId;
    if (!id) {
      this._setState({ draftName: "", draftTvs: [], setError: "" });
      return;
    }
    this._tvSets = this._tvSets.filter((set) => set.id !== id);
    this._persistTvSets();
    const first = this._tvSets[0];
    this._setState({
      draftSetId: first?.id ?? null,
      draftName: first?.name ?? "",
      draftTvs: first ? [...first.tvs] : [],
      selectedTvSetId: this._state.selectedTvSetId === id ? null : this._state.selectedTvSetId,
      setError: "",
    });
  }

  _toggleProgram(contentId) {
    const content = this._findContentById(contentId);
    if (!content) return;
    const program = this._toProgram(content);
    const existing = this._state.selectedPrograms;
    const index = existing.findIndex((item) => item.id === program.id);
    if (index >= 0) {
      const selectedPrograms = existing.filter((item) => item.id !== program.id);
      const last = selectedPrograms[selectedPrograms.length - 1];
      this._setState({
        selectedPrograms,
        selectedContent: last ? this._findContentById(last.id) : null,
      });
      return;
    }
    const capacity = this._programCapacity();
    if (existing.length >= capacity) return;
    const selectedPrograms = [...existing, program];
    const last = selectedPrograms[selectedPrograms.length - 1];
    this._setState({
      selectedPrograms,
      selectedContent: this._findContentById(last.id),
      contentMode: content.kind === "channel" ? "guide" : "sports",
      sportId: content.sportId ?? this._state.sportId,
    });
  }

  _toggleTv(tv) {
    if (!Number.isInteger(tv)) return;
    if (this._state.screen === "edit-sets") {
      const selected = new Set(this._state.draftTvs);
      if (selected.has(tv)) selected.delete(tv);
      else selected.add(tv);
      this._setState({
        draftTvs: Array.from(selected).sort((a, b) => a - b),
        setError: "",
      });
      return;
    }
    if (this._state.boardMode === "box") {
      const existing = this._existingTvsForSelectedBox();
      const pendingTvs = togglePendingTv(this._state.pendingTvs, tv, existing);
      this._setState({
        pendingTvs,
        selectedTvs: mergePending(existing, pendingTvs),
        selectedPresetId: null,
        selectedTvSetId: null,
        destMode: "tvs",
        groupMode: "box_edit",
        ...this._clearReplaceChoice(),
      });
      return;
    }
    const selected = new Set(this._state.selectedTvs);
    if (selected.has(tv)) selected.delete(tv);
    else selected.add(tv);
    this._setState({
      selectedTvs: Array.from(selected).sort((a, b) => a - b),
      pendingTvs: Array.from(selected).sort((a, b) => a - b),
      selectedPresetId: null,
      selectedTvSetId: null,
      destMode: "tvs",
      groupMode: this._state.boardMode === "opening_6" ? "preset_6" : "adhoc",
      ...this._clearReplaceChoice(),
    });
  }

  _backToBrowse() {
    this._setState({ screen: this._browseScreenForContent() });
  }

  async _sendPlan() {
    if (this._sending) return;
    this._syncLiveCommitFromHass();
    const boardMode = this._state.boardMode || "box";
    let groupMode =
      boardMode === "opening_6"
        ? "preset_6"
        : boardMode === "add_program"
          ? "adhoc"
          : boardMode === "box"
            ? this._state.selectedPresetId === "1_all"
              ? "preset_1"
              : "box_edit"
            : boardMode === "legacy_preset"
              ? this._state.groupMode
              : this._state.destMode === "tvs"
                ? "adhoc"
                : this._state.groupMode;
    if (this._state.selectedPresetId === "1_all") groupMode = "preset_1";
    if (!groupMode) return;
    let programs = this._state.selectedPrograms;
    if ((!programs || programs.length === 0) && this._state.selectedContent) {
      programs = [this._toProgram(this._state.selectedContent)];
    }
    const liveRequested = this._state.liveCommit;
    const liveReady = this._inventoryLiveReady;
    const commit = liveRequested && liveReady ? "live" : "dry_run";
    const takeBlock = takeBlockReason({
      programs,
      liveCommit: liveRequested,
      usingSportsFallback: this._usingSportsFallback(),
    });
    if (takeBlock) {
      this._setState({
        lastPlan: { mode: groupMode, commit, slots: [], warnings: [], error: takeBlock },
        groupMode,
      });
      return;
    }
    const existingTvs = this._existingTvsForSelectedBox();
    const routed = routingAssignments(this._assignments, this._roomSnapshot);
    const plan = buildRoutePlan({
      mode: groupMode,
      programs,
      selectedTvs: this._state.selectedTvs,
      busyEncoderIds: listBusyEncoderIds(routed),
      busyBoxNumbers: busyBoxesFromState(this._assignments, this._boxMap, this._roomSnapshot),
      assignments: routed,
      replaceEncoderId: groupMode === "adhoc" ? this._state.replaceEncoderId : null,
      replaceBoxNumber: groupMode === "adhoc" ? this._state.replaceBoxNumber : null,
      boxNumber: groupMode === "box_edit" ? this._state.selectedBoxNumber : null,
      boxMap: this._boxMap,
      existingTvs: groupMode === "box_edit" ? existingTvs : null,
      pendingTvs: groupMode === "box_edit" ? this._state.pendingTvs : null,
      commit,
    });
    if (plan.error) {
      const noFree = plan.error === "No free encoders";
      this._setState({
        lastPlan: noFree ? this._state.lastPlan : plan,
        groupMode,
        replaceDismissed: noFree ? false : this._state.replaceDismissed,
        ...(noFree ? { replaceEncoderId: null, replaceBoxNumber: null, reuseConfirmKey: null } : {}),
      });
      return;
    }

    // Add-program replace only: leftover TVs keep the retuned program. Confirm first.
    // Numbered-box edits never prompt.
    if (groupMode !== "box_edit" && this._gateReuseConfirm(plan)) return;

    const occupancyKey = this._assignmentsKey;
    this._sending = true;
    this._sendLock.tryBegin();
    this.render();
    try {
      const warnings = [...(plan.warnings ?? [])];
      if (liveRequested && !liveReady) {
        warnings.push(LIVE_BLOCKED_WARNING);
      }
      const warnedPlan = { ...plan, warnings };

      let lastPlan;
      const startAssignments = this._assignments;
      let nextAssignments = startAssignments;
      if (liveRequested && liveReady) {
        const result = await runLiveSendSafe({
          plan: warnedPlan,
          assignments: startAssignments,
          callService: this.hass?.callService?.bind(this.hass),
        });
        lastPlan = result.lastPlan;
        nextAssignments = result.assignments;
      } else {
        const result = runDryRunSend({
          plan: warnedPlan,
          assignments: startAssignments,
        });
        lastPlan = result.lastPlan;
        nextAssignments = result.assignments;
      }

      this._sending = false;
      this._sendLock.end();
      if (nextAssignments !== startAssignments) {
        this._saveAssignments(nextAssignments, occupancyKey);
      }

      this._setState({
        lastPlan,
        selectedPrograms: boardMode === "opening_6" ? [] : this._state.selectedPrograms,
        pendingTvs: [],
        selectedTvSetId: null,
        selectedTvs: groupMode === "box_edit" ? existingTvs : [],
        replaceEncoderId: null,
        replaceBoxNumber: null,
        replaceDismissed: false,
        reuseConfirmKey: null,
        screen: this._browseScreenForContent(),
      });
      if (liveRequested && liveReady) {
        await this._refreshRoomSnapshot({ quiet: true });
      }
    } finally {
      if (this._sending) {
        this._sending = false;
        this._sendLock.end();
        if (this.isConnected) this.render();
      }
    }
  }

  _sendDestination() {
    if (this._sending) return;
    const content = this._state.selectedContent;
    if (!content) return;

    // Planner modes (including leftover preset_2/3) never fall through to applyAssignment.
    if (this._shouldSendViaPlan()) {
      const groupMode = this._state.destMode === "tvs" ? "adhoc" : this._state.groupMode;
      const multi = PRESETS.some((preset) => preset.mode === groupMode && preset.programCapacity > 1);
      if (multi && this._state.selectedPrograms.length === 0) return;
      const programs = multi ? this._state.selectedPrograms : [this._toProgram(content)];
      this._state = {
        ...this._state,
        groupMode,
        selectedPrograms: programs,
      };
      this._sendPlan();
      return;
    }

    const selectedTvs = [...this._state.selectedTvs].sort((a, b) => a - b);
    const assignments = applyAssignment(this._assignments, {
      routeId: content.id,
      kind: content.kind,
      sportId: content.sportId,
      label: this._selectedContentLabel(),
      channel: content.channel ?? content.number,
      presetId: resolveSendPresetId({
        destMode: this._state.destMode,
        selectedPresetId: this._state.selectedPresetId,
        selectedTvs,
        presets: PRESETS,
      }),
      tvs: selectedTvs,
    });
    this._saveAssignments(assignments);
    this._setState({
      groupMode: null,
      selectedPrograms: [],
      screen: this._browseScreenForContent(),
    });
  }

  _sendTvFirst() {
    if (this._sending) return;
    if (!this._state.selectedContent || this._state.selectedTvs.length === 0) return;
    if (this._shouldSendViaPlan()) {
      this._state = {
        ...this._state,
        groupMode: this._state.destMode === "tvs" ? "adhoc" : this._state.groupMode,
        selectedPrograms: [this._toProgram(this._state.selectedContent)],
      };
      this._sendPlan();
      return;
    }
    this._sendDestination();
  }

  _renderDryRunSummary() {
    const plan = this._state.lastPlan;
    if (!plan) return "";
    const summaryLabel = plan.commit === "live" ? "Live summary" : "PRACTICE summary";
    const error = plan.error
      ? `<p class="plan-error">${escapeHtml(plan.error)}</p>`
      : "";
    const warnings = (plan.warnings ?? [])
      .map((warning) => `<p class="plan-warning">${escapeHtml(warning)}</p>`)
      .join("");
    const slots = (plan.slots ?? [])
      .map((slot) => {
        const status =
          slot.status && slot.status !== "planned"
            ? ` · ${escapeHtml(slot.status)}${
                slot.status === "error" && (slot.error || slot.message)
                  ? `: ${escapeHtml(slot.error || slot.message)}`
                  : ""
              }`
            : "";
        const tuneNumber = slot.tune && slot.tune.channelNumber;
        const tune = tuneNumber ? ` · Tune ${escapeHtml(String(tuneNumber))}` : "";
        return `
          <li>
            <b>${escapeHtml(slot.encoderId)}</b>
            · ${escapeHtml(slot.program?.label ?? "Program")}
            · ${escapeHtml(this._formatTvList(slot.tvs))}${tune}
            ${status}
          </li>
        `;
      })
      .join("");
    const leftoverCount = plan.replaced?.offTvs?.length ?? 0;
    const replaced = leftoverCount
      ? `<li><b>${escapeHtml(plan.replaced.label)}</b> still on retuned box · ${escapeHtml(this._formatTvList(plan.replaced.offTvs))}</li>`
      : "";
    const leftoverWarning = leftoverCount
      ? `<p class="plan-warning">${escapeHtml(leftoverTvsKeepShowingCopy(plan.replaced))}${
          this._state.reuseConfirmKey === reuseConfirmKey(plan) ? ". Tap Confirm to continue." : ""
        }</p>`
      : "";
    return `
      <aside class="dry-run-summary" aria-live="polite" data-scroll-key="summary">
        <div class="dry-run-heading">
          <p class="eyebrow">${summaryLabel}</p>
          <button type="button" class="link-button" data-action="dismiss-plan">Dismiss</button>
        </div>
        ${error}
        ${warnings}
        ${leftoverWarning}
        ${slots || replaced ? `<ul class="plan-slots">${slots}${replaced}</ul>` : ""}
        ${!plan.error && !slots ? "<p>No slots planned.</p>" : ""}
      </aside>
    `;
  }

  _renderTvGrid() {
    const existing = this._existingTvsForSelectedBox();
    const pending = this._state.pendingTvs || [];
    const boxMode = this._state.boardMode === "box";
    return `
      <div class="tv-toolbar">
        <span>${boxMode ? `${existing.length} on box · ${pending.length} pending` : `${this._state.selectedTvs.length} picked`}</span>
        ${boxMode ? `<button type="button" data-action="cancel-pending">Cancel</button>` : `<button type="button" data-action="clear-tvs">Clear TVs</button>`}
      </div>
      <div class="tv-grid" aria-label="TV picker">
        ${range(1, 35)
          .map((tv) => {
            const tile = tvTileModel(tv, {
              selectedBox: this._state.selectedBoxNumber,
              existingTvs: existing,
              pendingTvs: pending,
              assignments: this._assignments,
              boxMap: this._boxMap,
            });
            const classes = [
              "tv",
              tile.onSelected ? "is-on-box" : "",
              tile.pending ? "is-pending" : "",
              !boxMode && this._state.selectedTvs.includes(tv) ? "is-selected" : "",
            ]
              .filter(Boolean)
              .join(" ");
            const mark = tile.onSelected ? "✓" : tile.pending ? "+" : "";
            return `
              <button
                type="button"
                class="${classes}"
                data-action="toggle-tv"
                data-value="${tv}"
                title="${escapeAttr(`TV ${tv}: ${tile.label}`)}"
              >
                <span class="tv-number">${tv}${mark ? ` ${mark}` : ""}</span>
                <span class="tv-occupancy">${escapeHtml(tile.label)}</span>
              </button>
            `;
          })
          .join("")}
      </div>
    `;
  }

  _isMultiPreset() {
    if (this._state.boardMode === "opening_6") return true;
    const preset = this._activePreset();
    return Boolean(preset && preset.programCapacity > 1 && this._state.destMode === "presets");
  }

  _sourceIsOn(id) {
    if (this._isMultiPreset() || this._state.selectedPrograms.length > 1) {
      return (
        this._state.selectedPrograms.some((item) => item.id === id) ||
        this._state.selectedContent?.id === id
      );
    }
    return this._state.selectedContent?.id === id;
  }

  _hasSource() {
    if (this._isMultiPreset()) return this._state.selectedPrograms.length > 0;
    return Boolean(this._state.selectedContent);
  }

  _hasDisplay() {
    if (this._state.boardMode === "opening_6") {
      return openingProgress(this._state.selectedPrograms).ready;
    }
    if (this._state.boardMode === "box") {
      const existing = this._existingTvsForSelectedBox();
      const pending = this._state.pendingTvs || [];
      return existing.length + pending.length > 0 && (pending.length > 0 || this._channelChangedForSelectedBox() || this._hasSource());
    }
    if (this._state.destMode === "tvs") return this._state.selectedTvs.length > 0;
    const preset = this._activePreset();
    if (!preset) return false;
    if (preset.programCapacity > 1) return true;
    return this._state.selectedTvs.length > 0;
  }

  _formatTvList(tvs) {
    const nums = [...(tvs || [])].map((value) => Number(value)).filter((value) => Number.isInteger(value));
    if (!nums.length) return "no TVs";
    const sorted = [...nums].sort((a, b) => a - b);
    const contiguous = sorted.every((value, index) => index === 0 || value === sorted[index - 1] + 1);
    if (sorted.length > 4 && contiguous) return `TVs ${sorted[0]}–${sorted[sorted.length - 1]}`;
    if (sorted.length > 6) return `${sorted.length} TVs`;
    return `TVs ${sorted.join(", ")}`;
  }

  _tvOccupancy(assignment) {
    if (!assignment) return "";
    const channel = String(assignment.channel || "").trim();
    if (!channel) return "On";
    return channel.length > 8 ? channel.slice(0, 8) : channel;
  }

  _adhocPreview() {
    if (this._state.boardMode === "box") return null;
    if (this._state.destMode !== "tvs" || !this._hasSource() || this._state.selectedTvs.length === 0) {
      return null;
    }
    const content = this._state.selectedContent;
    return buildRoutePlan({
      mode: "adhoc",
      programs: content ? [this._toProgram(content)] : [],
      selectedTvs: this._state.selectedTvs,
      busyEncoderIds: listBusyEncoderIds(routingAssignments(this._assignments, this._roomSnapshot)),
      busyBoxNumbers: busyBoxesFromState(this._assignments, this._boxMap, this._roomSnapshot),
      assignments: routingAssignments(this._assignments, this._roomSnapshot),
      replaceEncoderId: this._state.replaceEncoderId,
      replaceBoxNumber: this._state.replaceBoxNumber,
      boxMap: this._boxMap,
      commit: "dry_run",
    });
  }

  _needsReplace() {
    // Numbered-box edits never prompt for replacement.
    if (this._state.boardMode === "box" || this._state.boardMode === "opening_6") return false;
    if (this._state.screen === "edit-sets" || this._state.replaceEncoderId || this._state.replaceBoxNumber) {
      return false;
    }
    if (this._state.destMode !== "tvs" || !this._hasSource() || this._state.selectedTvs.length === 0) return false;
    const plan = buildRoutePlan({
      mode: "adhoc",
      programs: [this._toProgram(this._state.selectedContent)],
      selectedTvs: this._state.selectedTvs,
      busyEncoderIds: listBusyEncoderIds(routingAssignments(this._assignments, this._roomSnapshot)),
      busyBoxNumbers: busyBoxesFromState(this._assignments, this._boxMap, this._roomSnapshot),
      assignments: routingAssignments(this._assignments, this._roomSnapshot),
      boxMap: this._boxMap,
      commit: "dry_run",
    });
    return plan.error === "No free encoders";
  }

  _takeError() {
    if (this._hasSource()) {
      const block = takeBlockReason({
        programs: this._selectedProgramsForTake(),
        liveCommit: this._state.liveCommit,
        usingSportsFallback: this._usingSportsFallback(),
      });
      if (block) return block;
    }
    const preset = this._activePreset();
    if (
      preset &&
      preset.programCapacity === 1 &&
      this._state.destMode === "presets" &&
      this._state.selectedPrograms.length > 1
    ) {
      const name = preset.id === "1_all" ? "All 35 TVs" : preset.shortLabel;
      return `${name} takes one program. Tap the one to keep.`;
    }
    const plan = this._adhocPreview();
    if (!plan?.error || plan.error === "No free encoders" || plan.error === "No changes to apply") return "";
    return plan.error;
  }

  _routeStatusLabel() {
    if (this._state.screen === "edit-sets") return "Editing TV sets";
    if (this._needsReplace()) return "All DirecTV boxes are in use";
    const error = this._takeError();
    if (error) return error;
    const pending = this._pendingRouteLabel();
    if (pending) return `Ready · ${pending}`;
    const routes = Object.values(this._assignments || {}).filter((route) => route?.tvs?.length);
    if (!routes.length) return "No route";
    routes.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    const route = routes[0];
    return `${route.label} · ${this._formatTvList(route.tvs)}`;
  }

  _destinationName() {
    if (this._state.selectedTvSetId) {
      const set =
        this._tvSets.find((item) => item.id === this._state.selectedTvSetId);
      if (set) return set.name;
    }
    if (this._state.destMode === "tvs") return this._formatTvList(this._state.selectedTvs);
    const preset = this._activePreset();
    return preset?.id === "1_all" ? "All 35 TVs" : preset?.shortLabel ?? "";
  }

  _takeImpact() {
    if (this._state.boardMode === "opening_6") {
      return impactForBoxEdit({ opening: true });
    }
    if (this._state.boardMode === "box") {
      return impactForBoxEdit({
        existingTvs: this._existingTvsForSelectedBox(),
        pendingTvs: this._state.pendingTvs,
        channelChanged: this._channelChangedForSelectedBox(),
      });
    }
    const preview = this._adhocPreview();
    if (preview?.impact) return preview.impact;
    const n = this._state.selectedTvs.length;
    if (!n) return takeImpactSummary({});
    return takeImpactSummary({
      existingTvs: [],
      pendingTvs: this._state.selectedTvs,
      channelChanged: true,
    });
  }

  _pendingRouteLabel() {
    if (this._state.screen === "edit-sets") return "";
    if (this._state.boardMode === "opening_6") {
      const progress = openingProgress(this._state.selectedPrograms);
      if (!progress.ready) return `Pick ${progress.total - progress.picked} more program${progress.total - progress.picked === 1 ? "" : "s"}`;
      return this._takeImpact().label;
    }
    if (this._needsReplace()) return "All DirecTV boxes are in use. Choose one to replace.";
    if (!this._hasSource()) return "";
    const impact = this._takeImpact();
    if (impact.kind === "noop" || impact.kind === "none") {
      if (this._state.boardMode === "box") return "Keep channel or add TVs, then Take";
      return "";
    }
    const preview = this._adhocPreview();
    if (
      this._state.boardMode === "add_program" &&
      planNeedsReuseConfirm(preview) &&
      this._state.reuseConfirmKey === reuseConfirmKey(preview)
    ) {
      return leftoverTvsKeepShowingCopy(preview.replaced);
    }
    if (this._state.replaceEncoderId || this._state.replaceBoxNumber) {
      const choices = listReplaceChoices(routingAssignments(this._assignments, this._roomSnapshot), {
        boxMap: this._boxMap,
      });
      const choice = choices.find(
        (item) =>
          item.encoderId === this._state.replaceEncoderId ||
          item.boxNumber === this._state.replaceBoxNumber
      );
      const source = this._selectedContentLabel();
      const oldLabel = choice?.label || "that box";
      return `Replace ${oldLabel} with ${source}`;
    }
    const tvs = impact.affectedTvs || [];
    const tvNote = tvs.length ? ` · ${this._formatTvList(tvs)}` : "";
    return `${impact.label}${tvNote}`;
  }

  _renderGameKey(game) {
    const on = this._sourceIsOn(game.id) ? " on" : "";
    const action = this._isMultiPreset() ? "toggle-program" : "select-game";
    const logos = game.home
      ? `${this._teamLogoHtml(game.awayLogo, game.away, 28)}
          ${this._teamLogoHtml(game.homeLogo, game.home, 28)}`
      : "";
    const league = game.leagueTitle ? `${game.leagueTitle} · ` : "";
    return `
      <button type="button" class="key${on}" data-action="${action}" data-value="${escapeAttr(game.id)}">
        <span class="mark">
          ${logos}
        </span>
        <span class="key-copy">
          <b>${escapeHtml(this._gameLabel(game))}</b>
          <small>${escapeHtml(league)}${escapeHtml(game.channel)} · ${escapeHtml(game.tipoff)}</small>
        </span>
        ${this._routeBadgeHtml(game.id)}
      </button>
    `;
  }

  _renderChannelKey(channel) {
    const on = this._sourceIsOn(channel.id) ? " on" : "";
    const action = this._isMultiPreset() ? "toggle-program" : "select-channel";
    const detail = channel.nowTitle ? `Now: ${channel.nowTitle}` : channel.category || "";
    return `
      <button type="button" class="key${on}" data-action="${action}" data-value="${escapeAttr(channel.id)}">
        <span class="mark">${escapeHtml(channel.number)}</span>
        <span class="key-copy">
          <b>${escapeHtml(channel.name)}</b>
          <small>${escapeHtml(detail)}</small>
        </span>
        ${this._routeBadgeHtml(channel.id)}
      </button>
    `;
  }

  _renderNowPlaying() {
    const rows = range(1, 35).map((tv) => {
      const assignment = getAssignmentForTv(this._assignments, tv);
      const program = assignment?.label ? String(assignment.label) : "Unassigned";
      const channel = assignment ? String(assignment.channel || "").trim() : "";
      const detail = channel && channel !== program
        ? channel
        : assignment
          ? "On this iPad's plan"
          : "Still showing last box until reassigned";
      return `
        <div class="key now-row${assignment ? "" : " off"}">
          <span class="mark">${tv}</span>
          <span class="key-copy">
            <b>${escapeHtml(program)}</b>
            <small>${escapeHtml(detail)}</small>
          </span>
        </div>
      `;
    });
    const onCount = range(1, 35).filter((tv) => getAssignmentForTv(this._assignments, tv)).length;
    return `
      <h2>Now playing</h2>
      <p class="now-count">${onCount} of 35 TVs assigned on this iPad</p>
      <div class="keys" aria-label="Now playing">
        ${rows.join("")}
      </div>
    `;
  }

  _renderRail() {
    const onGuide = this._state.screen === "browse-guide";
    const onNow = this._state.screen === "now-playing";
    const onSets = this._state.screen === "edit-sets";
    return `
      <nav class="rail" aria-label="Source types">
        <div class="rail-pinned">
          <button type="button" class="${onGuide ? "on" : ""}" data-action="open-guide">Guide</button>
          <button type="button" class="${onNow ? "on" : ""}" data-action="open-now">Now</button>
          <button type="button" class="${onSets ? "on" : ""}" data-action="open-sets">Sets</button>
        </div>
        <div class="rail-sports" data-scroll-key="rail-sports">
          ${this._sports().map(
            (item) => `
              <button
                type="button"
                class="${!onGuide && !onNow && !onSets && item.id === this._state.sportId ? "on" : ""}"
                data-action="select-sport"
                data-value="${escapeAttr(item.id)}"
              >${escapeHtml(item.chipTitle ?? item.title)}</button>
            `
          ).join("")}
        </div>
      </nav>
    `;
  }

  _renderReplaceChoices() {
    const choices = listReplaceChoices(routingAssignments(this._assignments, this._roomSnapshot), {
      selectedTvs: this._state.selectedTvs,
      boxMap: this._boxMap,
    });
    const rows = choices
      .map((choice) => {
        const value = choice.boxNumber != null ? String(choice.boxNumber) : choice.encoderId;
        const on =
          choice.encoderId === this._state.replaceEncoderId ||
          choice.boxNumber === this._state.replaceBoxNumber
            ? " on"
            : "";
        const channel = choice.channel ? `${choice.channel} · ` : "";
        const title = choice.boxNumber != null ? `Box ${choice.boxNumber}` : choice.label;
        return `
          <button type="button" class="key${on}" data-action="choose-replace" data-value="${escapeAttr(value)}">
            <span class="key-copy"><b>${escapeHtml(title)}</b><small>${escapeHtml(channel)}${escapeHtml(this._formatTvList(choice.tvs))}</small></span>
          </button>
        `;
      })
      .join("");
    return `
      <h2>Choose a box to replace</h2>
      <p class="now-count">The box you tap changes to this program, including the other TVs still on that box. Only when all 10 boxes are busy.</p>
      <div class="keys">${rows}</div>
    `;
  }

  // A different list (sport, league, search, screen) gets a new key so it opens at the top.
  _sourcesScrollKey() {
    const { screen, sportId, leagueId, guideQuery } = this._state;
    if (screen === "edit-sets" || screen === "now-playing") return `sources:${screen}`;
    if (this._showReplaceSheet()) return "sources:replace";
    if (screen === "browse-guide") return `sources:browse-guide:${guideQuery}`;
    return `sources:browse-sport:${this._activeSport()?.id ?? sportId}:${leagueId || "all"}`;
  }

  _renderSources() {
    if (this._state.screen === "edit-sets") return this._renderSetEditor();
    if (this._showReplaceSheet()) return this._renderReplaceChoices();
    if (this._state.screen === "now-playing") return this._renderNowPlaying();
    if (this._state.screen === "browse-guide") {
      const { channels, guideEpgAvailable } = this._guideFeedState();
      return `
        <h2 aria-label="DirecTV · ZIP 27403">DirecTV · ZIP ${escapeHtml(SPECTRUM_ZIP)}</h2>
        ${this._guideUnavailableBannerHtml(guideEpgAvailable)}
        <label class="search">
          <span>Search by channel, name, or title</span>
          <input data-action="guide-search" value="${escapeAttr(this._state.guideQuery)}" placeholder="ESPN, 206, SportsCenter" autocomplete="off" spellcheck="false">
        </label>
        <div class="keys">
          ${this._renderCurrentProgramKey()}
          ${channels.map((channel) => this._renderChannelKey(channel)).join("")}
        </div>
      `;
    }
    const sport = this._activeSport();
    const games = this._gamesFor(sport);
    return `
      <h2>Sources</h2>
      ${this._sportsScheduleBannerHtml()}
      ${this._renderLeagueChips(sport)}
      <div class="keys">
        ${this._renderCurrentProgramKey()}
        ${games.length
          ? games.map((game) => this._renderGameKey(game)).join("")
          : `<p class="eyebrow">No games in this slate</p>`}
      </div>
    `;
  }

  _renderCurrentProgramKey() {
    if (this._state.boardMode !== "box") return "";
    if (this._state.screen === "edit-sets" || this._state.screen === "now-playing") return "";
    const box = this._selectedBoxModel();
    if (!box.programLabel || box.programLabel === "Offline") return "";
    const content = this._state.selectedContent;
    const onSports = this._state.screen !== "browse-guide";
    const gameVisible =
      onSports &&
      content?.kind === "game" &&
      content.id &&
      !String(content.id).startsWith("box-") &&
      this._gamesFor(this._activeSport()).some((game) => game.id === content.id);
    if (gameVisible) return "";
    const current = this._contentForBoxProgram(box);
    const selectedIsCurrent = !content || Boolean(current && content.id === current.id);
    const detail = [box.station, box.channel ? `Ch ${String(box.channel).split(/[-.]/)[0]}` : ""]
      .filter((part) => part && part.toLowerCase() !== String(box.programLabel).toLowerCase())
      .join(" · ");
    return `
      <button type="button" class="key${selectedIsCurrent ? " on" : ""}" data-action="select-box-program" aria-current="${selectedIsCurrent ? "true" : "false"}">
        <span class="key-copy">
          <b>${escapeHtml(box.programLabel)}</b>
          <small>Now on Box ${box.boxNumber}${detail ? ` · ${escapeHtml(detail)}` : ""}</small>
        </span>
      </button>
    `;
  }

  _renderSetEditor() {
    const rows = this._tvSets
      .map((set) => {
        const on = set.id === this._state.draftSetId ? " on" : "";
        return `
          <button type="button" class="key${on}" data-action="edit-tv-set" data-value="${escapeAttr(set.id)}">
            <span class="key-copy"><b>${escapeHtml(set.name)}</b><small>${escapeHtml(this._formatTvList(set.tvs))}</small></span>
          </button>
        `;
      })
      .join("");
    return `
      <h2>TV sets</h2>
      <p class="now-count">Saved lists of TVs. They show under Displays on Sports and Guide.</p>
      <label class="search">
        <span>Name</span>
        <input data-action="set-name" value="${escapeAttr(this._state.draftName)}" placeholder="Patio" maxlength="24" autocomplete="off">
      </label>
      ${this._state.setError ? `<p class="plan-error">${escapeHtml(this._state.setError)}</p>` : ""}
      <div class="keys">
        ${rows || `<p class="eyebrow">No sets yet</p>`}
      </div>
      <div class="tv-toolbar">
        <button type="button" data-action="new-tv-set">New set</button>
      </div>
    `;
  }

  _renderDraftTvGrid() {
    return `
      <div class="tv-toolbar">
        <span>${this._state.draftTvs.length} picked</span>
        <button type="button" data-action="clear-tvs">Clear TVs</button>
        <button type="button" data-action="save-tv-set">Save</button>
        <button type="button" data-action="delete-tv-set">Delete</button>
      </div>
      <div class="tv-grid" aria-label="TVs in this set">
        ${range(1, 35)
          .map((tv) => {
            const selected = this._state.draftTvs.includes(tv) ? "is-selected" : "";
            return `
              <button type="button" class="tv ${selected}" data-action="toggle-tv" data-value="${tv}">
                <span class="tv-number">${tv}</span>
              </button>
            `;
          })
          .join("")}
      </div>
    `;
  }

  _renderDisplays() {
    if (this._state.screen === "edit-sets") {
      return `
        <h2>TVs in this set</h2>
        ${this._renderDraftTvGrid()}
      `;
    }
    const box = this._selectedBoxModel();
    const title =
      this._state.boardMode === "opening_6"
        ? "Opening setup — 6 Programs"
        : this._state.boardMode === "add_program"
          ? "Add program — pick TVs"
          : boxDetailHeading(box);
    const programMeta =
      this._state.boardMode === "box" && box.programLabel && box.programLabel !== "Offline"
        ? [box.station, box.channel ? `Ch ${String(box.channel).split(/[-.]/)[0]}` : ""]
            .filter((part) => part && part.toLowerCase() !== String(box.programLabel).toLowerCase())
            .join(" · ")
        : "";
    const opening = openingProgress(this._state.selectedPrograms);
    const openingNote =
      this._state.boardMode === "opening_6"
        ? `<p class="now-count">${opening.picked} of ${opening.total} picks · Boxes 1–6 · stripe 6/6/6/6/6/5</p>`
        : "";
    const allOn = this._state.selectedPresetId === "1_all" ? " on" : "";
    const setKeys = [...this._tvSets]
      .map((set) => {
        const on = this._state.selectedTvSetId === set.id ? " on" : "";
        return `
          <button type="button" class="key${on}" data-action="select-tv-set" data-value="${escapeAttr(set.id)}">
            <span class="key-copy"><b>${escapeHtml(set.name)}</b><small>${escapeHtml(this._formatTvList(set.tvs))}</small></span>
          </button>
        `;
      })
      .join("");
    const showGrid = this._state.boardMode !== "opening_6";
    return `
      <h2>${escapeHtml(title)}</h2>
      ${programMeta ? `<p class="now-count">${escapeHtml(programMeta)}</p>` : ""}
      ${openingNote}
      <div class="preset-keys" aria-label="Sets and ALL">
        <button type="button" class="key${allOn}" data-action="select-group" data-value="1_all">
          <span class="key-copy"><b>ALL</b><small>All 35 TVs on Box 1</small></span>
        </button>
        ${setKeys}
      </div>
      ${showGrid ? this._renderTvGrid() : ""}
    `;
  }

  _renderTake() {
    if (this._state.screen === "edit-sets") {
      return `
        <footer class="take-bar">
          <div class="pending">Save the set. Take is for routing.</div>
          <button type="button" class="take" disabled aria-disabled="true">Take</button>
        </footer>
      `;
    }
    const error = this._takeError() || this._state.snapshotError;
    const needsReplace = this._needsReplace();
    const impact = this._takeImpact();
    const openingOk =
      this._state.boardMode !== "opening_6" || openingProgress(this._state.selectedPrograms).ready;
    const hasChange =
      this._state.boardMode === "opening_6"
        ? openingOk
        : impact.kind !== "none" && impact.kind !== "noop";
    const ready =
      this._hasSource() &&
      this._hasDisplay() &&
      hasChange &&
      openingOk &&
      !error &&
      !needsReplace;
    const sending = Boolean(this._sending);
    const armed = isTakeArmed({ ready, sending });
    const preview = this._adhocPreview();
    const confirming =
      this._state.boardMode === "add_program" &&
      planNeedsReuseConfirm(preview) &&
      this._state.reuseConfirmKey === reuseConfirmKey(preview);
    const label = sending
      ? "Sending…"
      : confirming
        ? "Confirm"
        : this._state.replaceEncoderId || this._state.replaceBoxNumber
          ? "Replace"
          : impact.label || "Take";
    const reopen =
      needsReplace && this._state.replaceDismissed
        ? `<button type="button" class="link-button reopen-replace" data-action="reopen-replace">Choose a box to replace</button>`
        : "";
    return `
      <footer class="take-bar">
        ${error ? `<div class="plan-error-banner">${escapeHtml(error)}</div>` : ""}
        <div class="pending">${escapeHtml(this._pendingRouteLabel())}</div>
        ${reopen}
        <button
          type="button"
          class="take${armed ? " ready" : ""}"
          data-action="send-destination"
          ${armed ? "" : "disabled aria-disabled=\"true\""}
          aria-busy="${sending ? "true" : "false"}"
        >${escapeHtml(label)}</button>
      </footer>
    `;
  }

  _showReplaceSheet() {
    if (this._state.screen === "edit-sets") return false;
    if (this._state.replaceEncoderId) return true;
    if (this._state.replaceDismissed) return false;
    return this._needsReplace();
  }

  _renderReplaceSheet() {
    if (!this._showReplaceSheet()) return "";
    const program = this._toProgram(this._state.selectedContent);
    const tune = program?.channelNumber ? ` · Tune ${program.channelNumber}` : "";
    const dest = this._destinationName();
    return `
      <aside class="dry-run-summary replace-sheet" aria-live="polite">
        <div class="dry-run-heading">
          <p class="eyebrow">Replace a program</p>
          <button type="button" class="link-button" data-action="dismiss-replace">Dismiss</button>
        </div>
        <p>${escapeHtml(dest)}${program ? ` · ${escapeHtml(program.label)}` : ""}${escapeHtml(tune)}</p>
      </aside>
    `;
  }

  _renderRoutingBoard() {
    return `
      ${this._renderBoxTabs()}
      <div class="board">
        ${this._renderRail()}
        <section class="bank" data-scroll-key="${escapeAttr(this._sourcesScrollKey())}">${this._renderSources()}</section>
        <section class="bank displays" data-scroll-key="displays:${this._state.screen === "edit-sets" ? "sets" : "routing"}">
          ${this._renderDisplays()}
        </section>
      </div>
      ${this._renderTake()}
    `;
  }

  render() {
    if (!this.isConnected) return;
    this._syncLiveCommitFromHass();

    const banner = commitModeBanner({
      liveCommit: this._state.liveCommit,
      inventoryLiveReady: this._inventoryLiveReady,
    });

    const html = `
      <style>
        /* Rendered into light DOM (no shadow root), so tokens live on the element itself. */
        panel-health {
          --canvas: ${TOKENS.canvas};
          --graphite: ${TOKENS.stage};
          --surface: ${TOKENS.surfaceBrowse};
          --stage-surface: ${TOKENS.surfaceStage};
          --cyan: ${TOKENS.accent}; /* #0e7490 */
          --cyan-soft: ${TOKENS.accentMutedBrowse};
          --cyan-stage: ${TOKENS.accentMutedStage};
          --text: ${TOKENS.textPrimaryBrowse};
          --text-stage: ${TOKENS.textPrimaryStage};
          --muted: ${TOKENS.textMutedBrowse};
          --muted-stage: ${TOKENS.textMutedStage};
          --radius-sm: ${TOKENS.radiusSm};
          --radius-md: ${TOKENS.radiusMd};
          --live: #b91c1c;
          display: block;
          min-height: 100%;
          color: var(--text);
          background: var(--canvas);
          font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
        }

        .shell {
          display: flex;
          flex-direction: column;
          min-height: 100vh;
          min-height: 100dvh;
          padding: 0;
          box-sizing: border-box;
          background: var(--graphite);
        }

        .stage {
          display: flex;
          flex: 1;
          flex-direction: column;
          background: var(--graphite);
          color: var(--text-stage);
          padding: 18px;
        }

        .topbar {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 16px;
          margin-bottom: 16px;
        }

        .brand span,
        .eyebrow {
          color: var(--cyan-stage);
          font-size: 0.75rem;
          font-weight: 800;
          letter-spacing: 0.14em;
          margin: 0 0 6px;
          text-transform: uppercase;
        }

        .brand h1,
        .screen-heading h2 {
          margin: 0;
          font-size: clamp(1.45rem, 2.8vw, 2.4rem);
          letter-spacing: -0.04em;
        }

        .state-pill {
          border: 1px solid rgba(165, 243, 252, 0.35);
          border-radius: var(--radius-md);
          color: var(--cyan-stage);
          padding: 8px 12px;
          white-space: nowrap;
        }

        .chips {
          display: flex;
          gap: 8px;
          margin-bottom: 18px;
          overflow-x: auto;
          padding-bottom: 2px;
        }

        .chip,
        .link-button,
        .mode-toggle button,
        .preset-chip,
        .tv-toolbar button,
        .live-commit-toggle,
        .primary-action,
        .stub-card {
          border: 0;
          cursor: pointer;
          font: inherit;
        }

        .chip {
          align-items: center;
          background: rgba(255, 255, 255, 0.09);
          border-radius: var(--radius-md);
          color: var(--text-stage);
          display: inline-flex;
          gap: 8px;
          padding: 10px 14px;
          white-space: nowrap;
        }

        .chip.is-active {
          background: var(--cyan);
          color: white;
        }

        .screen {
          background: var(--surface);
          border-radius: var(--radius-md);
          color: var(--text);
          padding: 18px;
        }

        .screen-heading {
          align-items: center;
          display: flex;
          justify-content: space-between;
          gap: 12px;
          margin-bottom: 16px;
        }

        .screen-heading .eyebrow {
          color: var(--cyan);
        }

        .link-button,
        .tv-toolbar button {
          background: var(--cyan-soft);
          border-radius: var(--radius-md);
          color: var(--cyan);
          font-weight: 800;
          padding: 10px 12px;
        }

        .card-grid,
        .stub-grid {
          display: grid;
          gap: 12px;
          grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
        }

        .content-card,
        .guide-row,
        .stub-card {
          background: #f9fafb;
          border: 1px solid #e5e7eb;
          border-radius: var(--radius-md);
          color: var(--text);
          cursor: pointer;
          padding: 14px;
          text-align: left;
        }

        .content-card.is-selected,
        .guide-row.is-selected {
          border-color: var(--cyan);
          box-shadow: inset 0 0 0 2px var(--cyan);
        }

        .card-kicker {
          color: var(--cyan);
          font-size: 0.78rem;
          font-weight: 900;
          letter-spacing: 0.08em;
          text-transform: uppercase;
        }

        .matchup {
          align-items: center;
          display: flex;
          flex-wrap: wrap;
          gap: 10px;
          margin: 10px 0 8px;
        }

        .team {
          align-items: center;
          display: inline-flex;
          gap: 8px;
          font-size: 1.05rem;
          font-weight: 800;
        }

        .team-logo {
          background: #fff;
          border-radius: var(--radius-sm);
          display: block;
          height: 36px;
          object-fit: contain;
          width: 36px;
        }

        .at {
          color: var(--muted);
          font-weight: 800;
        }

        .card-meta {
          align-items: center;
          color: var(--muted);
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          justify-content: space-between;
        }

        .card-cta {
          background: var(--cyan-soft);
          border-radius: var(--radius-sm);
          color: var(--cyan);
          font-weight: 800;
          padding: 6px 10px;
        }

        .card-cta.has-chevron::after {
          content: " ›";
          font-weight: 900;
        }

        .route-badge {
          background: var(--cyan-soft);
          border-radius: var(--radius-sm);
          color: var(--cyan);
          font-size: 0.72rem;
          font-weight: 800;
          padding: 4px 8px;
          white-space: nowrap;
        }

        .search {
          display: grid;
          gap: 8px;
          margin-bottom: 12px;
        }

        .search span,
        .tv-toolbar span {
          color: var(--muted);
          font-weight: 700;
        }

        .search input {
          border: 1px solid #d1d5db;
          border-radius: var(--radius-md);
          font: inherit;
          padding: 12px;
        }

        .list {
          display: grid;
          gap: 8px;
        }

        .content-stack {
          display: grid;
          gap: 16px;
        }

        .content-section h3 {
          margin: 0 0 8px;
        }

        .guide-epg-banner,
        .sports-schedule-banner {
          color: var(--muted);
          font-weight: 700;
          margin: 0 0 12px;
        }

        .guide-row {
          align-items: center;
          display: grid;
          gap: 10px;
          grid-template-columns: 56px minmax(90px, 1.1fr) minmax(70px, 1fr) minmax(70px, 1fr) auto;
        }

        .guide-row.no-epg {
          grid-template-columns: 56px minmax(90px, 1fr) auto;
        }

        .guide-row b {
          color: var(--cyan);
          font-size: 1.1rem;
        }

        .guide-name {
          font-weight: 700;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .guide-now,
        .guide-next {
          color: var(--muted);
          font-size: 0.9rem;
          overflow: hidden;
        }

        .guide-now {
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .guide-next {
          display: -webkit-box;
          -webkit-box-orient: vertical;
          -webkit-line-clamp: 2;
          white-space: normal;
        }

        .guide-row em {
          color: var(--muted);
          font-style: normal;
        }

        .mode-toggle,
        .preset-row,
        .tv-toolbar {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          margin-bottom: 12px;
        }

        .mode-toggle button,
        .preset-chip {
          background: #eef2f7;
          border-radius: var(--radius-md);
          padding: 11px 13px;
        }

        .mode-toggle button.is-active {
          background: var(--cyan);
          color: white;
        }

        .locked-summary {
          background: #eef2f7;
          border: 1px solid #d1d5db;
          border-radius: var(--radius-md);
          color: var(--graphite);
          font-weight: 900;
          margin-bottom: 12px;
          padding: 12px;
        }

        .preset-chip b,
        .preset-chip span,
        .slot-chip b,
        .slot-chip span {
          display: block;
        }

        .preset-chip span,
        .slot-chip span {
          color: var(--muted);
          font-size: 0.8rem;
        }

        .preset-grid {
          align-items: stretch;
          display: grid;
          grid-template-columns: repeat(3, minmax(0, 1fr));
        }

        .preset-chip {
          height: 100%;
          text-align: left;
        }

        .preset-chip.is-active {
          background: var(--cyan);
          color: white;
        }

        .preset-chip.is-active span {
          color: rgba(255, 255, 255, 0.82);
        }

        .slot-strip {
          display: grid;
          gap: 8px;
          grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
          margin-bottom: 12px;
        }

        .slot-chip {
          background: #eef2f7;
          border-radius: var(--radius-md);
          padding: 11px 13px;
        }

        .slot-chip.is-filled {
          box-shadow: inset 0 0 0 2px var(--cyan);
        }

        .live-commit-row {
          align-items: center;
          background: rgba(255, 255, 255, 0.06);
          border-radius: var(--radius-md);
          display: grid;
          gap: 10px;
          grid-template-columns: auto minmax(0, 1fr) auto;
          margin-bottom: 12px;
          padding: 8px;
        }

        .live-commit-toggle {
          background: rgba(165, 243, 252, 0.08);
          border: 1px solid rgba(165, 243, 252, 0.35);
          border-radius: var(--radius-md);
          color: var(--cyan-stage);
          flex-shrink: 0;
          font-weight: 800;
          padding: 10px 14px;
          white-space: nowrap;
        }

        .live-commit-toggle.is-active {
          background: var(--live);
          border-color: #fecaca;
          box-shadow: 0 0 0 2px var(--live);
          color: white;
        }

        .live-commit-toggle[disabled] {
          cursor: not-allowed;
          opacity: 0.55;
        }

        .live-commit-hint {
          color: var(--muted-stage);
          font-size: 0.8rem;
          font-weight: 700;
          line-height: 1.35;
        }

        .live-commit-hint.is-blocked {
          color: #fcd34d;
        }

        .dry-run-summary {
          background: var(--surface);
          border: 1px solid rgba(14, 116, 144, 0.35);
          border-radius: var(--radius-md);
          color: var(--text);
          margin-bottom: 14px;
          padding: 14px;
        }

        .dry-run-heading {
          align-items: center;
          display: flex;
          justify-content: space-between;
          gap: 12px;
          margin-bottom: 8px;
        }

        .dry-run-heading .eyebrow {
          color: var(--cyan);
        }

        .plan-slots {
          margin: 0;
          padding-left: 18px;
        }

        .plan-error,
        .plan-error-banner {
          color: var(--graphite);
          font-weight: 800;
          margin: 0 0 8px;
        }

        .plan-error-banner {
          background: var(--cyan-soft);
          border-radius: var(--radius-md);
          color: var(--cyan);
          margin-bottom: 12px;
          padding: 12px;
        }

        .plan-warning {
          color: var(--muted);
          margin: 0 0 6px;
        }

        .tv-grid {
          display: grid;
          gap: 7px;
          grid-template-columns: repeat(7, minmax(0, 1fr));
          margin-bottom: 14px;
        }

        .tv {
          align-items: center;
          aspect-ratio: 1;
          background: #eef2f7;
          border: 0;
          border-radius: var(--radius-sm);
          color: var(--text);
          cursor: pointer;
          display: flex;
          flex-direction: column;
          font-weight: 900;
          justify-content: center;
          min-width: 0;
          overflow: hidden;
          padding: 4px;
        }

        .tv.is-assigned:not(.is-selected) {
          background: #d1d5db;
        }

        .tv.is-selected {
          background: var(--cyan);
          color: white;
        }

        .tv-occupancy {
          color: #374151;
          font-size: 0.58rem;
          font-weight: 800;
          max-width: 100%;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .tv.is-selected .tv-occupancy {
          color: rgba(255, 255, 255, 0.82);
        }

        .primary-action {
          background: var(--cyan);
          border-radius: var(--radius-md);
          color: white;
          font-weight: 900;
          padding: 14px 18px;
          width: 100%;
        }

        .primary-action[disabled] {
          background: #9ca3af;
          cursor: not-allowed;
        }

        @media (max-width: 760px) {
          .topbar,
          .screen-heading {
            align-items: stretch;
            flex-direction: column;
          }

          .tv-grid {
            grid-template-columns: repeat(5, minmax(0, 1fr));
          }

          .preset-grid {
            grid-template-columns: 1fr;
          }
        }

        /* The routing board is dark; remap the light browse tokens so shared rules stay legible. */
        .routing {
          --graphite: #101010;
          --surface: #1a1a1a;
          --text: #f3f3f3;
          --cyan: #0b5cab;
          --cyan-soft: #2a2a2a;
          --muted: #c8c8c8;
          --live: #b91c1c;
          background: #101010;
          box-sizing: border-box;
          color: #f3f3f3;
          display: flex;
          flex-direction: column;
          font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
          height: calc(100dvh - 64px);
          max-height: calc(100dvh - 64px);
          min-height: 0;
          overflow: hidden;
        }

        .routing-top {
          align-items: center;
          display: flex;
          flex-wrap: wrap;
          gap: 10px;
          justify-content: flex-start;
          padding: 14px 28px 8px;
        }

        .box-tabs-row {
          display: grid;
          gap: 6px;
          grid-template-columns: repeat(12, minmax(0, 1fr));
          margin: 0 12px 8px;
        }

        .box-tab {
          background: #1a1a1a;
          border: 1px solid #333;
          border-radius: 4px;
          color: #f3f3f3;
          cursor: pointer;
          font: inherit;
          min-height: 56px;
          padding: 6px 4px;
          text-align: center;
        }

        .box-tab.on {
          background: #0b5cab;
          border-color: #0b5cab;
        }

        .box-tab.action-tab {
          background: #242424;
          font-weight: 700;
        }

        .box-tab-num {
          display: block;
          font-size: 12px;
          font-weight: 800;
        }

        .box-tab-station {
          display: block;
          font-size: 11px;
          margin-top: 2px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .box-tab-count,
        .box-tab-status {
          color: #bdbdbd;
          display: block;
          font-size: 10px;
        }

        .box-tab.on .box-tab-count,
        .box-tab.on .box-tab-status {
          color: #d7e7f8;
        }

        .routing .refresh-room {
          margin-left: auto;
        }

        .routing .room {
          background: transparent;
          border: 0;
          color: inherit;
          cursor: pointer;
          font: inherit;
          font-size: 22px;
          font-weight: 650;
          padding: 0;
        }

        .routing .status {
          color: #c8c8c8;
          flex: 1 1 auto;
          font-size: 16px;
          min-width: 0;
          text-align: right;
        }

        .routing.is-live {
          box-shadow: inset 0 4px 0 var(--live);
        }

        .routing .mode-banner {
          align-self: center;
          border-radius: 3px;
          color: #ffffff;
          flex: 0 0 auto;
          font-size: 15px;
          font-weight: 800;
          letter-spacing: 0.04em;
          padding: 6px 14px;
          white-space: nowrap;
        }

        .routing .mode-banner.is-practice {
          background: #2f3b4a;
          box-shadow: inset 0 0 0 1px #64748b;
        }

        .routing .mode-banner.is-live {
          background: var(--live);
          box-shadow: 0 0 0 2px #fecaca;
        }

        .routing .chip {
          background: #2a2a2a;
          border-radius: 3px;
          color: #c8c8c8;
        }

        .routing .chip.is-active {
          background: var(--cyan);
          box-shadow: inset 0 0 0 2px #d7e7f8;
          color: #ffffff;
          font-weight: 700;
        }

        .routing .live-commit-toggle:not(.is-active) {
          background: transparent;
          border-color: #555555;
          color: #c8c8c8;
        }

        .team-logo.team-initials {
          align-items: center;
          background: #3a3a3a;
          box-sizing: border-box;
          color: #f3f3f3;
          display: inline-flex;
          font-size: 11px;
          font-weight: 800;
          justify-content: center;
          letter-spacing: 0;
          line-height: 1;
          overflow: hidden;
        }

        .routing .live-commit-row,
        .routing .dry-run-summary {
          margin: 0 28px 8px;
        }

        .routing .dry-run-summary {
          background: #1a1a1a;
          border-color: #2a2a2a;
          color: #f3f3f3;
          flex: 0 0 auto;
          max-height: 120px;
          overflow: auto;
        }

        .routing .replace-sheet {
          max-height: 110px;
        }

        .routing .reopen-replace {
          margin: 0 0 8px;
        }

        .routing .live-commit-row {
          flex: 0 0 auto;
          grid-template-columns: auto minmax(0, 1fr) auto;
        }

        .board {
          display: grid;
          flex: 1 1 auto;
          grid-template-columns: 148px minmax(0, 1fr) minmax(0, 1fr);
          min-height: 0;
          overflow: hidden;
        }

        .rail {
          border-right: 1px solid #242424;
          display: flex;
          flex-direction: column;
          min-height: 0;
          overflow: hidden;
          padding: 8px 0;
        }

        .rail-pinned,
        .rail-sports {
          display: flex;
          flex-direction: column;
        }

        .rail-pinned {
          border-bottom: 1px solid #242424;
          flex: 0 0 auto;
          margin-bottom: 6px;
          padding-bottom: 6px;
        }

        .rail-sports {
          flex: 1 1 auto;
          min-height: 0;
          overflow-y: auto;
        }

        .rail button {
          background: transparent;
          border: 0;
          border-left: 3px solid transparent;
          border-radius: 0;
          color: #8d8d8d;
          cursor: pointer;
          font: inherit;
          font-size: 16px;
          padding: 12px 16px;
          text-align: left;
        }

        .rail button.on {
          border-left-color: #0b5cab;
          color: #ffffff;
          font-weight: 650;
        }

        .bank {
          border-left: 1px solid #242424;
          min-height: 0;
          min-width: 0;
          overflow: auto;
          padding: 16px 18px 12px;
        }

        .bank h2 {
          color: #8d8d8d;
          font-size: 14px;
          font-weight: 500;
          margin: 0 0 10px;
        }

        .keys {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }

        .preset-keys {
          display: grid;
          gap: 8px;
          grid-template-columns: 1fr 1fr;
        }

        .routing .key {
          align-items: center;
          background: linear-gradient(#323232, #2a2a2a);
          border: 0;
          border-radius: 3px;
          box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.07);
          color: #f3f3f3;
          cursor: pointer;
          display: flex;
          font: inherit;
          gap: 12px;
          min-height: 68px;
          padding: 10px 14px;
          text-align: left;
          width: 100%;
        }

        .routing .key.on {
          background: linear-gradient(#1470d4, #0b5cab);
        }

        .routing .now-row {
          cursor: default;
        }

        .routing .now-row.off {
          color: #8d8d8d;
        }

        .routing .now-count {
          color: #8d8d8d;
          font-size: 13px;
          margin: -4px 0 10px;
        }

        .routing .mark {
          align-items: center;
          display: flex;
          flex: 0 0 auto;
          gap: 4px;
          justify-content: center;
          width: 64px;
        }

        .routing .team-logo {
          height: 28px;
          object-fit: contain;
          width: 28px;
        }

        .routing .key-copy {
          min-width: 0;
        }

        .routing .key-copy b {
          display: block;
          font-size: 17px;
          font-weight: 650;
        }

        .routing .key-copy small {
          color: #bdbdbd;
          display: block;
          font-size: 13px;
          margin-top: 2px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .routing .key.on small {
          color: #d7e7f8;
        }

        .routing .route-badge {
          background: transparent;
          color: #d7e7f8;
          font-size: 12px;
          font-weight: 650;
          margin-left: auto;
          padding: 0;
        }

        .routing .link-button {
          background: #2a2a2a;
          border-radius: 3px;
          color: #f3f3f3;
        }

        .routing .dry-run-heading .eyebrow {
          color: #c8c8c8;
          letter-spacing: 0;
        }

        .routing .tv-toolbar {
          align-items: center;
          color: #c8c8c8;
          display: flex;
          gap: 8px;
          margin: 0 0 10px;
        }

        .routing .tv-toolbar button {
          background: #2a2a2a;
          border-radius: 3px;
          color: #f3f3f3;
        }

        .routing .tv-grid {
          gap: 8px;
          grid-template-columns: repeat(7, minmax(0, 1fr));
          margin-top: 8px;
        }

        .routing .tv {
          aspect-ratio: auto;
          background: #2a2a2a;
          border-radius: 3px;
          color: #f3f3f3;
          font-weight: 650;
          height: 52px;
        }

        .routing .tv.is-assigned:not(.is-selected) {
          background: #3a3a3a;
        }

        .routing .tv.is-selected {
          background: #0b5cab;
          color: #ffffff;
        }

        .routing .tv.is-on-box {
          background: #0b5cab;
          color: #ffffff;
        }

        .routing .tv.is-pending {
          background: #15803d;
          color: #ffffff;
        }

        .routing .tv.is-on-box.is-pending {
          background: #15803d;
        }

        .routing .tv-number {
          font-size: 16px;
          line-height: 1;
        }

        .routing .tv-occupancy,
        .routing .tv.is-selected .tv-occupancy {
          color: #d7e7f8;
          font-size: 11px;
          line-height: 1.1;
          max-width: 100%;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .routing .search span,
        .routing .guide-epg-banner,
        .routing .sports-schedule-banner {
          color: #c8c8c8;
        }

        .routing .search input {
          background: #1a1a1a;
          border: 1px solid #333333;
          border-radius: 3px;
          color: #f3f3f3;
        }

        .take-bar {
          border-top: 1px solid #242424;
          flex: 0 0 auto;
          padding: 12px 28px 18px;
        }

        .pending {
          font-size: 18px;
          margin-bottom: 8px;
          min-height: 24px;
          text-align: center;
        }

        .routing .plan-error {
          color: #fecaca;
        }

        .routing .plan-error-banner {
          background: #3a1d1d;
          border-radius: 3px;
          color: #fecaca;
          margin-bottom: 8px;
          padding: 10px 12px;
          text-align: center;
        }

        .take {
          background: #2a2a2a;
          border: 0;
          border-radius: 3px;
          color: #6a6a6a;
          font: inherit;
          font-size: 20px;
          font-weight: 700;
          height: 64px;
          width: 100%;
        }

        .take.ready {
          background: #0b5cab;
          color: #ffffff;
          cursor: pointer;
        }

        @media (max-width: 1100px) {
          .box-tabs-row {
            grid-template-columns: repeat(6, minmax(0, 1fr));
          }
        }

        @media (max-width: 900px) {
          .board {
            grid-template-columns: 1fr;
          }

          .box-tabs-row {
            grid-template-columns: repeat(4, minmax(0, 1fr));
          }

          .rail {
            border-bottom: 1px solid #242424;
            border-right: 0;
            flex-direction: row;
          }

          .rail-pinned,
          .rail-sports {
            flex-direction: row;
          }

          .rail-pinned {
            border-bottom: 0;
            border-right: 1px solid #242424;
            margin: 0 6px 0 0;
            padding: 0 6px 0 0;
          }

          .rail-sports {
            overflow-x: auto;
            overflow-y: hidden;
          }

          .rail button {
            border-bottom: 3px solid transparent;
            border-left: 0;
            white-space: nowrap;
          }

          .rail button.on {
            border-bottom-color: #0b5cab;
            border-left-color: transparent;
          }

          .bank {
            border-left: 0;
          }

          .routing .tv-grid {
            grid-template-columns: repeat(5, minmax(0, 1fr));
          }
        }
        ${ROOM_CSS}
      </style>

      <div class="routing${banner.mode === "live" ? " is-live" : ""}${this._state.roomOpen ? " room-open" : ""}">
        ${
          this._state.roomOpen
            ? roomScreenHtml({
                live: Boolean(this._state.liveCommit),
                busy: this._roomBusy,
                bannerText: banner.text,
                bannerMode: banner.mode,
                statusText: this._routeStatusLabel(),
                selectedTv: this._state.roomTv,
                marks: this._roomMarks,
                note: this._state.roomNote,
                confirm: this._state.roomConfirm,
              })
            : ""
        }
        ${
          this._state.roomOpen
            ? ""
            : `<header class="routing-top">
          <button type="button" class="room" data-action="open-room">Bar</button>
          ${this._renderLiveCommitToggle()}
          <div class="mode-banner is-${banner.mode}" role="status" data-commit-mode="${banner.mode}">${escapeHtml(banner.text)}</div>
          <button type="button" class="link-button refresh-room" data-action="refresh-room"${this._snapshotBusy ? " disabled" : ""}>Refresh</button>
          <div class="status">${escapeHtml(this._routeStatusLabel())}</div>
          ${
            this._panel?.config?.debug
              ? `<div class="state-pill">Screen: ${escapeHtml(SCREEN_TITLES[this._state.screen])}</div>`
              : ""
          }
        </header>
        ${this._showReplaceSheet() ? this._renderReplaceSheet() : this._renderDryRunSummary()}
        ${this._renderRoutingBoard()}`
        }
      </div>
    `;

    // HA pushes hass on every entity change; most pushes change nothing on screen.
    if (html === this._renderedHtml && this.firstElementChild) return;

    const guideSearchCaret = this._captureGuideSearchCaret();
    const setNameCaret = this._captureNamedCaret("set-name");
    const scroll = captureScrollPositions(this);

    this.innerHTML = html;
    this._renderedHtml = html;

    restoreScrollPositions(this, scroll);
    this._restoreGuideSearchCaret(guideSearchCaret);
    this._restoreNamedCaret("set-name", setNameCaret);
  }
}

function normalizeTvSets(payload) {
  const raw = Array.isArray(payload?.sets) ? payload.sets : Array.isArray(payload) ? payload : [];
  const sets = [];
  const names = new Set();
  for (const item of raw) {
    const name = String(item?.name || "").trim().slice(0, 24);
    const tvs = [...new Set((item?.tvs || []).map((tv) => Number(tv)))]
      .filter((tv) => Number.isInteger(tv) && tv >= 1 && tv <= 35)
      .sort((a, b) => a - b);
    if (!name || !tvs.length || names.has(name.toLowerCase())) continue;
    names.add(name.toLowerCase());
    sets.push({ id: String(item.id || `set-${sets.length + 1}`), name, tvs });
    if (sets.length >= MAX_TV_SETS) break;
  }
  return sets;
}

function channelNumberValue(number) {
  // "212" -> 212, "212-1" -> 212.001 so subchannels sort after their major.
  const [major, minor] = String(number ?? "").split(/[-.]/);
  const value = Number.parseInt(major, 10);
  if (!Number.isFinite(value)) return Number.POSITIVE_INFINITY;
  const sub = Number.parseInt(minor ?? "0", 10);
  return value + (Number.isFinite(sub) ? sub / 1000 : 0);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeAttr(value) {
  return escapeHtml(value);
}

function deviceById(devices, id) {
  if (!Array.isArray(devices)) return null;
  return devices.find((item) => item?.id === id) ?? null;
}

function hostnameIssue(deviceId, device) {
  const hostname = device?.hostname;
  if (!hostname || typeof hostname !== "string" || !hostname.trim()) {
    return `${deviceId}: missing hostname`;
  }
  if (hostname.includes("REPLACE_ME")) {
    return `${deviceId}: hostname contains REPLACE_ME`;
  }
  return null;
}

function networkIssues(inventory) {
  const net = inventory?.network;
  if (!net || typeof net !== "object") {
    return ["Missing network.broadcast", "Missing network.udp_switch_port"];
  }
  const issues = [];
  if (
    net.broadcast == null ||
    typeof net.broadcast !== "string" ||
    !net.broadcast.trim()
  ) {
    issues.push("Missing or empty network.broadcast");
  }
  if (
    net.udp_switch_port == null ||
    net.udp_switch_port === "" ||
    (typeof net.udp_switch_port === "string" && !net.udp_switch_port.trim())
  ) {
    issues.push("Missing or empty network.udp_switch_port");
  }
  return issues;
}

function isInventoryLiveReady(inventory) {
  if (!inventory || typeof inventory !== "object") return false;
  if (networkIssues(inventory).length > 0) return false;
  const encoders = inventory.encoders;
  const receivers = inventory.receivers;
  for (let i = 1; i <= 10; i += 1) {
    const encId = `ENC-${String(i).padStart(2, "0")}`;
    if (hostnameIssue(encId, deviceById(encoders, encId))) return false;
  }
  for (let i = 1; i <= 35; i += 1) {
    const rxId = `RX-${String(i).padStart(2, "0")}`;
    if (hostnameIssue(rxId, deviceById(receivers, rxId))) return false;
  }
  return true;
}

if (!customElements.get("panel-health")) {
  customElements.define("panel-health", PanelHealth);
}
