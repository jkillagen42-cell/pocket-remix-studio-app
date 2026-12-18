/** Pocket Remix Studio — application orchestration and UI. */
import { AudioEngine, STEM_KEYS, STEM_META } from './audio-engine.js';
import { EFFECTS, EFFECT_IDS, defaultRackValues } from './effects-rack.js';
import { detectBeat, bpmFromTaps } from './beat-detector.js';
import { createDemoSong } from './demo-song.js';
import { separateInstant, decodeAudioArrayBuffer, decodeAudioBlob, browserCapabilities } from './stem-separator.js';
import {
  loadLibraryMeta, addOfflineTrack, getOfflineTrackBlob, deleteOfflineTrack,
  clearOfflineLibrary, estimateStorage, titleFromFilename, makeOfflineTrackId, updateOfflineTrackMeta
} from './library.js';
import {
  normalizeServerUrl, checkHealth, fetchServerLibrary, fetchLibraryTrackBlob,
  submitFileForSeparation, submitLibraryPathForSeparation, pollJob,
  downloadStemArrayBuffer, fetchServerCache, deleteServerCacheEntry, clearServerCache
} from './server-client.js';
import {
  combineCacheEntries, findCacheReferences, describeCacheReferences, hasCacheReferences, cacheTargetFromRow,
  normalizeSearchQuery, libraryItemMatchesSearch, cacheRowMatchesSearch, cacheRowMatchesFilter,
  normalizeCacheFilter, sortCacheRowsLargestFirst
} from './cache-utils.js';
import { SpotifyController } from './spotify.js';
import { MidiController } from './midi-engine.js';
import { MidiSampler } from './midi-sampler.js';
import {
  LOGICAL_CONTROLS, LOGICAL_BY_ID, MIDI_ACTIONS, CONTROL_GROUPS, HARDWARE_PRESETS,
  ENCODER_MODES, encoderModeLabel,
  actionOptionsHtml, displaySourceForLogical, midiChannelLabel, normalizeKeyboardZone
} from './midi-profiles.js';
import {
  getDesktopInfo, isDesktop, desktopServerStatus, desktopStartServer, desktopStopServer,
  desktopInstallServer, desktopOpenServerFolder, desktopOpenAudioSettings, desktopToggleFullscreen,
  desktopOnServerLog, desktopOnServerStatus, desktopOnSetupOutput, listAudioOutputs
} from './desktop-bridge.js';
import {
  $, $$, clamp, fmtTime, fmtBytes, uid, toast, downloadBlob,
  hashBytes, hashBlob, chooseAudioMime, fileExtForMime, deepClone
} from './ui-utils.js';
import {
  isIosNative, iosGetInfo, iosSetNowPlaying, iosOnRemoteCommand, iosCanShare, iosShareBlob
} from './ios-bridge.js';
import { LiveInputEngine, wsUrlForServer, liveStreamUrl, fetchLiveSources, httpUrlForServer } from './live-input.js';

const TARGETS = ['mix', ...STEM_KEYS];
const TARGET_LABELS = { mix: 'Mix', vocals: 'Vocals', drums: 'Drums', bass: 'Bass', other: 'Other' };
const LS = {
  mode: 'prs_mode_v1',
  quantize: 'prs_quantize_v1',
  serverUrl: 'prs_server_url_v1',
  splitMode: 'prs_split_mode_v1',
  padConfigs: 'prs_pad_configs_v1',
  fxPresets: 'prs_fx_presets_v1',
  sessions: 'prs_sessions_v1',
  project: 'prs_project_v1'
};
const BANKS = ['loops', 'live', 'cues', 'samples'];
const BANK_TITLES = { loops: 'Loops', live: 'Live FX', cues: 'Hot Cues', samples: 'Samples' };
const BANK_FOOT = {
  loops: 'Tap a loop pad to jump in on the next beat. Tap the same pad again to release. Use Select on the waveform for a custom region.',
  live: 'Hold Beat Repeat, Stutter, Drum Roll or Vinyl Brake and release to continue. Reverse and isolation buttons toggle.',
  cues: 'Tap a cue to jump. Press and hold a pad to set or replace its cue at the current playhead.',
  samples: 'Tap Capture 1 Beat, then tap a pad to store the slice. Tap a filled pad to trigger it quantized to the beat.'
};
const STATUS_MATRIX_HTML = '';

const dom = {};
const engine = new AudioEngine();
let spotify = null; // created after function declarations are hoisted
let historyStack = [];
let redoStack = [];
let midi = null;
let midiSampler = null;
let midiSnapshot = null;
let liveInput = null;
let liveSnapshot = null;
let liveServerSources = [];
let liveServerNotes = [];
let midiSync = { mapping: '', monitor: '', virtual: '', lastNotified: 0 };
let historyGesture = { key: '', time: 0 };
let desktopLogLines = [];
let desktopInfo = null;
let pendingProject = null;
let liveProject = null;
let projectSongBusy = false;
let desktopListenersBound = false;
let desktopStatus = null;
let savedFxPresets = [];
let sessions = [];
let meterPeaks = { vocals: 0, drums: 0, bass: 0, other: 0, master: 0 };
let waveState = {
  canvas: null, ctx: null, staticCanvas: null, staticCtx: null,
  wrap: null, w: 0, h: 0, dpr: 1, peaks: null, cols: 900,
  dirty: true, dragStart: null, dragCurrent: null, scrub: null
};
let lastTimeSecond = -1;
let lastMeterTs = 0;
let lastSpotifyUiTs = 0;
let lastRecordUiTs = 0;
let lastMidiFeedbackTs = 0;
let lastNowPlayingSync = 0;
let lastNowPlayingSig = '';
let iosRemoteCleanup = null;
let rafStarted = false;
let launchError = '';
let capabilities = {};
let spotifyProfilePromise = null;
let spotifyBrowseLoading = false;
let padPointerCleanup = null;

/* ------------------------------------------------------------------ */
/* Pad + preset definitions                                            */
/* ------------------------------------------------------------------ */
const LOOP_ACTIONS = [
  { action: 'loop:0.25', label: '1/4', sub: 'BEAT LOOP' },
  { action: 'loop:0.5', label: '1/2', sub: 'BEAT LOOP' },
  { action: 'loop:1', label: '1', sub: 'BEAT LOOP' },
  { action: 'loop:2', label: '2', sub: 'BEAT LOOP' },
  { action: 'loop:4', label: '4', sub: 'BEAT LOOP' },
  { action: 'loop:8', label: '8', sub: 'BEAT LOOP' },
  { action: 'loop:16', label: '16', sub: 'BEAT LOOP' },
  { action: 'loopRegion', label: 'Region', sub: 'CUSTOM LOOP' }
];
const LIVE_ACTIONS = [
  { action: 'hold:0.25', label: 'Beat Repeat', sub: 'HOLD · 1/4' },
  { action: 'hold:0.0625', label: 'Stutter', sub: 'HOLD · 1/16' },
  { action: 'hold:0.125', label: 'Drum Roll', sub: 'HOLD · 1/8' },
  { action: 'reverse', label: 'Reverse', sub: 'TOGGLE' },
  { action: 'brake', label: 'Vinyl Brake', sub: 'HOLD · SLOW' },
  { action: 'vocalIso', label: 'Vocal ISO', sub: 'TOGGLE' },
  { action: 'instrumental', label: 'Instrumental', sub: 'TOGGLE' },
  { action: 'hold:0.03125', label: 'Fast Roll', sub: 'HOLD · 1/32' }
];
const ACTION_BY_ID = {};
for (const def of [...LOOP_ACTIONS, ...LIVE_ACTIONS]) ACTION_BY_ID[def.action] = def;
const PAD_PALETTES = {
  loops: ['#39d5f2', '#4d8bff', '#a07bff', '#ff4d8d', '#ff7b54', '#ffb020', '#2ee6b6', '#f1f5ff'],
  live: ['#ff4d8d', '#ff7b54', '#ffb020', '#a07bff', '#ff5ac8', '#39d5f2', '#4d8bff', '#2ee6b6'],
  cues: ['#39d5f2', '#4d8bff', '#a07bff', '#ff4d8d', '#ff7b54', '#ffb020', '#2ee6b6', '#f1f5ff'],
  samples: ['#2ee6b6', '#39d5f2', '#4d8bff', '#a07bff', '#ff4d8d', '#ff7b54', '#ffb020', '#f1f5ff']
};

function defaultStemState() {
  const s = {};
  for (const key of STEM_KEYS) s[key] = { fader: 0.82, muted: false, solo: false };
  return s;
}
function blankRacks() {
  const r = {};
  for (const target of TARGETS) r[target] = defaultRackValues();
  return r;
}
function defaultMixSnapshot() {
  return {
    stems: defaultStemState(), masterVolume: 0.85, eq: { low: 0, mid: 0, high: 0 },
    racks: blankRacks(), tempoPercent: 100, pitchSemitones: 0
  };
}
function defaultPadConfigs() {
  const loops = LOOP_ACTIONS.map((d) => ({ ...d }));
  const live = LIVE_ACTIONS.map((d) => ({ ...d }));
  const cues = Array.from({ length: 8 }, (_, i) => ({ action: `cue:${i}`, label: `Cue ${i + 1}`, sub: 'EMPTY' }));
  const samples = Array.from({ length: 8 }, (_, i) => ({ action: `sample:${i}`, label: `Sample ${i + 1}`, sub: 'EMPTY' }));
  return { loops, live, cues, samples };
}
function loadPadConfigs() {
  const def = defaultPadConfigs();
  try {
    const raw = localStorage.getItem(LS.padConfigs);
    if (!raw) return def;
    const parsed = JSON.parse(raw);
    const out = defaultPadConfigs();
    for (const bank of ['loops', 'live']) {
      const allowed = bank === 'loops' ? LOOP_ACTIONS : LIVE_ACTIONS;
      for (let i = 0; i < 8; i++) {
        const cfg = parsed?.[bank]?.[i];
        if (!cfg || !allowed.some((a) => a.action === cfg.action)) continue;
        const base = allowed.find((a) => a.action === cfg.action);
        out[bank][i] = {
          action: base.action,
          label: (typeof cfg.label === 'string' && cfg.label.trim() ? cfg.label.trim() : base.label).slice(0, 18),
          sub: base.sub
        };
      }
    }
    for (const bank of ['cues', 'samples']) {
      for (let i = 0; i < 8; i++) {
        const cfg = parsed?.[bank]?.[i];
        if (cfg && typeof cfg.label === 'string' && cfg.label.trim()) {
          out[bank][i].label = cfg.label.trim().slice(0, 18);
        }
      }
    }
    return out;
  } catch (_) { return def; }
}
function savePadConfigs() {
  try { localStorage.setItem(LS.padConfigs, JSON.stringify(state.padConfigs)); } catch (_) { /* ignore */ }
}
function normalizeRacks(values) {
  const out = blankRacks();
  if (values && typeof values === 'object') {
    for (const target of TARGETS) {
      for (const id of EFFECT_IDS) {
        out[target][id] = clamp(Number(values?.[target]?.[id]) || 0, 0, 1);
      }
    }
  }
  return out;
}
function makeFactoryPreset(id, name, partial) {
  const values = blankRacks();
  for (const target of Object.keys(partial || {})) {
    if (!values[target]) continue;
    for (const fx of Object.keys(partial[target] || {})) {
      if (fx in values[target]) values[target][fx] = clamp(Number(partial[target][fx]) || 0, 0, 1);
    }
  }
  return { id, name, factory: true, values };
}
const FACTORY_PRESETS = [
  makeFactoryPreset('clean', 'Clean Slate', {}),
  makeFactoryPreset('vocal-space', 'Vocal Space', {
    vocals: { reverb: 0.38, delay: 0.1, highpass: 0.1 },
    other: { reverb: 0.14 }
  }),
  makeFactoryPreset('dub-chamber', 'Dub Chamber', {
    mix: { echo: 0.36, reverb: 0.28, lowpass: 0.16, delay: 0.12 },
    vocals: { echo: 0.24, reverb: 0.22 },
    drums: { echo: 0.16 },
    bass: { lowpass: 0.18 }
  }),
  makeFactoryPreset('crushed-drums', 'Crushed Drums', {
    drums: { bitcrusher: 0.56, distortion: 0.2 },
    bass: { bassboost: 0.24 }
  }),
  makeFactoryPreset('filter-drop', 'Filter Drop', {
    mix: { lowpass: 0.66, highpass: 0.14, reverb: 0.1, delay: 0.16 }
  }),
  makeFactoryPreset('lo-fi-tape', 'Lo-Fi Tape', {
    mix: { vinyl: 0.46, lowpass: 0.26, distortion: 0.12 },
    drums: { bitcrusher: 0.22 },
    other: { vinyl: 0.2 }
  })
];

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */
const state = {
  mode: 'beginner',
  quantize: 1,
  serverUrl: '',
  splitMode: 'instant',
  stems: defaultStemState(),
  masterVolume: 0.85,
  eq: { low: 0, mid: 0, high: 0 },
  racks: blankRacks(),
  tempoPercent: 100,
  pitchSemitones: 0,
  bpm: 100,
  beatOffset: 0,
  duration: 0,
  currentTrack: null,
  launched: false,
  launching: false,
  activeTarget: 'mix',
  activeBank: 'loops',
  loopEditMode: false,
  activeLoopPad: null,
  cues: Array(8).fill(null),
  samples: Array(8).fill(null),
  sampleCaptureMode: false,
  isoMode: null,
  isoSnapshot: null,
  padConfigs: defaultPadConfigs(),
  padEditMode: false,
  padEditContext: null,
  midiLoopBeats: 4,
  fxPresetId: '',
  aiQueue: [],
  serverHealth: null,
  serverLibrary: [],
  serverLibrarySearch: '',
  serverLibraryError: '',
  offlineSearch: '',
  serverCache: { items: [], totalBytes: 0, count: 0, cacheDir: '', loaded: false, error: '' },
  cacheSearch: '',
  cacheFilter: 'all',
  cacheLargestFirst: false,
  cacheBusy: false,
  cacheRefreshPromise: null,
  serverOk: false,
  spotifySnap: null,
  spotifyProfile: null,
  spotifyBrowseTab: 'playlists',
  spotifyList: [],
  spotifyListKind: '',
  spotifyListTitle: '',
  spotifyAutoLoaded: false,
  latestTake: null,
  recording: null,
  recordStartedAt: 0,
  settings: { advanced: false },
  wavePeaks: null,
  waveDirty: true,
  sessionDeleteId: null
};

/* ------------------------------------------------------------------ */
/* DOM helpers                                                         */
/* ------------------------------------------------------------------ */
function bindDom() {
  for (const el of document.querySelectorAll('[id]')) dom[el.id] = el;
  waveState.canvas = dom.waveform;
  waveState.wrap = dom.waveWrap;
  waveState.ctx = dom.waveform.getContext('2d');
  waveState.staticCanvas = document.createElement('canvas');
  waveState.staticCtx = waveState.staticCanvas.getContext('2d');
}

function tick(ms = 0) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function effectiveStemGain(key) {
  const st = state.stems[key];
  if (!st) return 0;
  const anySolo = STEM_KEYS.some((k) => state.stems[k].solo);
  const audible = anySolo ? st.solo && !st.muted : !st.muted;
  return audible ? st.fader : 0;
}

function mixerSnapshot() {
  return {
    stems: deepClone(state.stems),
    masterVolume: state.masterVolume,
    eq: { ...state.eq },
    racks: deepClone(state.racks),
    tempoPercent: state.tempoPercent,
    pitchSemitones: state.pitchSemitones
  };
}

function updateUndoButton() {
  if (dom.btnUndo) dom.btnUndo.disabled = historyStack.length === 0;
  if (dom.btnRedo) dom.btnRedo.disabled = redoStack.length === 0;
}

function pushHistory() {
  if (!dom.btnUndo) return;
  const snap = mixerSnapshot();
  const serialized = JSON.stringify(snap);
  if (historyStack.length && historyStack[historyStack.length - 1].serialized === serialized) return;
  historyStack.push({ snap, serialized });
  if (historyStack.length > 40) historyStack.shift();
  redoStack = [];
  updateUndoButton();
}

/** Group a continuous hardware gesture (knob/fader turn) into one undo step. */
function pushHistoryGesture(key, holdMs = 450) {
  const now = Date.now();
  if (historyGesture.key === key && now - historyGesture.time < holdMs) {
    historyGesture.time = now;
    return;
  }
  historyGesture = { key, time: now };
  pushHistory();
}

function applyMixerToEngine() {
  if (!engine.initialized) return;
  const tempo = clamp(state.tempoPercent / 100, 0.5, 1.5);
  engine.setTempo(tempo);
  engine.setPitch(clamp(state.pitchSemitones, -12, 12));
  engine.setMasterVolume(state.masterVolume);
  engine.setMasterEq(state.eq.low, state.eq.mid, state.eq.high);
  for (const key of STEM_KEYS) engine.setStemGain(key, effectiveStemGain(key));
  for (const target of TARGETS) {
    for (const id of EFFECT_IDS) engine.setRackValue(target, id, state.racks[target]?.[id] ?? 0);
  }
}

function setFaderVisual(el, pct) {
  if (!el) return;
  const p = clamp(pct, 0, 1);
  const fill = el.querySelector('.vfader-fill');
  const thumb = el.querySelector('.vfader-thumb');
  if (fill) fill.style.height = `${p * 100}%`;
  if (thumb) {
    const h = el.clientHeight || 120;
    thumb.style.top = `${(1 - p) * Math.max(0, h - 20)}px`;
  }
  el.setAttribute('aria-valuenow', String(Math.round(p * 100)));
  el.setAttribute('aria-valuetext', `${Math.round(p * 100)} percent`);
}

function setupVerticalFader(el, opts) {
  el.classList.add('vfader', 'vertical');
  el.innerHTML = '<div class="vfader-track"><div class="vfader-fill"></div></div><div class="vfader-thumb"></div>';
  el.setAttribute('role', 'slider');
  el.setAttribute('aria-valuemin', '0');
  el.setAttribute('aria-valuemax', '100');
  el.tabIndex = 0;
  const sync = () => setFaderVisual(el, opts.getPct());
  let active = false;
  let pointerId = null;
  const applyFromY = (clientY) => {
    const rect = el.getBoundingClientRect();
    if (rect.height <= 20) return;
    const pct = clamp(1 - (clientY - rect.top - 10) / (rect.height - 20), 0, 1);
    opts.setPct(pct);
    sync();
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    active = true; pointerId = e.pointerId;
    try { el.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    opts.onStart?.();
    applyFromY(e.clientY);
    e.preventDefault();
  });
  el.addEventListener('pointermove', (e) => {
    if (!active || e.pointerId !== pointerId) return;
    applyFromY(e.clientY);
    e.preventDefault();
  });
  const end = (e) => {
    if (pointerId !== null && e.pointerId !== undefined && e.pointerId !== pointerId) return;
    active = false; pointerId = null;
    try { el.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('lostpointercapture', () => { active = false; pointerId = null; });
  el.addEventListener('keydown', (e) => {
    let delta = 0;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') delta = 0.02;
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') delta = -0.02;
    else if (e.key === 'Home') delta = -(opts.getPct() - 0);
    else if (e.key === 'End') delta = 1 - opts.getPct();
    else return;
    e.preventDefault();
    opts.onStart?.();
    opts.setPct(clamp(opts.getPct() + delta, 0, 1));
    sync();
  });
  el.addEventListener('dblclick', () => {
    opts.onStart?.();
    opts.setPct(opts.resetPct ?? 0.82);
    sync();
  });
  sync();
  return { sync };
}

/* ------------------------------------------------------------------ */
/* Mixer UI                                                            */
/* ------------------------------------------------------------------ */
const stemFaders = {};
let masterFaderControl = null;

function buildChannelStrips() {
  dom.channelStrips.innerHTML = '';
  for (const key of STEM_KEYS) {
    const meta = STEM_META[key];
    const strip = document.createElement('div');
    strip.className = 'strip';
    strip.dataset.stem = key;
    strip.style.setProperty('--stem-color', meta.color);
    strip.innerHTML = `
      <div class="strip-title-row"><span class="strip-dot"></span><strong>${meta.name}</strong></div>
      <div class="strip-body">
        <div class="vfader" data-fader="stem:${key}" aria-label="${meta.name} volume"></div>
        <div class="meter" data-meter="stem:${key}" aria-hidden="true"><span class="meter-fill"></span><span class="meter-peak"></span></div>
      </div>
      <div class="fader-value" data-val="stem:${key}">82%</div>
      <div class="strip-buttons">
        <button class="stem-btn mute-btn" data-action="mute" data-stem="${key}" type="button" aria-label="Mute ${meta.name}" aria-pressed="false">M</button>
        <button class="stem-btn solo-btn" data-action="solo" data-stem="${key}" type="button" aria-label="Solo ${meta.name}" aria-pressed="false">S</button>
      </div>`;
    dom.channelStrips.appendChild(strip);
    const faderEl = strip.querySelector('.vfader');
    stemFaders[key] = setupVerticalFader(faderEl, {
      getPct: () => state.stems[key].fader,
      setPct: (pct) => {
        state.stems[key].fader = clamp(pct, 0, 1);
        applyStemState(key);
        state.waveDirty = true;
        if (midi) midi.resetContinuous();
      },
      onStart: pushHistory,
      resetPct: 0.82
    });
  }
  masterFaderControl = setupVerticalFader(dom.masterFader, {
    getPct: () => state.masterVolume,
    setPct: (pct) => {
      state.masterVolume = clamp(pct, 0, 1);
      if (engine.initialized) engine.setMasterVolume(state.masterVolume);
      dom.masterVal.textContent = `${Math.round(state.masterVolume * 100)}%`;
      if (midi) midi.resetContinuous();
    },
    onStart: pushHistory,
    resetPct: 0.85
  });
}

function updateStemStripUI(key) {
  const strip = dom.channelStrips?.querySelector(`.strip[data-stem="${key}"]`);
  if (!strip) return;
  const st = state.stems[key];
  const eff = effectiveStemGain(key);
  strip.classList.toggle('dimmed', eff <= 0.0001);
  const val = strip.querySelector('.fader-value');
  if (val) val.textContent = `${Math.round(st.fader * 100)}%`;
  const mute = strip.querySelector('.mute-btn');
  const solo = strip.querySelector('.solo-btn');
  if (mute) { mute.classList.toggle('active', st.muted); mute.setAttribute('aria-pressed', String(st.muted)); }
  if (solo) { solo.classList.toggle('active', st.solo); solo.setAttribute('aria-pressed', String(st.solo)); }
  const faderEl = strip.querySelector('.vfader');
  if (faderEl) setFaderVisual(faderEl, st.fader);
}

function applyStemState(key) {
  if (engine.initialized) engine.setStemGain(key, effectiveStemGain(key));
  updateStemStripUI(key);
}

function applyAllStemState() {
  for (const key of STEM_KEYS) applyStemState(key);
  state.waveDirty = true;
}

function toggleStemFlag(key, flag) {
  if (!state.stems[key]) return;
  pushHistory();
  state.stems[key][flag] = !state.stems[key][flag];
  state.isoMode = null;
  state.isoSnapshot = null;
  applyAllStemState();
  refreshPadStates();
}

function toggleIso(mode) {
  pushHistory();
  if (state.isoMode === mode) {
    if (state.isoSnapshot) {
      for (const key of STEM_KEYS) {
        state.stems[key].muted = state.isoSnapshot[key].muted;
        state.stems[key].solo = state.isoSnapshot[key].solo;
      }
    }
    state.isoMode = null;
    state.isoSnapshot = null;
  } else {
    if (!state.isoSnapshot) {
      state.isoSnapshot = {};
      for (const key of STEM_KEYS) state.isoSnapshot[key] = { muted: state.stems[key].muted, solo: state.stems[key].solo };
    }
    for (const key of STEM_KEYS) {
      state.stems[key].muted = state.isoSnapshot[key].muted;
      state.stems[key].solo = state.isoSnapshot[key].solo;
    }
    for (const key of STEM_KEYS) { state.stems[key].solo = false; state.stems[key].muted = false; }
    if (mode === 'vocal') state.stems.vocals.solo = true;
    else state.stems.vocals.muted = true;
    state.isoMode = mode;
  }
  applyAllStemState();
  refreshQuickModes();
  refreshPadStates();
  updateQualityNote();
}

function syncMixerControlsToState() {
  if (!dom.channelStrips || !dom.masterFader) return;
  for (const key of STEM_KEYS) {
    const strip = dom.channelStrips.querySelector(`.strip[data-stem="${key}"]`);
    if (strip) {
      const faderEl = strip.querySelector('.vfader');
      if (faderEl) setFaderVisual(faderEl, state.stems[key].fader);
      updateStemStripUI(key);
    }
  }
  if (dom.masterFader) setFaderVisual(dom.masterFader, state.masterVolume);
  dom.masterVal.textContent = `${Math.round(state.masterVolume * 100)}%`;
  dom.eqLow.value = String(state.eq.low); dom.eqLowOut.textContent = signed(state.eq.low);
  dom.eqMid.value = String(state.eq.mid); dom.eqMidOut.textContent = signed(state.eq.mid);
  dom.eqHigh.value = String(state.eq.high); dom.eqHighOut.textContent = signed(state.eq.high);
  dom.tempoSlider.value = String(state.tempoPercent);
  dom.pitchSlider.value = String(state.pitchSemitones);
  dom.tempoOut.textContent = `${state.tempoPercent - 100 >= 0 ? '+' : ''}${Math.round(state.tempoPercent - 100)}%`;
  dom.pitchOut.textContent = `${state.pitchSemitones > 0 ? '+' : ''}${Math.round(state.pitchSemitones)} st`;
  dom.quantizeSelect.value = String(state.quantize);
  renderFxGrid();
  refreshBpmUI();
  refreshQuickModes();
  refreshPadStates();
  updateLoopUI();
}

function signed(v) { return `${v > 0 ? '+' : ''}${v}`; }

function applySnapshot(snap, opts = {}) {
  if (!snap) return;
  state.stems = deepClone(snap.stems || defaultStemState());
  state.masterVolume = clamp(Number(snap.masterVolume) || 0, 0, 1);
  state.eq = {
    low: clamp(Number(snap.eq?.low) || 0, -12, 12),
    mid: clamp(Number(snap.eq?.mid) || 0, -12, 12),
    high: clamp(Number(snap.eq?.high) || 0, -12, 12)
  };
  state.racks = normalizeRacks(snap.racks);
  state.tempoPercent = clamp(Number(snap.tempoPercent) || 100, 75, 125);
  state.pitchSemitones = clamp(Number(snap.pitchSemitones) || 0, -12, 12);
  if (opts.clearIso !== false) { state.isoMode = null; state.isoSnapshot = null; }
  applyMixerToEngine();
  syncMixerControlsToState();
  state.waveDirty = true;
  if (midi) midi.resetContinuous();
}

function undoMixer() {
  if (!historyStack.length) return;
  const entry = historyStack.pop();
  const current = mixerSnapshot();
  redoStack.push({ snap: current, serialized: JSON.stringify(current) });
  if (redoStack.length > 40) redoStack.shift();
  historyGesture = { key: '', time: 0 };
  applySnapshot(entry.snap);
  updateUndoButton();
  toast('Undid last mixer change');
}

function redoMixer() {
  if (!redoStack.length) return;
  const entry = redoStack.pop();
  const current = mixerSnapshot();
  historyStack.push({ snap: current, serialized: JSON.stringify(current) });
  if (historyStack.length > 40) historyStack.shift();
  historyGesture = { key: '', time: 0 };
  applySnapshot(entry.snap);
  updateUndoButton();
  toast('Redid mixer change');
}

function resetMixer() {
  pushHistory();
  applySnapshot(defaultMixSnapshot());
  toast('Mixer reset to clean defaults');
}

function refreshQuickModes() {
  if (!dom.btnVocalIso) return;
  dom.btnVocalIso.classList.toggle('active', state.isoMode === 'vocal');
  dom.btnInstrumental.classList.toggle('active', state.isoMode === 'instrumental');
  dom.btnReverse.classList.toggle('active', engine.reverse);
}

/* ------------------------------------------------------------------ */
/* FX rack UI                                                          */
/* ------------------------------------------------------------------ */
function fxValueLabel(effect, amount) {
  const a = clamp(amount, 0, 1);
  if (effect === 'lowpass') {
    if (a <= 0.001) return 'OFF';
    const f = 20000 * Math.pow(240 / 20000, a);
    return f >= 1000 ? `${(f / 1000).toFixed(f < 10000 ? 1 : 0)} kHz` : `${Math.round(f)} Hz`;
  }
  if (effect === 'highpass') {
    if (a <= 0.001) return 'OFF';
    const f = 20 * Math.pow(6000 / 20, a);
    return f >= 1000 ? `${(f / 1000).toFixed(1)} kHz` : `${Math.round(f)} Hz`;
  }
  if (effect === 'bassboost') return a <= 0.001 ? '0 dB' : `+${(a * 18).toFixed(1)} dB`;
  if (effect === 'bitcrusher') return a <= 0.001 ? '16 bit' : `${(16 - a * 13).toFixed(1)} bit`;
  return `${Math.round(a * 100)}%`;
}

function buildFxGrid() {
  if (!dom.fxGrid) return;
  dom.fxGrid.innerHTML = '';
  for (const fx of EFFECTS) {
    const card = document.createElement('div');
    card.className = 'fx-card';
    card.dataset.effect = fx.id;
    card.style.setProperty('--fx-color', fx.color);
    card.innerHTML = `
      <div class="fx-card-head">
        <button class="fx-name" type="button" data-reset-fx="${fx.id}" title="Tap to zero ${fx.name}">${fx.name}</button>
        <span class="fx-val" data-fx-val="${fx.id}">0%</span>
      </div>
      <input type="range" min="0" max="100" step="1" value="0" data-fx-slider="${fx.id}" aria-label="${fx.name} amount">
      <span class="fx-hint">${fx.hint}</span>`;
    dom.fxGrid.appendChild(card);
  }
  renderFxGrid();
}

function renderFxGrid() {
  if (!dom.fxGrid) return;
  const target = state.activeTarget;
  const racks = state.racks[target] || {};
  for (const card of dom.fxGrid.querySelectorAll('.fx-card')) {
    const id = card.dataset.effect;
    const amount = clamp(Number(racks[id]) || 0, 0, 1);
    const slider = card.querySelector('input[type="range"]');
    const val = card.querySelector('.fx-val');
    if (slider) slider.value = String(Math.round(amount * 100));
    if (val) val.textContent = fxValueLabel(id, amount);
    card.classList.toggle('active', amount > 0.001);
  }
  for (const btn of dom.fxTargets.querySelectorAll('.fx-target-btn')) {
    btn.classList.toggle('active', btn.dataset.target === target);
  }
}

function setFxAmount(target, effect, amount, { history = false } = {}) {
  if (!state.racks[target] || !(effect in state.racks[target])) return;
  if (history) pushHistory();
  const a = clamp(amount, 0, 1);
  state.racks[target][effect] = a;
  if (engine.initialized) engine.setRackValue(target, effect, a);
  if (target === state.activeTarget) renderFxGrid();
}

function refreshFxPresetSelect() {
  const select = dom.fxPresetSelect;
  if (!select) return;
  const all = [...FACTORY_PRESETS, ...savedFxPresets];
  select.innerHTML = '<option value="">Factory &amp; favorite presets…</option>';
  const factoryGroup = document.createElement('optgroup');
  factoryGroup.label = 'Factory presets';
  for (const p of FACTORY_PRESETS) {
    const o = document.createElement('option'); o.value = p.id; o.textContent = p.name; factoryGroup.appendChild(o);
  }
  select.appendChild(factoryGroup);
  if (savedFxPresets.length) {
    const savedGroup = document.createElement('optgroup');
    savedGroup.label = 'Saved favorites';
    for (const p of savedFxPresets) {
      const o = document.createElement('option'); o.value = p.id; o.textContent = `★ ${p.name}`; savedGroup.appendChild(o);
    }
    select.appendChild(savedGroup);
  }
  if (all.some((p) => p.id === state.fxPresetId)) select.value = state.fxPresetId;
  else { state.fxPresetId = ''; select.value = ''; }
}

function loadSavedFxPresets() {
  try {
    const raw = localStorage.getItem(LS.fxPresets);
    const arr = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string')
      .map((p) => ({ id: p.id, name: p.name.slice(0, 40), factory: false, favorite: true, values: normalizeRacks(p.values), createdAt: p.createdAt || Date.now() }))
      .slice(0, 40);
  } catch (_) { return []; }
}
function persistFxPresets() {
  try { localStorage.setItem(LS.fxPresets, JSON.stringify(savedFxPresets)); } catch (_) { toast('Could not save the preset: browser storage is full.', 'error'); }
}

function applySelectedFxPreset() {
  const id = dom.fxPresetSelect.value;
  if (!id) { toast('Choose a preset first.'); return; }
  const preset = [...FACTORY_PRESETS, ...savedFxPresets].find((p) => p.id === id);
  if (!preset) return;
  pushHistory();
  state.racks = normalizeRacks(preset.values);
  if (midi) midi.resetContinuous();
  for (const target of TARGETS) {
    for (const fx of EFFECT_IDS) if (engine.initialized) engine.setRackValue(target, fx, state.racks[target][fx]);
  }
  state.fxPresetId = id;
  renderFxGrid();
  toast(`Applied FX preset “${preset.name}”`, 'ok');
}

function saveFxPresetFavorite() {
  const proposed = window.prompt('Name this FX preset (saved as a favorite):', '');
  if (proposed === null) return;
  const name = proposed.trim().slice(0, 40);
  if (!name) { toast('Enter a preset name.'); return; }
  const preset = {
    id: uid('fx'), name, factory: false, favorite: true, createdAt: Date.now(),
    values: deepClone(state.racks)
  };
  savedFxPresets.unshift(preset);
  savedFxPresets = savedFxPresets.slice(0, 40);
  persistFxPresets();
  state.fxPresetId = preset.id;
  refreshFxPresetSelect();
  toast(`Saved favorite FX preset “${name}”`, 'ok');
}

function deleteFxPresetFavorite() {
  const id = dom.fxPresetSelect.value || state.fxPresetId;
  if (!id) { toast('Choose a preset first.'); return; }
  if (FACTORY_PRESETS.some((p) => p.id === id)) { toast('Factory presets cannot be deleted.'); return; }
  savedFxPresets = savedFxPresets.filter((p) => p.id !== id);
  persistFxPresets();
  state.fxPresetId = '';
  refreshFxPresetSelect();
  toast('Deleted saved preset');
}

function clearCurrentTargetFx() {
  pushHistory();
  const target = state.activeTarget;
  for (const id of EFFECT_IDS) {
    state.racks[target][id] = 0;
    if (engine.initialized) engine.setRackValue(target, id, 0);
  }
  if (midi) midi.resetContinuous();
  renderFxGrid();
  toast(`Cleared ${TARGET_LABELS[target]} effects`);
}

/* ------------------------------------------------------------------ */
/* BPM / transport / loop UI                                           */
/* ------------------------------------------------------------------ */
function formatBpm(bpm) {
  const b = Number(bpm) || 0;
  if (Math.abs(b - Math.round(b)) < 0.06) return String(Math.round(b));
  return b.toFixed(1);
}
function fmtFine(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  if (Math.abs(s - Math.round(s)) < 0.05) return `${m}:${String(Math.round(s)).padStart(2, '0')}`;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}
function formatBeats(beats) {
  const b = Number(beats);
  if (!Number.isFinite(b)) return '';
  const map = [[0.03125, '1/32'], [0.0625, '1/16'], [0.125, '1/8'], [0.25, '1/4'], [0.5, '1/2'], [0.75, '3/4'], [1.5, '1.5']];
  for (const [v, label] of map) if (Math.abs(b - v) < 0.015) return label;
  if (Math.abs(b - Math.round(b)) < 0.04) return String(Math.round(b));
  return b.toFixed(1);
}

function updateQualityNote() {
  if (!dom.stemQualityNote) return;
  const type = state.currentTrack?.sourceType || 'none';
  let base;
  if (type === 'demo') base = 'Original synthesized demo stems — every remix feature is live.';
  else if (type === 'ai') base = 'Neural 4-stem separation from your local Demucs server (htdemucs). Quality depends on the mix.';
  else if (type === 'instant') base = 'Instant DSP stems: a fast heuristic split using center, band and transient cues. Expect bleed; use the local Demucs server for studio-grade isolation.';
  else base = 'Load audio from Music to start remixing.';
  if (engine.initialized) {
    base += engine.keyLockActive
      ? ' Key lock is active (AudioWorklet pitch shifter): tempo and pitch work independently.'
      : ' AudioWorklet is unavailable, so tempo and pitch are turntable-linked.';
  }
  dom.stemQualityNote.textContent = base;
}

function refreshBpmUI() {
  if (!dom.bpmDisplay) return;
  const eff = engine.initialized ? engine.getEffectiveBpm() : state.bpm;
  const label = formatBpm(eff);
  dom.bpmDisplay.textContent = label;
  dom.keyBadge.textContent = `${label} BPM`;
  dom.tempoOut.textContent = `${state.tempoPercent - 100 >= 0 ? '+' : ''}${Math.round(state.tempoPercent - 100)}%`;
  dom.pitchOut.textContent = `${state.pitchSemitones > 0 ? '+' : ''}${Math.round(state.pitchSemitones)} st`;
  dom.tempoSlider.value = String(state.tempoPercent);
  dom.pitchSlider.value = String(state.pitchSemitones);
  updateQualityNote();
  state.waveDirty = true;
  updateLoopSummary();
  syncIosNowPlaying();
}

function refreshTransportUI() {
  if (!dom.btnPlay) return;
  const playing = engine.playing;
  dom.btnPlay.classList.toggle('playing', playing);
  dom.playLabel.textContent = playing ? 'Pause' : 'Play';
  dom.btnPlay.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  dom.btnPlay.disabled = !engine.loaded || !engine.initialized;
  dom.btnRestart.disabled = !engine.loaded || !engine.initialized;
  dom.timeDuration.textContent = fmtTime(engine.duration || 0);
  if (!engine.loaded) {
    dom.timeCurrent.textContent = '0:00';
    if (dom.trackDot) dom.trackDot.classList.remove('busy');
  }
  refreshQuickModes();
  updateLoopUI();
  syncIosNowPlaying();
}

function refreshTrackUI() {
  const tr = state.currentTrack;
  const name = tr?.name || 'No track loaded';
  const type = tr?.sourceType || 'none';
  dom.trackTitle.textContent = name;
  dom.deckTitle.textContent = name;
  dom.trackBadge.className = 'badge';
  if (!tr) {
    dom.trackBadge.textContent = 'DEMO';
  } else if (type === 'demo') {
    dom.trackBadge.textContent = 'DEMO'; dom.trackBadge.classList.add('demo');
  } else if (type === 'ai') {
    dom.trackBadge.textContent = 'NEURAL'; dom.trackBadge.classList.add('ai');
  } else {
    dom.trackBadge.textContent = 'LOCAL'; dom.trackBadge.classList.add('instant');
  }
  dom.waveEmpty.hidden = Boolean(engine.loaded);
  dom.trackDot.classList.remove('busy');
  if (!tr || type === 'demo') {
    dom.stemSourceBadge.textContent = 'ORIGINAL STEMS';
    dom.stemSourceBadge.className = 'badge strong';
  } else if (type === 'ai') {
    dom.stemSourceBadge.textContent = 'NEURAL STEMS';
    dom.stemSourceBadge.className = 'badge strong ai';
  } else {
    dom.stemSourceBadge.textContent = 'INSTANT DSP STEMS';
    dom.stemSourceBadge.className = 'badge strong instant';
  }
  updateQualityNote();
  syncIosNowPlaying();
}

function updateLoopSummary() {
  if (!dom.loopSummary) return;
  const loop = engine.initialized ? engine.getLoop() : null;
  if (loop && loop.end > loop.start + 0.01) {
    const beats = (loop.end - loop.start) / (60 / Math.max(40, engine.bpm));
    dom.loopSummary.textContent = `LOOP ${formatBeats(beats)} ${Math.abs(beats - 1) < 0.04 ? 'BEAT' : 'BEATS'} · ${fmtFine(loop.start)}–${fmtFine(loop.end)}`;
    dom.loopSummary.classList.add('on');
    dom.waveLoopLabel.hidden = false;
    dom.waveLoopLabel.textContent = `LOOP ${formatBeats(beats)} ${Math.abs(beats - 1) < 0.04 ? 'BEAT' : 'BEATS'}`;
  } else if (state.loopIn != null) {
    dom.loopSummary.textContent = `LOOP IN ${fmtFine(state.loopIn)} · SET OUT`;
    dom.loopSummary.classList.remove('on');
    dom.waveLoopLabel.hidden = true;
  } else {
    dom.loopSummary.textContent = 'NO LOOP';
    dom.loopSummary.classList.remove('on');
    dom.waveLoopLabel.hidden = true;
  }
}

function updateLoopUI() {
  const loop = engine.initialized ? engine.getLoop() : null;
  if (!loop) state.activeLoopPad = null;
  dom.btnLoop.classList.toggle('active', Boolean(loop));
  dom.btnLoopDrag.classList.toggle('active', state.loopEditMode);
  dom.waveWrap.classList.toggle('selecting', state.loopEditMode);
  if (dom.btnLoopIn) dom.btnLoopIn.classList.toggle('active', state.loopIn != null);
  if (dom.btnLoopOut) dom.btnLoopOut.classList.toggle('active', state.loopOut != null);
  updateLoopSummary();
  refreshPadStates();
}

function refreshPadStates() {
  if (!dom.padGrid) return;
  const bank = state.activeBank;
  for (const btn of dom.padGrid.querySelectorAll('.pad-btn')) {
    const index = Number(btn.dataset.index);
    const action = btn.dataset.action;
    const isHeld = btn.classList.contains('held');
    if (bank === 'loops') btn.classList.toggle('active', state.activeLoopPad === index && Boolean(engine.getLoop()));
    else if (bank === 'live') {
      if (action === 'reverse') btn.classList.toggle('active', engine.reverse);
      else if (action === 'vocalIso') btn.classList.toggle('active', state.isoMode === 'vocal');
      else if (action === 'instrumental') btn.classList.toggle('active', state.isoMode === 'instrumental');
      else btn.classList.toggle('active', isHeld);
    } else if (bank === 'samples') {
      btn.classList.toggle('capture-mode', state.sampleCaptureMode);
      btn.classList.toggle('active', false);
    } else {
      btn.classList.toggle('active', false);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Loop controls                                                       */
/* ------------------------------------------------------------------ */
function loopSnapBeats() {
  return state.quantize > 0 ? Math.min(state.quantize, 0.25) : 0;
}

function snapTime(t, stepBeats, mode = 'round') {
  const clamped = clamp(t, 0, state.duration || engine.duration || 0);
  if (!(stepBeats > 0)) return clamped;
  const beatDur = 60 / Math.max(40, state.bpm || engine.bpm || 100);
  const step = stepBeats * beatDur;
  const offset = engine.beatOffset || 0;
  const x = (clamped - offset) / step;
  const k = mode === 'floor' ? Math.floor(x) : mode === 'ceil' ? Math.ceil(x) : Math.round(x);
  return clamp(offset + k * step, 0, state.duration || engine.duration || 0);
}

function setLoopInAtPlayhead() {
  if (!engine.loaded) { toast('Load a track first.'); return; }
  const pos = engine.getSourcePos();
  const t = snapTime(pos, loopSnapBeats(), 'round');
  state.loopIn = t;
  if (state.loopOut != null && state.loopOut <= t + 0.06) state.loopOut = null;
  if (state.loopOut != null) {
    engine.activateLoopRegion(t, state.loopOut, { quantizeBeats: state.quantize }).catch((err) => toast(err.message, 'error'));
    state.activeLoopPad = null;
    toast(`Loop region armed: ${fmtFine(t)}–${fmtFine(state.loopOut)}`, 'ok');
  } else {
    toast(`Loop In set at ${fmtTime(t)}. Set Loop Out next.`, 'ok');
  }
  updateLoopUI();
}

function setLoopOutAtPlayhead() {
  if (!engine.loaded) { toast('Load a track first.'); return; }
  if (state.loopIn == null) { toast('Set Loop In first.'); return; }
  const pos = engine.getSourcePos();
  const t = snapTime(pos, loopSnapBeats(), 'round');
  if (t <= state.loopIn + 0.06) { toast('Loop Out must be after Loop In.', 'error'); return; }
  state.loopOut = t;
  engine.activateLoopRegion(state.loopIn, t, { quantizeBeats: state.quantize }).catch((err) => toast(err.message, 'error'));
  state.activeLoopPad = null;
  toast(`Loop region armed: ${fmtFine(state.loopIn)}–${fmtFine(t)}`, 'ok');
  updateLoopUI();
}

async function toggleLoopButton() {
  if (!engine.loaded) { toast('Load a track first.'); return; }
  if (engine.getLoop()) { engine.clearLoop(); state.activeLoopPad = null; updateLoopUI(); return; }
  if (state.loopIn != null && state.loopOut != null && state.loopOut > state.loopIn + 0.06) {
    state.activeLoopPad = null;
    try { await engine.activateLoopRegion(state.loopIn, state.loopOut, { quantizeBeats: state.quantize, playIfPaused: false }); }
    catch (err) { toast(err.message, 'error'); }
    updateLoopUI();
  } else {
    toast('Choose a loop pad, or drag a region on the waveform with Select.');
  }
}

function clearLoopMarkers() {
  state.loopIn = null;
  state.loopOut = null;
  state.loopEditMode = false;
  state.activeLoopPad = null;
  if (engine.loaded) engine.clearLoop();
  updateLoopUI();
}

function cancelWaveDrag() {
  waveState.dragStart = null;
  waveState.dragCurrent = null;
  waveState.scrub = null;
}

function toggleLoopSelectMode() {
  if (!engine.loaded) { toast('Load a track first.'); return; }
  state.loopEditMode = !state.loopEditMode;
  waveState.dragStart = null;
  waveState.dragCurrent = null;
  updateLoopUI();
  if (state.loopEditMode) toast('Drag on the waveform to choose a loop region. It snaps to 1/4 beat when Quantize is on.');
}

/* ------------------------------------------------------------------ */
/* Pads                                                                */
/* ------------------------------------------------------------------ */
function padActionsForBank(bank, index) {
  if (bank === 'loops') return LOOP_ACTIONS;
  if (bank === 'live') return LIVE_ACTIONS;
  if (bank === 'cues') return [{ action: `cue:${index}`, label: `Cue ${index + 1}`, sub: 'CUE' }];
  return [{ action: `sample:${index}`, label: `Sample ${index + 1}`, sub: 'SAMPLE' }];
}

function padSubFor(bank, index, cfg) {
  if (bank === 'cues') return state.cues[index] != null ? fmtFine(state.cues[index]) : 'EMPTY';
  if (bank === 'samples') return state.samples[index] ? (state.sampleCaptureMode ? 'CAPTURE' : 'READY') : (state.sampleCaptureMode ? 'CAPTURE HERE' : 'EMPTY');
  return ACTION_BY_ID[cfg.action]?.sub || cfg.sub || '';
}

function renderPads() {
  if (!dom.padGrid) return;
  const bank = state.activeBank;
  state.padConfigs = state.padConfigs || defaultPadConfigs();
  const configs = state.padConfigs[bank] || [];
  dom.padGrid.innerHTML = '';
  dom.padBankTitle.textContent = BANK_TITLES[bank] || 'Pads';
  dom.padFootText.textContent = BANK_FOOT[bank] || '';
  dom.btnSampleCapture.hidden = bank !== 'samples';
  dom.btnSampleCapture.textContent = state.sampleCaptureMode ? 'Tap a Pad to Capture' : 'Capture 1 Beat';
  dom.btnSampleCapture.classList.toggle('active', state.sampleCaptureMode);
  for (const btn of dom.padBanks.querySelectorAll('.pad-bank-btn')) {
    btn.classList.toggle('active', btn.dataset.bank === bank);
  }
  for (let i = 0; i < 8; i++) {
    const cfg = configs[i] || { action: `cue:${i}`, label: `Pad ${i + 1}`, sub: '' };
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pad-btn';
    button.dataset.index = String(i);
    button.dataset.action = cfg.action;
    button.style.setProperty('--pad-color', PAD_PALETTES[bank][i % 8]);
    const label = document.createElement('span');
    label.className = 'pad-label';
    label.textContent = cfg.label || `Pad ${i + 1}`;
    const sub = document.createElement('span');
    sub.className = 'pad-sub';
    sub.textContent = padSubFor(bank, i, cfg);
    button.appendChild(label);
    button.appendChild(sub);
    if ((bank === 'cues' && state.cues[i] == null) || (bank === 'samples' && !state.samples[i])) {
      button.classList.add('empty');
      if (bank === 'samples' && state.sampleCaptureMode) button.classList.remove('empty');
    }
    bindPadEvents(button, bank, i, cfg);
    dom.padGrid.appendChild(button);
  }
  refreshPadStates();
}

function bindPadEvents(btn, bank, index, cfg) {
  let longTimer = 0;
  let longFired = false;

  const clearLong = () => { if (longTimer) { clearTimeout(longTimer); longTimer = 0; } };

  btn.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (state.padEditMode) {
      e.preventDefault();
      openPadEditor(bank, index);
      return;
    }
    try { btn.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    e.preventDefault();

    if (bank === 'cues') {
      longFired = false;
      btn.classList.add('held');
      clearLong();
      longTimer = setTimeout(() => {
        longTimer = 0;
        longFired = true;
        setCueAtPlayhead(index);
        btn.classList.remove('held');
      }, 460);
      return;
    }

    if (bank === 'samples') {
      if (state.sampleCaptureMode) {
        captureSampleToPad(index);
        return;
      }
      if (!state.samples[index]) { toast(`Sample ${index + 1} is empty. Tap Capture 1 Beat, then this pad.`); return; }
      btn.classList.add('held');
      engine.triggerSample(state.samples[index], { quantize: state.quantize, gain: 0.92 })
        .then(() => { setTimeout(() => btn.classList.remove('held'), 90); })
        .catch((err) => { btn.classList.remove('held'); toast(err.message, 'error'); });
      return;
    }

    if (bank === 'loops') {
      const parsed = parseLoopAction(cfg.action);
      if (parsed.type === 'region') {
        if (state.loopIn != null && state.loopOut != null && state.loopOut > state.loopIn + 0.06) {
          state.activeLoopPad = index;
          engine.activateLoopRegion(state.loopIn, state.loopOut, { quantizeBeats: state.quantize, playIfPaused: false })
            .then(() => { state.activeLoopPad = index; updateLoopUI(); })
            .catch((err) => { state.activeLoopPad = null; toast(err.message, 'error'); })
            .finally(() => updateLoopUI());
        } else {
          toast('No custom region. Use Select on the waveform, or Loop In / Loop Out in Advanced mode.');
        }
        return;
      }
      if (state.activeLoopPad === index && engine.getLoop()) {
        engine.clearLoop();
        state.activeLoopPad = null;
        updateLoopUI();
        return;
      }
      state.activeLoopPad = index;
      engine.startLoopBeats(parsed.beats, { hold: false })
        .then(() => { state.activeLoopPad = index; updateLoopUI(); refreshPadStates(); })
        .catch((err) => { state.activeLoopPad = null; toast(err.message, 'error'); })
        .finally(() => updateLoopUI());
      return;
    }

    // Live performance bank
    const action = cfg.action;
    if (action === 'reverse') {
      engine.toggleReverse()
        .then(() => { refreshQuickModes(); refreshPadStates(); })
        .catch((err) => toast(err.message, 'error', 4000));
      return;
    }
    if (action === 'vocalIso') { if (engine.loaded) toggleIso('vocal'); else toast('Load a track first.'); return; }
    if (action === 'instrumental') { if (engine.loaded) toggleIso('instrumental'); else toast('Load a track first.'); return; }
    if (action === 'brake') {
      if (!engine.loaded) { toast('Load a track first.'); return; }
      btn.classList.add('held');
      engine.setBrake(0.55);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        btn.classList.remove('held');
        engine.setBrake(1);
        btn.removeEventListener('pointerup', release);
        btn.removeEventListener('pointercancel', release);
        btn.removeEventListener('lostpointercapture', release);
      };
      btn.addEventListener('pointerup', release);
      btn.addEventListener('pointercancel', release);
      btn.addEventListener('lostpointercapture', release);
      return;
    }
    if (action.startsWith('hold:')) {
      if (!engine.loaded) { toast('Load a track first.'); return; }
      const beats = Number(action.split(':')[1]);
      btn.classList.add('held');
      engine.startLoopBeats(beats, { hold: true })
        .then(() => refreshPadStates())
        .catch((err) => { btn.classList.remove('held'); toast(err.message, 'error'); });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        btn.classList.remove('held');
        engine.exitHoldLoop();
        refreshPadStates();
        btn.removeEventListener('pointerup', release);
        btn.removeEventListener('pointercancel', release);
        btn.removeEventListener('lostpointercapture', release);
      };
      btn.addEventListener('pointerup', release);
      btn.addEventListener('pointercancel', release);
      btn.addEventListener('lostpointercapture', release);
    }
  });

  btn.addEventListener('pointerup', (e) => {
    if (bank === 'cues') {
      clearLong();
      btn.classList.remove('held');
      if (!longFired) triggerCue(index);
    }
  });
  btn.addEventListener('pointercancel', () => {
    if (bank === 'cues') { clearLong(); btn.classList.remove('held'); longFired = false; }
  });
  btn.addEventListener('lostpointercapture', () => {
    if (bank === 'cues') { clearLong(); btn.classList.remove('held'); }
  });
}

function parseLoopAction(action) {
  if (action === 'loopRegion') return { type: 'region', beats: 0 };
  if (action.startsWith('loop:')) return { type: 'loop', beats: Number(action.split(':')[1]) || 1 };
  return { type: 'none', beats: 0 };
}

async function triggerCue(index) {
  if (!engine.loaded) { toast('Load a track first.'); return; }
  const cue = state.cues[index];
  if (cue == null) { toast(`Cue ${index + 1} is empty. Press and hold the pad to set it.`); return; }
  state.activeLoopPad = null;
  try { await engine.triggerCue(cue, { quantize: state.quantize }); updateLoopUI(); }
  catch (err) { toast(err.message, 'error'); }
}

function setCueAtPlayhead(index) {
  if (!engine.loaded) { toast('Load a track first.'); return; }
  const pos = engine.getSourcePos();
  const snapped = state.quantize > 0 ? snapTime(pos, Math.min(state.quantize, 0.25), 'round') : pos;
  state.cues[index] = clamp(snapped, 0, engine.duration);
  toast(`Cue ${index + 1} set at ${fmtFine(state.cues[index])}. Tap to jump.`, 'ok');
  if (state.activeBank === 'cues') renderPads();
}

async function captureSampleToPad(index) {
  if (!engine.loaded) { toast('Load a track first.'); return; }
  try {
    const buffer = engine.captureSample(1);
    if (!buffer) { toast('Could not capture a full beat here.', 'error'); return; }
    state.samples[index] = buffer;
    state.sampleCaptureMode = false;
    dom.btnSampleCapture.classList.remove('active');
    dom.btnSampleCapture.textContent = 'Capture 1 Beat';
    renderPads();
    toast(`Captured 1 beat to Sample ${index + 1}. Tap it to trigger.`, 'ok');
  } catch (err) { toast(err.message || 'Sample capture failed.', 'error'); }
}

function toggleSampleCaptureMode() {
  if (!engine.loaded) { toast('Load a track first.'); return; }
  state.sampleCaptureMode = !state.sampleCaptureMode;
  renderPads();
  if (state.sampleCaptureMode) toast('Now tap a sample pad to store the next 1-beat slice.');
}

function openPadEditor(bank, index) {
  state.padEditContext = { bank, index };
  const cfg = state.padConfigs[bank][index];
  dom.padEditHeading.textContent = `Edit ${BANK_TITLES[bank]} pad ${index + 1}`;
  dom.padLabelInput.value = cfg.label || '';
  dom.padActionSelect.innerHTML = '';
  for (const opt of padActionsForBank(bank, index)) {
    const o = document.createElement('option');
    o.value = opt.action;
    o.textContent = opt.label;
    if (opt.action === cfg.action) o.selected = true;
    dom.padActionSelect.appendChild(o);
  }
  dom.padActionSelect.disabled = bank === 'cues' || bank === 'samples';
  dom.padEditHelp.textContent = bank === 'cues' || bank === 'samples'
    ? 'Only the label is customizable for this bank; its slot stays fixed.'
    : 'Custom labels and actions are saved on this device. Pick a loop or performance action from the list.';
  dom.padEditDialog.showModal();
}

function savePadEditor() {
  const ctx = state.padEditContext;
  if (!ctx) return;
  const bank = ctx.bank, index = ctx.index;
  const label = dom.padLabelInput.value.trim().slice(0, 18);
  if (!label) { toast('Enter a pad label.'); dom.padLabelInput.focus(); return; }
  const cfg = state.padConfigs[bank][index];
  if (bank === 'loops' || bank === 'live') {
    const action = dom.padActionSelect.value;
    if (!ACTION_BY_ID[action]) { toast('Choose a valid action.'); return; }
    cfg.action = action;
    cfg.sub = ACTION_BY_ID[action].sub;
  }
  cfg.label = label;
  state.padEditContext = null;
  state.padEditMode = false;
  dom.btnPadEdit.classList.remove('active');
  savePadConfigs();
  renderPads();
  dom.padEditDialog.close();
  toast('Pad saved.', 'ok');
}

function closePadEditor() {
  state.padEditContext = null;
  state.padEditMode = false;
  if (dom.btnPadEdit) dom.btnPadEdit.classList.remove('active');
  if (dom.padEditDialog?.open) dom.padEditDialog.close();
}

/* ------------------------------------------------------------------ */
/* Waveform + meters                                                   */
/* ------------------------------------------------------------------ */
function computePeaks(stems, cols = 900) {
  const peaks = {};
  for (const key of STEM_KEYS) {
    const buf = stems[key];
    const dataL = buf.getChannelData(0);
    const dataR = buf.getChannelData(Math.min(1, buf.numberOfChannels - 1));
    const len = dataL.length;
    const arr = new Float32Array(cols);
    for (let col = 0; col < cols; col++) {
      const a = Math.floor((col * len) / cols);
      const b = Math.min(len - 1, Math.floor(((col + 1) * len) / cols));
      const span = Math.max(1, b - a);
      const step = Math.max(1, Math.floor(span / 96));
      let p = 0;
      for (let i = a; i <= b; i += step) {
        const l = Math.abs(dataL[i]);
        const r = Math.abs(dataR[i]);
        if (l > p) p = l;
        if (r > p) p = r;
      }
      arr[col] = p;
    }
    peaks[key] = arr;
  }
  return { peaks, cols };
}

function resizeWaveform() {
  if (!waveState.wrap) return;
  const rect = waveState.wrap.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(rect.width), h = Math.round(rect.height);
  const pxW = Math.round(w * dpr), pxH = Math.round(h * dpr);
  if (waveState.canvas.width !== pxW || waveState.canvas.height !== pxH) {
    waveState.canvas.width = pxW;
    waveState.canvas.height = pxH;
    waveState.staticCanvas.width = pxW;
    waveState.staticCanvas.height = pxH;
  }
  waveState.w = w; waveState.h = h; waveState.dpr = dpr;
  waveState.dirty = true;
}

function drawStaticWaveform() {
  const sctx = waveState.staticCtx;
  if (!sctx) return;
  const W = waveState.w, H = waveState.h, dpr = waveState.dpr;
  sctx.setTransform(1, 0, 0, 1, 0, 0);
  sctx.clearRect(0, 0, waveState.staticCanvas.width, waveState.staticCanvas.height);
  sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (!engine.loaded || !state.wavePeaks || !waveState.w || !waveState.h) return;
  const dur = engine.duration || 1;
  const cy = H / 2;
  // Beat grid
  const beatDur = 60 / Math.max(40, engine.bpm);
  const offset = engine.beatOffset || 0;
  const firstBeat = Math.floor((0 - offset) / beatDur) - 1;
  const lastBeat = Math.ceil((dur - offset) / beatDur) + 1;
  const pxPerBeat = (beatDur / dur) * W;
  const drawEvery = pxPerBeat < 4 ? 4 : 1;
  for (let n = firstBeat; n <= lastBeat; n++) {
    if (((n % drawEvery) + drawEvery) % drawEvery !== 0) continue;
    const x = ((offset + n * beatDur) / dur) * W;
    if (x < -1 || x > W + 1) continue;
    const major = ((n % 4) + 4) % 4 === 0;
    sctx.fillStyle = major ? 'rgba(255,255,255,0.105)' : 'rgba(255,255,255,0.05)';
    sctx.fillRect(x, 0, 1, H);
  }
  sctx.fillStyle = 'rgba(255,255,255,0.06)';
  sctx.fillRect(0, cy - 0.5, W, 1);

  const order = ['other', 'bass', 'drums', 'vocals'];
  sctx.globalCompositeOperation = 'lighter';
  for (const key of order) {
    const arr = state.wavePeaks.peaks[key];
    if (!arr) continue;
    const meta = STEM_META[key];
    const eff = effectiveStemGain(key);
    const muted = eff <= 0.0001;
    const fade = muted ? 0.22 : 0.58;
    const shape = muted ? Math.max(0.16, state.stems[key].fader * 0.4) : eff;
    sctx.fillStyle = meta.color;
    sctx.globalAlpha = fade;
    const barW = Math.max(1, (W / state.wavePeaks.cols) * 0.9);
    for (let col = 0; col < state.wavePeaks.cols; col++) {
      const p = arr[col];
      if (p < 0.004) continue;
      const amp = p * Math.min(1, shape) * H * 0.46;
      if (amp < 0.45) continue;
      const x = (col / state.wavePeaks.cols) * W;
      sctx.fillRect(x, cy - amp, barW, amp * 2);
    }
  }
  sctx.globalAlpha = 1;
  sctx.globalCompositeOperation = 'source-over';
}

function drawWaveformDynamic() {
  const ctx = waveState.ctx;
  if (!ctx) return;
  const W = waveState.w, H = waveState.h, dpr = waveState.dpr;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, waveState.canvas.width, waveState.canvas.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (!engine.loaded) return;
  ctx.drawImage(waveState.staticCanvas, 0, 0, W, H);
  const dur = engine.duration || 1;

  const drawRegion = (start, end, strong) => {
    const x1 = clamp(start / dur, 0, 1) * W;
    const x2 = clamp(end / dur, 0, 1) * W;
    const left = Math.min(x1, x2), right = Math.max(x1, x2);
    ctx.fillStyle = strong ? 'rgba(57,213,242,0.17)' : 'rgba(57,213,242,0.1)';
    ctx.fillRect(left, 0, Math.max(1, right - left), H);
    ctx.fillStyle = strong ? 'rgba(57,213,242,0.95)' : 'rgba(57,213,242,0.65)';
    ctx.fillRect(left, 0, 1.5, H);
    ctx.fillRect(right - 1.5, 0, 1.5, H);
    if (strong) {
      ctx.fillStyle = 'rgba(57,213,242,0.9)';
      ctx.fillRect(left - 2, H / 2 - 13, 4, 26);
      ctx.fillRect(right - 2, H / 2 - 13, 4, 26);
    }
  };

  const loop = engine.getLoop();
  if (loop) drawRegion(loop.start, loop.end, true);
  if (waveState.dragStart != null && waveState.dragCurrent != null) {
    const x1 = waveState.dragStart, x2 = waveState.dragCurrent;
    const t1 = clamp(x1 / W, 0, 1) * dur, t2 = clamp(x2 / W, 0, 1) * dur;
    drawRegion(Math.min(t1, t2), Math.max(t1, t2), false);
  }

  const pos = engine.getSourcePos();
  const x = clamp(pos / dur, 0, 1) * W;
  ctx.save();
  ctx.shadowColor = 'rgba(255,255,255,0.55)';
  ctx.shadowBlur = 8;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(x - 0.75, 0, 1.5, H);
  ctx.restore();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x, 7); ctx.closePath(); ctx.fill();
}

function updateMeterElements(meters) {
  const setMeter = (fill, peakEl, level, key) => {
    if (!fill) return;
    fill.style.height = `${clamp(level, 0, 1) * 100}%`;
    if (!peakEl) return;
    const incoming = meters.stems[key]?.peakLevel ?? meters.master?.peakLevel ?? 0;
    if (incoming >= meterPeaks[key]) meterPeaks[key] = incoming;
    else meterPeaks[key] = Math.max(0, meterPeaks[key] - 0.0035);
    peakEl.style.bottom = `${clamp(meterPeaks[key], 0, 1) * 100}%`;
  };
  for (const key of STEM_KEYS) {
    const meter = dom.channelStrips.querySelector(`.meter[data-meter="stem:${key}"]`);
    if (meter) setMeter(meter.querySelector('.meter-fill'), meter.querySelector('.meter-peak'), meters.stems[key]?.level ?? 0, key);
  }
  const masterMeter = dom.masterMeter;
  if (masterMeter) setMeter(masterMeter.querySelector('.meter-fill'), masterMeter.querySelector('.meter-peak'), meters.master?.level ?? 0, 'master');
  if (dom.limiterState) {
    const active = Boolean(meters.limiterActive);
    dom.limiterState.textContent = active ? 'LIMITING' : 'AUTO LIMIT ON';
    dom.limiterState.classList.toggle('active', active);
  }
}

function updateTimeLabels() {
  if (!engine.loaded) return;
  const pos = engine.getSourcePos();
  const sec = Math.floor(pos);
  if (sec !== lastTimeSecond) {
    lastTimeSecond = sec;
    dom.timeCurrent.textContent = fmtTime(pos);
  }
  dom.timeDuration.textContent = fmtTime(engine.duration);
}

function frame(ts) {
  requestAnimationFrame(frame);
  if (!state.launched || !engine.initialized) return;
  try { engine.poll(); } catch (err) { console.error(err); }
  if (!waveState.w) resizeWaveform();
  if (state.waveDirty) { drawStaticWaveform(); state.waveDirty = false; }
  if (state.wavePeaks) drawWaveformDynamic();
  if (ts - lastMeterTs > 32) {
    lastMeterTs = ts;
    try { updateMeterElements(engine.getMeters()); } catch (err) { console.error(err); }
  }
  updateTimeLabels();
  updateRecordTick();
  updateSpotifyProgress(ts);
  if (ts - lastNowPlayingSync > 900) {
    lastNowPlayingSync = ts;
    syncIosNowPlaying();
  }
  if (midi && ts - lastMidiFeedbackTs > 80) {
    lastMidiFeedbackTs = ts;
    try {
      midi.syncTransport(getMidiTransportInfo());
      midi.refreshFeedback();
    } catch (err) { console.warn('MIDI feedback poll', err); }
  }
}

/* ------------------------------------------------------------------ */
/* Waveform input                                                      */
/* ------------------------------------------------------------------ */
function waveXToTime(clientX) {
  const rect = waveState.wrap.getBoundingClientRect();
  const x = clamp(clientX - rect.left, 0, rect.width);
  return { x, t: (x / Math.max(1, rect.width)) * (engine.duration || 0) };
}

function onWavePointerDown(e) {
  if (!engine.loaded || !engine.initialized) return;
  if (e.button !== undefined && e.button !== 0) return;
  try { waveState.canvas.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  e.preventDefault();
  const { x, t } = waveXToTime(e.clientX);
  if (state.loopEditMode) {
    waveState.dragStart = x;
    waveState.dragCurrent = x;
    return;
  }
  waveState.scrub = { pointerId: e.pointerId, wasPlaying: engine.playing };
  if (engine.playing) engine.pause();
  engine.seek(t);
  refreshTransportUI();
}

function onWavePointerMove(e) {
  if (!engine.loaded) return;
  if (state.loopEditMode && waveState.dragStart != null) {
    const { x } = waveXToTime(e.clientX);
    waveState.dragCurrent = x;
    e.preventDefault();
    return;
  }
  if (waveState.scrub && e.pointerId === waveState.scrub.pointerId) {
    const { t } = waveXToTime(e.clientX);
    engine.seek(t);
    e.preventDefault();
  }
}

function onWavePointerEnd(e) {
  try { waveState.canvas.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  if (state.loopEditMode && waveState.dragStart != null) {
    const { x, t } = waveXToTime(e.clientX);
    waveState.dragCurrent = x;
    let a = waveState.dragStart, b = x;
    if (Math.abs(b - a) < 4) {
      waveState.dragStart = null; waveState.dragCurrent = null;
      toast('Drag a wider region on the waveform.');
      return;
    }
    const dur = engine.duration || 1;
    let startT = (Math.min(a, b) / Math.max(1, waveState.w)) * dur;
    let endT = (Math.max(a, b) / Math.max(1, waveState.w)) * dur;
    const step = loopSnapBeats();
    startT = snapTime(startT, step, 'floor');
    endT = snapTime(endT, step, 'ceil');
    if (endT <= startT + 0.06) endT = Math.min(dur, startT + Math.max(0.1, step ? step * (60 / engine.bpm) : 0.1));
    waveState.dragStart = null; waveState.dragCurrent = null;
    state.loopIn = startT; state.loopOut = endT; state.activeLoopPad = null; state.loopEditMode = false;
    engine.activateLoopRegion(startT, endT, { quantizeBeats: state.quantize, playIfPaused: false })
      .catch((err) => toast(err.message, 'error'))
      .finally(() => updateLoopUI());
    updateLoopUI();
    toast(`Custom loop: ${fmtFine(startT)}–${fmtFine(endT)}`, 'ok');
    return;
  }
  if (waveState.scrub && e.pointerId === waveState.scrub.pointerId) {
    const resume = waveState.scrub.wasPlaying;
    waveState.scrub = null;
    if (resume) engine.play().catch((err) => toast(err.message, 'error'));
    refreshTransportUI();
  }
}


/* ------------------------------------------------------------------ */
/* Processing overlay                                                  */
/* ------------------------------------------------------------------ */
function showProcessing(kicker, title, detail, percent = 0, note = '') {
  dom.processingOverlay.classList.remove('hidden');
  setProcessing({ kicker, title, detail, percent, note });
}

function setProcessing(update = {}) {
  if (!dom.processingOverlay) return;
  if (update.kicker !== undefined) dom.procKicker.textContent = update.kicker;
  if (update.title !== undefined) dom.procTitle.textContent = update.title;
  if (update.detail !== undefined) dom.procDetail.textContent = update.detail;
  if (update.note !== undefined) dom.procNote.textContent = update.note;
  if (update.percent !== undefined) {
    const p = clamp(Number(update.percent) || 0, 0, 100);
    dom.procBar.style.width = `${p}%`;
    dom.procPercent.textContent = `${Math.round(p)}%`;
  }
}

function hideProcessing() {
  dom.processingOverlay.classList.add('hidden');
}

function analyzeGrid(mixBuffer) {
  try {
    const det = detectBeat(mixBuffer);
    if (det && Number.isFinite(det.bpm) && det.bpm >= 50 && det.bpm <= 220) {
      return { bpm: clamp(det.bpm, 40, 240), beatOffset: Number.isFinite(det.offset) ? det.offset : 0, confidence: det.confidence || 0 };
    }
  } catch (err) { console.warn('BPM detection failed', err); }
  return { bpm: 120, beatOffset: 0, confidence: 0 };
}

function progressDetail(job) {
  if (!job) return 'Working…';
  if (job.status === 'queued') {
    return job.queue_position != null ? `Waiting for the local GPU queue · position ${job.queue_position + 1}…` : 'Waiting for the local GPU queue…';
  }
  if (job.status === 'processing') {
    return job.progress != null ? `Demucs is separating stems · ${Math.round(job.progress)}%` : 'Demucs is separating stems…';
  }
  if (job.status === 'done') return 'Stems are ready.';
  if (job.status === 'error') return job.error || 'Separation failed on the server.';
  return job.status || 'Working…';
}

async function fetchAndDecodeStems(baseUrl, job, onStage) {
  const stems = {};
  for (let i = 0; i < STEM_KEYS.length; i++) {
    const key = STEM_KEYS[i];
    if (onStage) onStage({ key, index: i, percent: 82 + i * 3 });
    const arr = await downloadStemArrayBuffer(baseUrl, job, key);
    let buffer;
    try { buffer = await decodeAudioArrayBuffer(arr, engine.ctx); }
    catch (err) { throw new Error(`Safari could not decode the ${key} stem from the server.`); }
    stems[key] = buffer;
  }
  return stems;
}

/* ------------------------------------------------------------------ */
/* Offline library                                                     */
/* ------------------------------------------------------------------ */
async function saveFileOffline(file, info = {}) {
  // Read a picked File once into an ArrayBuffer. Besides storing efficiently,
  // this avoids losing access when iOS releases the picker's temporary file.
  let source = file;
  let bytes = info.arrayBuffer || null;
  let hash = info.hash || '';
  if (!bytes && typeof File !== 'undefined' && file instanceof File) {
    try {
      bytes = await file.arrayBuffer();
      if (!hash) hash = await hashBytes(bytes);
    } catch (err) {
      throw new Error(`Could not read “${info.name || file.name || 'the selected file'}” for offline storage. Try importing it again.`);
    }
  } else if (!hash) {
    hash = await hashBlob(file);
  }
  const size = bytes ? bytes.byteLength : (source.size || 0);
  const type = source.type || file.type || '';
  const id = makeOfflineTrackId(hash, size);
  const existing = loadLibraryMeta().find((t) => t.id === id);
  const name = info.name || existing?.name || titleFromFilename(file.name || 'Untitled');
  const record = await addOfflineTrack({
    id, name, size, type, hash,
    addedAt: Date.now(),
    duration: info.duration ?? existing?.duration ?? null,
    bpm: info.bpm ?? existing?.bpm ?? null,
    sourceType: info.sourceType ?? existing?.sourceType ?? null,
    sourceLabel: 'Imported file'
  }, bytes || source);
  refreshOfflineLibrary();
  return record;
}

function refreshOfflineLibrary() {
  renderCacheUI();
  if (!dom.offlineLibrary) return;
  const allItems = loadLibraryMeta();
  const query = state.offlineSearch;
  const searching = Boolean(normalizeSearchQuery(query));
  if (dom.offlineLibrarySearch && dom.offlineLibrarySearch.value !== query) dom.offlineLibrarySearch.value = query;
  const items = searching ? allItems.filter((item) => libraryItemMatchesSearch(item, query)) : allItems;
  dom.offlineCount.textContent = searching
    ? `${items.length} of ${allItems.length} ${allItems.length === 1 ? 'track' : 'tracks'}`
    : `${allItems.length} ${allItems.length === 1 ? 'track' : 'tracks'}`;
  dom.offlineLibrary.innerHTML = '';
  if (!allItems.length) {
    const p = document.createElement('p'); p.className = 'empty-note'; p.textContent = 'No imported tracks yet. Choose audio files to build your offline library.'; dom.offlineLibrary.appendChild(p);
    return;
  }
  if (!items.length) {
    const p = document.createElement('p'); p.className = 'empty-note'; p.textContent = 'No imported tracks match this search.'; dom.offlineLibrary.appendChild(p);
    return;
  }
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'list-item';
    const art = document.createElement('div'); art.className = 'list-art'; art.textContent = 'TRK';
    const main = document.createElement('div'); main.className = 'list-main';
    const strong = document.createElement('strong'); strong.textContent = item.name;
    const meta = document.createElement('span');
    const parts = [fmtBytes(item.size)];
    if (item.duration) parts.push(fmtTime(item.duration));
    if (item.bpm) parts.push(`${formatBpm(item.bpm)} BPM`);
    if (item.sourceType === 'ai') parts.push('NEURAL'); else if (item.sourceType === 'instant') parts.push('INSTANT');
    meta.textContent = parts.join(' · ');
    main.appendChild(strong); main.appendChild(meta);
    const actions = document.createElement('div'); actions.className = 'list-actions';
    const load = document.createElement('button'); load.type = 'button'; load.className = 'mini-btn'; load.textContent = 'Load';
    load.addEventListener('click', () => { loadOfflineTrack(item).catch((err) => { hideProcessing(); toast(err.message, 'error', 5000); }); });
    const del = document.createElement('button'); del.type = 'button'; del.className = 'mini-btn ghost'; del.textContent = 'Delete';
    del.addEventListener('click', async () => {
      const refs = currentCacheReferences({ offlineId: item.id, hash: item.hash || '' });
      const refNote = hasCacheReferences(refs)
        ? ` Still referenced by ${describeCacheReferences(refs)}; saved sessions and projects keep their hash links, but those songs will need this file re-imported.`
        : '';
      if (!window.confirm(`Remove “${item.name}” from the Offline Library? This does not delete your original file or cached server stems.${refNote}`)) return;
      try { await deleteOfflineTrack(item.id); refreshOfflineLibrary(); toast('Removed from Offline Library'); }
      catch (err) { toast(err.message || 'Could not delete that track.', 'error'); }
    });
    actions.appendChild(load); actions.appendChild(del);
    row.appendChild(art); row.appendChild(main); row.appendChild(actions);
    dom.offlineLibrary.appendChild(row);
  }
}

async function loadOfflineTrack(item) {
  if (!engine.initialized) { toast('Tap Launch Studio first.'); return; }
  if (state.recording) { toast('Stop recording before changing songs.'); return; }
  showProcessing('OFFLINE LIBRARY', 'Opening saved track', item.name, 4, 'Fetching source audio from browser storage…');
  try {
    const blob = await getOfflineTrackBlob(item.id);
    if (!blob) throw new Error('The saved audio blob is missing. Re-import the original file.');
    await loadTrackFromBlob(blob, item.name, {
      origin: 'offline', offlineId: item.id, hash: item.hash,
      sourceTypePreferred: item.sourceType || null
    });
  } catch (err) {
    hideProcessing();
    toast(err.message || 'Could not open that track.', 'error', 5000);
  }
}

/* ------------------------------------------------------------------ */
/* AI queue + local server                                             */
/* ------------------------------------------------------------------ */
function trimAiQueue() {
  while (state.aiQueue.length > 16) {
    let idx = state.aiQueue.length - 1;
    for (let i = state.aiQueue.length - 1; i >= 0; i--) {
      if (state.aiQueue[i].status === 'done' || state.aiQueue[i].status === 'error') { idx = i; break; }
    }
    state.aiQueue.splice(idx, 1);
  }
}

function createAiTask(job, name, opts = {}) {
  const task = {
    key: uid('ai'), name: name || 'Untitled track', jobId: job.id, job,
    baseUrl: job._base || state.serverUrl, status: job.status || 'queued',
    progress: Number(job.progress) || 0, error: job.error || '', createdAt: Date.now(), promise: null
  };
  state.aiQueue.unshift(task);
  trimAiQueue();
  renderAiQueue();
  if (opts.autoPoll !== false) {
    task.promise = pollJob(task.baseUrl, task.jobId, {
      intervalMs: opts.intervalMs || 1500,
      onUpdate: (j) => {
        task.job = j; task.status = j.status || task.status; task.progress = Number(j.progress) || 0; task.error = j.error || '';
        renderAiQueue();
      }
    }).then((j) => {
      task.job = j; task.status = j.status || 'done'; task.progress = j.status === 'done' ? 100 : (Number(j.progress) || 0); task.error = j.error || '';
      renderAiQueue();
      if (j.status === 'done' && state.serverOk) refreshServerCache(true);
      return j;
    }).catch((err) => {
      task.status = 'error'; task.error = err.message || 'Separation failed.'; renderAiQueue(); throw err;
    });
    task.promise.catch(() => { /* background tasks may fail after the view changes */ });
  }
  return task;
}

function renderAiQueue() {
  if (!dom.aiQueue) return;
  const tasks = state.aiQueue;
  dom.aiQueue.hidden = tasks.length === 0;
  if (!tasks.length) { dom.aiQueueList.innerHTML = ''; dom.aiQueueCount.textContent = ''; return; }
  const active = tasks.filter((t) => t.status === 'queued' || t.status === 'processing').length;
  const done = tasks.filter((t) => t.status === 'done').length;
  dom.aiQueueCount.textContent = `${active} active · ${done} done`;
  dom.aiQueueList.innerHTML = '';
  for (const task of tasks) {
    const row = document.createElement('div'); row.className = 'list-item compact';
    const main = document.createElement('div'); main.className = 'list-main';
    const strong = document.createElement('strong'); strong.textContent = task.name;
    const sub = document.createElement('span');
    if (task.status === 'processing') sub.textContent = `Separating… ${Math.round(task.progress || 0)}%`;
    else if (task.status === 'queued') sub.textContent = 'Waiting for the local GPU';
    else if (task.status === 'done') sub.textContent = 'Cached on your PC · ready for instant reload';
    else if (task.status === 'error') sub.textContent = task.error || 'Separation failed';
    else sub.textContent = task.status || 'Working…';
    main.appendChild(strong); main.appendChild(sub);
    const chip = document.createElement('span');
    chip.className = `status-chip ${task.status === 'done' ? 'done' : task.status === 'error' ? 'error' : task.status === 'processing' ? 'processing' : 'queued'}`;
    chip.textContent = task.status === 'processing' ? `${Math.round(task.progress || 0)}%` : task.status || 'queued';
    row.appendChild(main); row.appendChild(chip);
    dom.aiQueueList.appendChild(row);
  }
}

async function pollTaskForOverlay(task, onProgress) {
  const job = await pollJob(task.baseUrl, task.jobId, {
    intervalMs: 700,
    onUpdate: (j) => {
      task.job = j; task.status = j.status || task.status; task.progress = Number(j.progress) || 0; task.error = j.error || '';
      renderAiQueue();
      if (onProgress) onProgress(j);
    }
  });
  task.job = job; task.status = job.status || 'done'; task.progress = job.status === 'done' ? 100 : (Number(job.progress) || 0); task.error = job.error || '';
  renderAiQueue();
  if (task.status === 'done' && state.serverOk) refreshServerCache(true);
  if (task.status === 'error') throw new Error(task.error || 'Separation failed on the local server.');
  return job;
}

function updateSplitModeHelp() {
  if (!dom.splitModeHelp) return;
  if (state.splitMode === 'instant') {
    dom.splitModeHelp.textContent = 'Instant split runs on this iPhone in about a second using center, band and transient DSP. It is useful for remixing but is not AI separation; expect bleed between stems.';
  } else if (state.serverOk && state.serverHealth?.demucs_available) {
    dom.splitModeHelp.textContent = `Neural mode is ready: ${state.serverHealth.gpu_name || state.serverHealth.device || 'local GPU'} runs Meta Demucs ${state.serverHealth.model || 'htdemucs'}. Finished stems are cached by file hash, and queued files pre-process in the background.`;
  } else if (!state.serverUrl) {
    dom.splitModeHelp.textContent = 'Neural mode needs the optional local Demucs server. Set its URL above; imports fall back to Instant split until the server is ready.';
  } else {
    dom.splitModeHelp.textContent = 'Server selected, but the local Demucs server is not ready. Imports fall back to Instant split until it is connected.';
  }
}

function updateServerUI(errorMessage = '') {
  if (!dom.serverPill) return;
  const h = state.serverHealth;
  const aiReady = Boolean(state.serverOk && h?.demucs_available);
  if (!state.serverUrl) {
    dom.serverPill.textContent = 'Server off'; dom.serverPill.className = 'status-pill';
  } else if (state.serverOk && aiReady) {
    dom.serverPill.textContent = 'AI ready'; dom.serverPill.className = 'status-pill on';
  } else if (state.serverOk) {
    dom.serverPill.textContent = 'Demucs off'; dom.serverPill.className = 'status-pill warn';
  } else {
    dom.serverPill.textContent = 'Server off'; dom.serverPill.className = 'status-pill warn';
  }
  dom.serverDot.className = 'status-dot';
  if (state.serverOk && aiReady) dom.serverDot.classList.add('on');
  else if (state.serverOk) dom.serverDot.classList.add('busy');
  else if (errorMessage) dom.serverDot.classList.add('error');
  if (state.serverOk && h) {
    dom.serverStatusTitle.textContent = aiReady ? `Connected · ${h.model || 'htdemucs'}` : 'Connected · Demucs unavailable';
    const bits = [];
    if (h.gpu_name) bits.push(h.gpu_name);
    else if (h.device) bits.push(h.device);
    if (h.torch) bits.push(`Torch ${h.torch}`);
    if (h.queue != null) bits.push(`${h.queue} in queue`);
    if (h.ffmpeg) bits.push('FFmpeg ready');
    bits.push(h.demucs_available ? 'Neural stems ready' : (h.error || 'Install Demucs + PyTorch to enable neural stems'));
    dom.serverStatusDetail.textContent = bits.filter(Boolean).join(' · ');
  } else {
    dom.serverStatusTitle.textContent = state.serverUrl ? 'Not connected' : 'Not connected';
    dom.serverStatusDetail.textContent = errorMessage || (state.serverUrl ? 'Tap Refresh status to test the server.' : 'The server is optional. You can remix fully offline without it.');
  }
  dom.btnServerRefresh.disabled = !state.serverUrl;
  dom.btnServerLibrary.disabled = !state.serverOk;
  updateSplitModeHelp();
  updateSettingsDiagnosticsSoon();
}

async function testServer(silent = false, opts = {}) {
  if (!state.serverUrl) { state.serverOk = false; state.serverHealth = null; updateServerUI(); return null; }
  state.serverOk = false;
  dom.serverStatusTitle.textContent = 'Checking server…';
  dom.serverDot.className = 'status-dot busy';
  try {
    const health = await checkHealth(state.serverUrl);
    state.serverHealth = health || {};
    state.serverOk = true;
    updateServerUI();
    if (opts.loadLibrary) await loadServerLibrary();
    else if (state.serverOk) refreshServerCache(true);
    return state.serverHealth;
  } catch (err) {
    state.serverHealth = null; state.serverOk = false;
    state.serverCache = { ...state.serverCache, error: err.message || 'Server offline' };
    renderCacheUI();
    updateServerUI(err.message || 'Could not reach the server.');
    if (!silent) toast(err.message || 'Could not reach the local server.', 'error', 5200);
    return null;
  }
}

function renderServerLibrary(items = state.serverLibrary, error = '') {
  if (!dom.serverLibrary) return;
  state.serverLibraryError = String(error || '');
  const query = state.serverLibrarySearch;
  const searching = Boolean(normalizeSearchQuery(query));
  if (dom.serverLibrarySearch && dom.serverLibrarySearch.value !== query) dom.serverLibrarySearch.value = query;
  const allItems = Array.isArray(items) ? items : [];
  const visibleItems = searching ? allItems.filter((item) => libraryItemMatchesSearch(item, query)) : allItems;
  dom.serverLibrary.innerHTML = '';
  if (!state.serverOk) {
    const p = document.createElement('p'); p.className = 'empty-note'; p.textContent = 'Connect the local server to browse its music folder.'; dom.serverLibrary.appendChild(p); return;
  }
  if (error) {
    const p = document.createElement('p'); p.className = 'empty-note'; p.textContent = error; dom.serverLibrary.appendChild(p); return;
  }
  if (!allItems.length) {
    const p = document.createElement('p'); p.className = 'empty-note'; p.textContent = 'No audio files found. Set PRS_MUSIC_DIR to a folder on your PC and restart the server.'; dom.serverLibrary.appendChild(p); return;
  }
  if (!visibleItems.length) {
    const p = document.createElement('p'); p.className = 'empty-note'; p.textContent = 'No server audio files match this search.'; dom.serverLibrary.appendChild(p); return;
  }
  const aiAvailable = Boolean(state.serverHealth?.demucs_available);
  for (const item of visibleItems) {
    const row = document.createElement('div'); row.className = 'list-item';
    const art = document.createElement('div'); art.className = 'list-art'; art.textContent = 'PC';
    const main = document.createElement('div'); main.className = 'list-main';
    const strong = document.createElement('strong'); strong.textContent = item.name || item.path || 'Track';
    const meta = document.createElement('span'); meta.textContent = [fmtBytes(item.size), item.ext || '', item.modified ? new Date(item.modified * 1000).toLocaleDateString() : ''].filter(Boolean).join(' · ');
    main.appendChild(strong); main.appendChild(meta);
    const actions = document.createElement('div'); actions.className = 'list-actions';
    const load = document.createElement('button'); load.type = 'button'; load.className = 'mini-btn'; load.textContent = 'Load';
    load.addEventListener('click', () => { loadServerLibraryItem(item).catch((err) => { hideProcessing(); toast(err.message, 'error', 5200); }); });
    const pre = document.createElement('button'); pre.type = 'button'; pre.className = 'mini-btn'; pre.textContent = 'Preprocess';
    pre.disabled = !aiAvailable;
    pre.title = aiAvailable ? 'Queue this file for Demucs and cache the stems on your PC' : 'Demucs is not available on the server';
    pre.addEventListener('click', () => { preprocessServerItem(item).catch((err) => toast(err.message, 'error', 5000)); });
    actions.appendChild(load); actions.appendChild(pre);
    row.appendChild(art); row.appendChild(main); row.appendChild(actions);
    dom.serverLibrary.appendChild(row);
  }
}

async function loadServerLibrary() {
  if (!state.serverOk) { renderServerLibrary([], ''); return; }
  dom.serverLibrary.innerHTML = '<p class="empty-note">Loading server library…</p>';
  try {
    const items = await fetchServerLibrary(state.serverUrl);
    state.serverLibrary = items;
    renderServerLibrary(items);
    await refreshServerCache(true);
  } catch (err) {
    state.serverLibrary = [];
    renderServerLibrary([], err.message || 'Could not load the server library.');
    toast(err.message || 'Could not load the server library.', 'error', 5000);
    await refreshServerCache(true);
  }
}

async function preprocessServerItem(item) {
  if (!state.serverUrl || !state.serverOk) { toast('Connect the local server first.', 'error'); return; }
  if (!state.serverHealth?.demucs_available) { toast('Demucs is not available on the server. Check the server console.', 'error'); return; }
  try {
    const job = await submitLibraryPathForSeparation(state.serverUrl, item.path);
    createAiTask(job, titleFromFilename(item.name), { autoPoll: true, intervalMs: 1600 });
    toast(`Queued “${titleFromFilename(item.name)}” for AI preprocessing.`, 'ok');
  } catch (err) { toast(err.message, 'error', 5000); }
}

async function loadServerLibraryItem(item) {
  if (!engine.initialized) { toast('Tap Launch Studio first.'); return; }
  if (state.recording) { toast('Stop recording before changing songs.'); return; }
  if (!state.serverUrl || !state.serverOk) { toast('Connect the local server first.', 'error'); return; }
  showProcessing('SERVER LIBRARY', 'Fetching track from your PC', item.name, 5, 'The file stays on your local network.');
  let blob;
  try { blob = await fetchLibraryTrackBlob(state.serverUrl, item.path); }
  catch (err) { hideProcessing(); toast(err.message || 'Could not fetch that track.', 'error', 5200); return; }
  const useNeural = Boolean(state.serverHealth?.demucs_available && state.splitMode === 'server');
  try {
    if (useNeural) {
      try {
        await loadAudioBlobNeural(blob, item.name, {
          origin: 'server', saveOffline: false, serverPath: item.path, serverDirectPath: item.path, hash: item.hash || null
        });
        return;
      } catch (err) {
        toast(`Neural separation unavailable — using Instant split. ${err.message}`, '', 5200);
      }
    }
    await loadAudioBlobInstant(blob, item.name, { origin: 'server', saveOffline: false, serverPath: item.path, hash: item.hash || null });
  } catch (err) {
    hideProcessing();
    toast(err.message || 'Could not load that server track.', 'error', 5200);
  }
}

/* ------------------------------------------------------------------ */
/* Stem cache (offline audio + server stems)                           */
/* ------------------------------------------------------------------ */
function emptyServerCache() {
  return { items: [], totalBytes: 0, count: 0, cacheDir: '', loaded: false, error: '' };
}

function resetServerCache() {
  state.serverCache = emptyServerCache();
  state.cacheRefreshPromise = null;
  renderCacheUI();
}

function cacheRefContext() {
  return {
    sessions: Array.isArray(sessions) ? sessions : [],
    projectSongs: liveProject?.songs || [],
    currentTrack: state.currentTrack || null
  };
}

function currentCacheReferences(target) {
  return findCacheReferences(target, cacheRefContext());
}

function referencesForCacheTargets(targets) {
  const sessionNames = new Set();
  const songNames = new Set();
  let currentTrack = false;
  for (const target of targets || []) {
    const refs = currentCacheReferences(target);
    for (const name of refs.sessions) sessionNames.add(name);
    for (const name of refs.projectSongs) songNames.add(name);
    if (refs.currentTrack) currentTrack = true;
  }
  return { sessions: Array.from(sessionNames), projectSongs: Array.from(songNames), currentTrack };
}

function aggregateCacheReferences(rows) {
  return referencesForCacheTargets((rows || []).map(cacheTargetFromRow));
}

function cacheRows() {
  return combineCacheEntries(loadLibraryMeta(), state.serverCache.items);
}

function offlineCacheByteTotal(items) {
  return (items || []).reduce((sum, item) => sum + Math.max(0, Math.round(Number(item?.size) || 0)), 0);
}

function renderCacheUI() {
  if (!dom.cacheList) return;
  const offlineItems = loadLibraryMeta();
  const serverItems = state.serverCache.items || [];
  const rows = combineCacheEntries(offlineItems, serverItems);
  const offlineBytes = offlineCacheByteTotal(offlineItems);
  const serverBytes = serverItems.reduce((sum, entry) => sum + Math.max(0, Number(entry.cacheBytes) || 0), 0);
  const totalBytes = offlineBytes + serverBytes;
  const serverOnline = Boolean(state.serverUrl && state.serverOk);
  const query = state.cacheSearch;
  const filter = normalizeCacheFilter(state.cacheFilter);
  const largestFirst = Boolean(state.cacheLargestFirst);
  const searchingOrFiltering = Boolean(normalizeSearchQuery(query)) || filter !== 'all';
  if (dom.cacheSearch && dom.cacheSearch.value !== query) dom.cacheSearch.value = query;
  if (dom.cacheFilters) {
    for (const btn of dom.cacheFilters.querySelectorAll('[data-cache-filter]')) {
      const active = btn.dataset.cacheFilter === filter;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }
  if (dom.btnCacheSortLargest) {
    dom.btnCacheSortLargest.classList.toggle('active', largestFirst);
    dom.btnCacheSortLargest.setAttribute('aria-pressed', largestFirst ? 'true' : 'false');
  }
  const matching = [];
  for (const row of rows) {
    const refs = currentCacheReferences(cacheTargetFromRow(row));
    if (!cacheRowMatchesSearch(row, query)) continue;
    if (!cacheRowMatchesFilter(row, filter, refs)) continue;
    matching.push({ row, refs });
  }
  const refsByKey = new Map(matching.map((item) => [item.row.key, item.refs]));
  const visibleRows = largestFirst
    ? sortCacheRowsLargestFirst(matching.map((item) => item.row))
    : matching.map((item) => item.row);

  const countLabel = `${rows.length} ${rows.length === 1 ? 'song' : 'songs'}`;
  if (dom.cacheCount) dom.cacheCount.textContent = searchingOrFiltering
    ? `${visibleRows.length} of ${countLabel}`
    : countLabel;
  if (dom.offlineCacheSize) dom.offlineCacheSize.textContent = fmtBytes(offlineBytes);
  if (dom.offlineCacheDetail) dom.offlineCacheDetail.textContent = `${offlineItems.length} ${offlineItems.length === 1 ? 'track' : 'tracks'} in browser storage`;
  if (dom.serverCacheSize) dom.serverCacheSize.textContent = serverOnline ? (state.serverCache.loaded ? fmtBytes(serverBytes) : '…') : '—';
  if (dom.serverCacheDetail) {
    let detail = 'Connect the local server';
    if (state.cacheBusy) detail = 'Working…';
    else if (!state.serverUrl) detail = 'Connect the local server';
    else if (!state.serverOk) detail = 'Server offline';
    else if (state.serverCache.error) detail = state.serverCache.error;
    else if (state.serverCache.loaded) {
      detail = `${serverItems.length} cached on PC`;
      if (state.serverCache.cacheDir) detail += ` · ${state.serverCache.cacheDir}`;
    } else detail = 'Tap Refresh server cache';
    dom.serverCacheDetail.textContent = detail;
    dom.serverCacheDetail.title = detail;
  }
  if (dom.totalCacheSize) dom.totalCacheSize.textContent = fmtBytes(totalBytes);
  if (dom.cacheNote) {
    dom.cacheNote.textContent = serverOnline && state.serverCache.cacheDir
      ? `Server cache folder: ${state.serverCache.cacheDir}. Offline audio and server stems are matched to songs by content hash; deleting cached audio keeps saved-session and project hash links.`
      : 'Offline audio and server stems are matched to songs by content hash. Deleting cached audio keeps saved-session and project hash links; re-import or re-preprocess the same file to reconnect a song.';
  }
  if (dom.btnServerCacheRefresh) dom.btnServerCacheRefresh.disabled = !state.serverUrl || state.cacheBusy;
  if (dom.btnClearServerCache) dom.btnClearServerCache.disabled = state.cacheBusy || rows.length === 0;

  dom.cacheList.innerHTML = '';
  if (!rows.length) {
    const p = document.createElement('p');
    p.className = 'empty-note';
    p.textContent = state.serverUrl && !state.serverOk
      ? 'Connect the local server to check its cached stems.'
      : 'No cached stems yet. Imported files stay in the Offline Library, and Demucs results appear here after preprocessing on your PC.';
    dom.cacheList.appendChild(p);
    return;
  }
  if (!visibleRows.length) {
    const p = document.createElement('p');
    p.className = 'empty-note';
    p.textContent = 'No cached songs match this search or filter. Choose All or clear the search to see every cached song.';
    dom.cacheList.appendChild(p);
    return;
  }
  for (const row of visibleRows) {
    const el = document.createElement('div');
    el.className = 'list-item cache-item';
    const art = document.createElement('div');
    art.className = 'list-art';
    art.textContent = row.offline && row.serverEntries.length ? 'BOTH' : row.offline ? 'OFF' : 'SRV';
    const main = document.createElement('div');
    main.className = 'list-main';
    const strong = document.createElement('strong');
    strong.textContent = row.title;
    const meta = document.createElement('span');
    const bits = [];
    if (row.offlineBytes) bits.push(`Offline ${fmtBytes(row.offlineBytes)}`);
    if (row.serverEntries.length) bits.push(`Server ${fmtBytes(row.serverBytes)} · ${row.serverEntries.length} cache${row.serverEntries.length === 1 ? '' : 's'}`);
    if (row.totalBytes) bits.push(`Total ${fmtBytes(row.totalBytes)}`);
    if (row.hashPrefix) bits.push(`hash ${row.hashPrefix.slice(0, 8)}…`);
    meta.textContent = bits.join(' · ');
    meta.title = meta.textContent;
    main.appendChild(strong);
    main.appendChild(meta);
    const refs = refsByKey.get(row.key) || currentCacheReferences(cacheTargetFromRow(row));
    if (hasCacheReferences(refs)) {
      const ref = document.createElement('span');
      ref.className = 'cache-ref';
      ref.textContent = `Referenced by ${describeCacheReferences(refs)}`;
      ref.title = ref.textContent;
      main.appendChild(ref);
    }
    const actions = document.createElement('div');
    actions.className = 'list-actions';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'mini-btn ghost';
    del.textContent = 'Delete';
    del.dataset.cacheDelete = row.key;
    del.disabled = state.cacheBusy;
    del.title = 'Delete the cached audio for this song';
    actions.appendChild(del);
    el.appendChild(art); el.appendChild(main); el.appendChild(actions);
    dom.cacheList.appendChild(el);
  }
}

async function refreshServerCache(silent = false) {
  if (state.cacheRefreshPromise) return state.cacheRefreshPromise;
  const baseUrl = state.serverUrl;
  if (!baseUrl || !state.serverOk) {
    state.serverCache = { ...state.serverCache, error: baseUrl ? 'Server offline' : '' };
    renderCacheUI();
    return state.serverCache;
  }
  state.cacheBusy = true;
  renderCacheUI();
  let task = null;
  task = (async () => {
    try {
      const data = await fetchServerCache(baseUrl);
      if (baseUrl !== state.serverUrl) return state.serverCache;
      state.serverCache = {
        items: data.items,
        totalBytes: data.totalBytes,
        count: data.count,
        cacheDir: data.cacheDir,
        loaded: true,
        error: ''
      };
    } catch (err) {
      if (baseUrl === state.serverUrl) {
        const message = err.message || 'Could not read the server stem cache.';
        state.serverCache = { ...state.serverCache, error: message };
        if (!silent) toast(message, 'error', 5000);
      }
    }
    return state.serverCache;
  })().finally(() => {
    if (state.cacheRefreshPromise === task) state.cacheRefreshPromise = null;
    state.cacheBusy = false;
    renderCacheUI();
  });
  state.cacheRefreshPromise = task;
  return task;
}

async function deleteCacheRow(key) {
  const row = cacheRows().find((item) => item.key === key);
  if (!row) { toast('That cache entry is already gone.', ''); renderCacheUI(); return false; }
  if (state.cacheBusy) { toast('Wait for the current cache operation to finish.'); return false; }
  const serverOnline = Boolean(state.serverUrl && state.serverOk);
  const name = row.title || 'this song';
  const refs = currentCacheReferences(cacheTargetFromRow(row));
  const parts = [`Delete cached audio for “${name}”?`];
  if (row.offline) parts.push(`This removes ${fmtBytes(row.offlineBytes)} of offline audio from this device.`);
  if (row.serverEntries.length) {
    if (serverOnline) parts.push(`It also removes ${fmtBytes(row.serverBytes)} of cached stems from the local server.`);
    else parts.push('The local server is offline, so its cached stems stay on the PC for now.');
  }
  if (hasCacheReferences(refs)) parts.push(`Referenced by ${describeCacheReferences(refs)}. Saved sessions and projects keep their hash links, but those songs will need the original file re-imported or re-cached.`);
  parts.push('Your original music files are not touched.');
  if (!window.confirm(parts.join(' '))) return false;

  const baseUrl = state.serverUrl;
  state.cacheBusy = true;
  renderCacheUI();
  let removedOffline = false;
  let removedServer = 0;
  let serverFailures = 0;
  try {
    if (row.offline) {
      await deleteOfflineTrack(row.offline.id);
      removedOffline = true;
    }
  } catch (err) {
    state.cacheBusy = false;
    renderCacheUI();
    toast(err.message || 'Could not delete that cached audio.', 'error', 5200);
    return false;
  }
  if (row.serverEntries.length && serverOnline) {
    for (const entry of row.serverEntries) {
      try {
        await deleteServerCacheEntry(baseUrl, entry.id);
        removedServer += 1;
      } catch (err) {
        if (/Server error 404\b/.test(String(err?.message || ''))) { removedServer += 1; continue; }
        serverFailures += 1;
        toast(`Could not delete the server cache for “${entry.name || name}”: ${err.message || err}`, 'error', 5600);
      }
    }
  }
  state.cacheBusy = false;
  refreshOfflineLibrary();
  if (serverOnline) await refreshServerCache(true); else renderCacheUI();
  const bits = [];
  if (removedOffline) bits.push('offline audio');
  if (removedServer) bits.push(`${removedServer} server cache${removedServer === 1 ? '' : 's'}`);
  if (bits.length) toast(`Deleted ${bits.join(' and ')}`, 'ok');
  else if (!serverFailures) toast('That cache entry was already gone', '');
  return bits.length > 0;
}

async function clearAllCachedStems() {
  if (state.cacheBusy) { toast('Wait for the current cache operation to finish.'); return false; }
  const rows = cacheRows();
  const offlineRows = rows.filter((row) => row.offline);
  const serverOnline = Boolean(state.serverUrl && state.serverOk);
  const hasServerEntries = rows.some((row) => row.serverEntries.length);
  const offlineBytes = offlineRows.reduce((sum, row) => sum + row.offlineBytes, 0);
  if (!rows.length) {
    toast(state.serverUrl && !state.serverOk ? 'Connect the local server to clear its cached stems.' : 'No cached stems to clear.');
    renderCacheUI();
    return false;
  }
  const refs = aggregateCacheReferences(rows);
  const parts = [];
  if (offlineRows.length) parts.push(`${fmtBytes(offlineBytes)} of offline audio from this device`);
  if (serverOnline && hasServerEntries) parts.push('all cached stems from the local server (running jobs are kept)');
  const lines = [`Clear all cached stems?${parts.length ? ` This removes ${parts.join(' and ')}.` : ''}`];
  if (!serverOnline && hasServerEntries) lines.push('The local server is offline, so its cached stems stay on the PC for now.');
  if (hasCacheReferences(refs)) lines.push(`Still referenced by ${describeCacheReferences(refs)}. Saved sessions and projects keep their hash links, but those songs will need the original files re-imported or re-cached.`);
  lines.push('Your original music files are not touched.');
  if (!window.confirm(lines.join(' '))) return false;

  const baseUrl = state.serverUrl;
  state.cacheBusy = true;
  renderCacheUI();
  let clearedOffline = false;
  let serverResult = null;
  try {
    if (loadLibraryMeta().length) {
      await clearOfflineLibrary();
      clearedOffline = true;
    }
  } catch (err) {
    state.cacheBusy = false;
    renderCacheUI();
    toast(err.message || 'Could not clear the cached stems.', 'error', 5200);
    return false;
  }
  if (serverOnline && hasServerEntries) {
    try { serverResult = await clearServerCache(baseUrl); }
    catch (err) { toast(`Offline audio cleared, but the server cache could not be cleared: ${err.message || err}`, 'error', 5600); }
  }
  state.cacheBusy = false;
  refreshOfflineLibrary();
  if (serverOnline) await refreshServerCache(true); else renderCacheUI();
  updateSettingsDiagnostics().catch(() => {});
  const bits = [];
  if (clearedOffline) bits.push(`${fmtBytes(offlineBytes)} offline`);
  if (serverResult) bits.push(`${serverResult.removed} server cache${serverResult.removed === 1 ? '' : 's'} (${fmtBytes(serverResult.freedBytes)})`);
  if (bits.length) { toast(`Cached stems cleared — ${bits.join(' · ')}`, 'ok', 3600); return true; }
  if (serverOnline && hasServerEntries && !serverResult) return false;
  toast('No cached stems were removed', '');
  return false;
}

/* ------------------------------------------------------------------ */
/* Loading tracks                                                      */
/* ------------------------------------------------------------------ */
function normalizePadConfigsForState(configs) {
  const out = defaultPadConfigs();
  if (!configs) return out;
  for (const bank of ['loops', 'live']) {
    for (let i = 0; i < 8; i++) {
      const cfg = configs[bank]?.[i];
      if (cfg && ACTION_BY_ID[cfg.action]) out[bank][i] = { action: cfg.action, label: cfg.label || out[bank][i].label, sub: ACTION_BY_ID[cfg.action].sub };
    }
  }
  for (const bank of ['cues', 'samples']) {
    for (let i = 0; i < 8; i++) {
      const cfg = configs[bank]?.[i];
      if (cfg?.label) out[bank][i].label = String(cfg.label).slice(0, 18);
    }
  }
  return out;
}

async function activateLoadedStems(stems, grid, trackInfo) {
  const sourceType = trackInfo.sourceType || 'instant';
  await engine.loadStems(stems, { bpm: grid.bpm, beatOffset: grid.beatOffset || grid.offset || 0 });
  state.bpm = engine.bpm;
  state.beatOffset = engine.beatOffset;
  state.duration = engine.duration;
  state.currentTrack = {
    ...trackInfo, sourceType, duration: engine.duration, bpm: engine.bpm, beatOffset: engine.beatOffset
  };
  const def = defaultMixSnapshot();
  state.stems = def.stems;
  state.masterVolume = def.masterVolume;
  state.eq = def.eq;
  state.racks = def.racks;
  state.tempoPercent = def.tempoPercent;
  state.pitchSemitones = def.pitchSemitones;
  state.isoMode = null; state.isoSnapshot = null;
  state.activeLoopPad = null; state.loopEditMode = false; state.loopIn = null; state.loopOut = null;
  state.cues = Array(8).fill(null);
  state.samples = Array(8).fill(null);
  state.sampleCaptureMode = false;
  state.activeTarget = 'mix';
  state.activeBank = 'loops';
  state.padEditMode = false;
  state.padEditContext = null;
  historyStack = [];
  redoStack = [];
  historyGesture = { key: '', time: 0 };
  updateUndoButton();
  if (midi) midi.resetContinuous();
  if (midiSampler) midiSampler.releaseAll();
  if (engine.initialized) {
    engine.setTempo(1);
    engine.setPitch(0);
    engine.setMasterVolume(def.masterVolume);
    engine.setMasterEq(0, 0, 0);
    for (const key of STEM_KEYS) engine.setStemGain(key, effectiveStemGain(key));
    for (const target of TARGETS) for (const id of EFFECT_IDS) engine.setRackValue(target, id, 0);
  }
  state.padConfigs = normalizePadConfigsForState(state.padConfigs);
  renderFxGrid();
  renderPads();
  syncMixerControlsToState();
  refreshTrackUI();
  refreshBpmUI();
  refreshTransportUI();
  updateLoopUI();
  state.waveDirty = true;
  if (!waveState.w) resizeWaveform();
  state.wavePeaks = computePeaks(engine.stems, 900);
  state.waveDirty = true;
  lastTimeSecond = -1;
  if (trackInfo.origin === 'offline' && trackInfo.offlineId) {
    try {
      updateOfflineTrackMeta(trackInfo.offlineId, { sourceType, duration: engine.duration, bpm: engine.bpm });
      refreshOfflineLibrary();
    } catch (_) { /* non-fatal */ }
  }
  await maybeApplyPendingProject();
}

async function loadDemoTrack() {
  if (!engine.initialized) await engine.init();
  await engine.ensureRunning();
  if (state.recording) { toast('Stop recording before changing songs.'); return; }
  showProcessing('DEMO TRACK', 'Building Neon Nights', 'Synthesizing four original stems locally at 100 BPM…', 22, 'No files, network or accounts needed.');
  await tick(35);
  try {
    const demo = createDemoSong(engine.ctx);
    setProcessing({ percent: 72, kicker: 'DEMO TRACK', title: 'Wiring the console', detail: 'Loading original vocals, drums, bass and other stems…' });
    await tick();
    await activateLoadedStems(demo.stems, { bpm: demo.bpm, beatOffset: 0 }, {
      name: demo.title, origin: 'demo', sourceType: 'demo', id: 'demo', mime: 'audio/wav', size: 0, sourceLabel: 'Original synthesized demo'
    });
    hideProcessing();
    toast('Demo loaded. Press Play or tap a loop pad.', 'ok', 3200);
  } catch (err) {
    hideProcessing();
    toast(err.message || 'Could not build the demo.', 'error', 5000);
    throw err;
  }
}

async function loadAudioBlobInstant(blob, name, opts = {}) {
  if (!engine.initialized) await engine.init();
  await engine.ensureRunning();
  if (state.recording) throw new Error('Stop recording before changing songs.');
  const title = titleFromFilename(opts.title || name);
  let arr;
  let hash = opts.hash || '';
  let mix;
  try {
    showProcessing('PREPARING SONG', 'Reading audio', `Decoding “${title}” with Safari’s audio decoder…`, 8, 'MP3, WAV, FLAC, AAC and M4A support depends on iOS/Safari.');
    await tick();
    arr = await blob.arrayBuffer();
    if (!hash) hash = await hashBytes(arr);
    setProcessing({ percent: 20, title: 'Decoding audio', detail: 'Converting to a stereo Web Audio buffer…' });
    await tick();
    mix = await decodeAudioArrayBuffer(arr, engine.ctx);
  } catch (err) {
    hideProcessing();
    throw new Error('This browser could not decode that audio file. Try MP3, M4A/AAC, WAV or a standard FLAC. Some OGG/Opus or unusual FLAC variants need conversion.');
  }
  try {
    setProcessing({ percent: 32, kicker: 'ANALYZING', title: 'Detecting BPM and beat grid', detail: 'Scanning onset energy and autocorrelation for tempo and phase…', note: 'Automatic detection — use Tap or Edit BPM in Advanced mode to correct it.' });
    await tick();
    const grid = analyzeGrid(mix);
    setProcessing({ percent: 46, kicker: 'SEPARATING', title: 'Splitting into four stems', detail: 'Extracting vocal center, drum transients, bass low-band and residual other…' });
    await tick();
    const result = await separateInstant(engine.ctx, mix, {
      onProgress: (p) => setProcessing({ percent: 46 + Math.round((Number(p.percent) || 0) * 0.44), detail: p.label || 'Processing…' })
    });
    const sourceBlob = new Blob([arr], { type: blob.type || '' });
    let saved = null;
    if (opts.saveOffline) {
      setProcessing({ percent: 93, kicker: 'SAVING', title: 'Adding to Offline Library', detail: 'Copying the original source into browser storage…', note: 'The stems are recomputed on load; the source audio is kept offline.' });
      await tick();
      try {
        saved = await saveFileOffline(sourceBlob, { name: title, hash, arrayBuffer: arr, duration: mix.duration, bpm: grid.bpm, sourceType: 'instant' });
      } catch (err) {
        if (typeof window !== 'undefined') window.__pocketRemixLastSaveError = { name: err?.name, message: err?.message, stack: err?.stack };
        toast(`Loaded, but could not save offline: ${err.message || err}`, '', 4200);
      }
    }
    if (opts.offlineId) saved = saved || { id: opts.offlineId };
    setProcessing({ percent: 97, title: 'Building the console', detail: 'Wiring the stems, meters, pads and waveform…' });
    await tick();
    await activateLoadedStems(result.stems, grid, {
      name: title, origin: opts.origin || 'offline', sourceType: 'instant',
      id: saved?.id || opts.offlineId || null, offlineId: saved?.id || opts.offlineId || null,
      serverPath: opts.serverPath || null, hash, mime: sourceBlob.type || '', size: sourceBlob.size || 0, splitNote: result.note
    });
    hideProcessing();
    toast(`Loaded “${title}” · ${formatBpm(engine.getEffectiveBpm())} BPM. Press Play.`, 'ok', 3400);
  } catch (err) {
    hideProcessing();
    throw err;
  }
}

async function loadAudioBlobNeural(blob, name, opts = {}) {
  if (!engine.initialized) await engine.init();
  await engine.ensureRunning();
  if (state.recording) throw new Error('Stop recording before changing songs.');
  if (!state.serverUrl) throw new Error('No local server is configured.');
  const title = titleFromFilename(opts.title || name);
  const base = state.serverUrl;
  let job;
  try {
    showProcessing('NEURAL SEPARATION', 'Sending audio to your local server', `Uploading “${title}” directly to your PC…`, 7, `${state.serverHealth?.gpu_name || 'Local GPU'} · audio stays on your network.`);
    await tick();
    if (opts.serverDirectPath) job = await submitLibraryPathForSeparation(base, opts.serverDirectPath);
    else job = await submitFileForSeparation(base, blob, name, { name: title });
  } catch (err) {
    hideProcessing();
    throw new Error(err.message || 'The local server is unavailable.');
  }
  let mix, arr, hash = opts.hash || '';
  try {
    setProcessing({ percent: 16, kicker: 'NEURAL SEPARATION', title: 'Decoding and analyzing on this iPhone', detail: 'Detecting BPM while the local GPU works on the stems…' });
    await tick();
    arr = await blob.arrayBuffer();
    if (!hash) hash = await hashBytes(arr);
    mix = await decodeAudioArrayBuffer(arr, engine.ctx);
  } catch (err) {
    hideProcessing();
    throw new Error('The audio was accepted by the server, but Safari could not decode it locally. Try another file.');
  }
  const grid = analyzeGrid(mix);
  const sourceBlob = new Blob([arr], { type: blob.type || '' });
  const task = createAiTask(job, title, { autoPoll: false });
  let savePromise = null;
  if (opts.saveOffline) {
    savePromise = saveFileOffline(sourceBlob, { name: title, hash, arrayBuffer: arr, duration: mix.duration, bpm: grid.bpm, sourceType: 'ai' })
      .catch((err) => { toast(`Loaded, but could not save offline: ${err.message || err}`, '', 4200); return null; });
  }
  try {
    const doneJob = await pollTaskForOverlay(task, (j) => {
      setProcessing({
        percent: 20 + Math.round((Number(j.progress) || 0) * 0.54),
        kicker: 'NEURAL SEPARATION', title: j.status === 'queued' ? 'Waiting for the local GPU' : 'Separating with Demucs',
        detail: progressDetail(j),
        note: `${base.replace(/^https?:\/\//, '')} · ${state.serverHealth?.model || 'htdemucs'} · queue ${state.serverHealth?.queue ?? 0}`
      });
    });
    setProcessing({ percent: 80, kicker: 'NEURAL SEPARATION', title: 'Downloading stems from your PC', detail: 'Decoding vocals, drums, bass and other on this iPhone…', note: 'Keep this screen open until the stems are ready.' });
    const stems = await fetchAndDecodeStems(base, doneJob, (stage) => {
      setProcessing({ percent: stage.percent, detail: `Decoding ${stage.key} stem (${stage.index + 1}/4)…` });
    });
    let saved = null;
    if (savePromise) saved = await savePromise;
    if (opts.offlineId) saved = saved || { id: opts.offlineId };
    setProcessing({ percent: 98, title: 'Building the console', detail: 'Wiring neural stems, meters, pads and waveform…' });
    await tick();
    await activateLoadedStems(stems, grid, {
      name: title, origin: opts.origin || 'offline', sourceType: 'ai',
      id: saved?.id || opts.offlineId || null, offlineId: saved?.id || opts.offlineId || null,
      serverPath: opts.serverPath || opts.serverDirectPath || null, aiJobId: doneJob.id,
      hash, mime: sourceBlob.type || '', size: sourceBlob.size || 0, splitNote: 'Meta Demucs htdemucs via local server'
    });
    hideProcessing();
    toast(`Neural stems loaded for “${title}”. Press Play.`, 'ok', 3500);
  } catch (err) {
    hideProcessing();
    throw err;
  }
}

async function shouldUseNeural(preferredSourceType = null) {
  if (!state.serverUrl) return false;
  if (!(state.splitMode === 'server' || preferredSourceType === 'ai')) return false;
  if (!state.serverOk || !state.serverHealth) await testServer(true);
  return Boolean(state.serverOk && state.serverHealth?.demucs_available);
}

async function loadTrackFromBlob(blob, name, opts = {}) {
  if (!engine.initialized) await engine.init();
  await engine.ensureRunning();
  const useNeural = await shouldUseNeural(opts.sourceTypePreferred || null);
  if (useNeural) {
    try {
      await loadAudioBlobNeural(blob, name, {
        origin: opts.origin || 'offline', offlineId: opts.offlineId || null, saveOffline: false,
        hash: opts.hash || null, serverPath: opts.serverPath || null,
        serverDirectPath: opts.serverPath || null, title: name
      });
      return;
    } catch (err) {
      toast(`Neural separation failed — using Instant split. ${err.message}`, '', 5000);
    }
  }
  await loadAudioBlobInstant(blob, name, {
    origin: opts.origin || 'offline', offlineId: opts.offlineId || null, saveOffline: false,
    hash: opts.hash || null, serverPath: opts.serverPath || null, title: name
  });
}

function queueLocalSaves(files) {
  if (!files || !files.length) return;
  const label = files.length === 1 ? '1 more track' : `${files.length} more tracks`;
  toast(`Saving ${label} to the Offline Library in the background.`);
  let warned = false;
  for (const file of files) {
    saveFileOffline(file, { name: titleFromFilename(file.name) })
      .catch((err) => {
        if (warned) return; warned = true;
        toast(`Could not save all files offline: ${err.message || err}`, 'error', 4500);
      });
  }
}

async function queueNeuralUploads(files) {
  if (!files || !files.length) return;
  let warned = false;
  for (const file of files) {
    const title = titleFromFilename(file.name);
    try {
      const job = await submitFileForSeparation(state.serverUrl, file, file.name);
      createAiTask(job, title, { autoPoll: true, intervalMs: 2200 });
    } catch (err) {
      if (!warned) { warned = true; toast(`Neural queue stopped: ${err.message || err}`, 'error', 4500); }
      break;
    }
    saveFileOffline(file, { name: title }).catch((err) => {
      if (warned) return; warned = true;
      toast(`Could not save queued files offline: ${err.message || err}`, '', 4200);
    });
  }
}

async function importFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => f && f.size > 0);
  if (!files.length) return;
  if (!engine.initialized) { toast('Tap Launch Studio first.', 'error'); return; }
  if (state.recording) { toast('Stop recording before changing songs.', 'error'); return; }
  const first = files[0];
  const rest = files.slice(1);
  const neuralPossible = Boolean(state.serverUrl && state.splitMode === 'server');
  if (!neuralPossible) {
    const firstLoad = loadAudioBlobInstant(first, first.name, { origin: 'file', saveOffline: true });
    // Start copying the remaining selected files into offline storage right away,
    // before iOS can release the picker's temporary File backing stores.
    queueLocalSaves(rest);
    try {
      await firstLoad;
    } catch (err) {
      hideProcessing();
      toast(err.message || 'Could not import that file.', 'error', 5200);
    }
    return;
  }
  if (!state.serverOk || !state.serverHealth) await testServer(true);
  if (!(state.serverOk && state.serverHealth?.demucs_available)) {
    toast('Local server or Demucs is not available — importing with Instant split.', '', 4200);
    const firstLoad = loadAudioBlobInstant(first, first.name, { origin: 'file', saveOffline: true });
    queueLocalSaves(rest);
    try { await firstLoad; }
    catch (err) { hideProcessing(); toast(err.message || 'Could not import that file.', 'error', 5200); }
    return;
  }
  let firstJob;
  try {
    showProcessing('NEURAL SEPARATION', 'Uploading track 1', `Sending “${titleFromFilename(first.name)}” to your local server…`, 5, `${state.serverHealth?.gpu_name || 'Local GPU'} · ${rest.length ? `${rest.length} more will queue in the background` : 'single track'}`);
    await tick();
    firstJob = await submitFileForSeparation(state.serverUrl, first, first.name);
  } catch (err) {
    hideProcessing();
    toast(`Local server unavailable — using Instant split. ${err.message}`, '', 5000);
    const firstLoad = loadAudioBlobInstant(first, first.name, { origin: 'file', saveOffline: true });
    queueLocalSaves(rest);
    try { await firstLoad; }
    catch (err2) { hideProcessing(); toast(err2.message || 'Could not import that file.', 'error', 5200); }
    return;
  }
  if (rest.length) queueNeuralUploads(rest);
  const title = titleFromFilename(first.name);
  const task = createAiTask(firstJob, title, { autoPoll: false });
  let mix, arr, hash;
  try {
    setProcessing({ percent: 14, kicker: 'NEURAL SEPARATION', title: 'Decoding and analyzing track 1 on this iPhone', detail: 'Detecting BPM while the local GPU separates stems…' });
    await tick();
    arr = await first.arrayBuffer();
    hash = await hashBytes(arr);
    mix = await decodeAudioArrayBuffer(arr, engine.ctx);
  } catch (err) {
    hideProcessing();
    toast(err.message || 'Safari could not decode that file.', 'error', 5000);
    queueLocalSaves(files);
    return;
  }
  const grid = analyzeGrid(mix);
  const sourceBlob = new Blob([arr], { type: first.type || '' });
  const savePromise = saveFileOffline(sourceBlob, { name: title, hash, arrayBuffer: arr, duration: mix.duration, bpm: grid.bpm, sourceType: 'ai' })
    .catch((err) => { toast(`Loaded, but could not save offline: ${err.message || err}`, '', 4200); return null; });
  try {
    const doneJob = await pollTaskForOverlay(task, (j) => {
      setProcessing({
        percent: 18 + Math.round((Number(j.progress) || 0) * 56),
        kicker: 'NEURAL SEPARATION', title: j.status === 'queued' ? 'Waiting for the local GPU' : `Separating “${title}”`,
        detail: progressDetail(j),
        note: `${state.serverUrl.replace(/^https?:\/\//, '')} · ${state.serverHealth?.model || 'htdemucs'}`
      });
    });
    setProcessing({ percent: 80, kicker: 'NEURAL SEPARATION', title: 'Downloading stems from your PC', detail: 'Decoding vocals, drums, bass and other on this iPhone…', note: rest.length ? 'The remaining queued files keep processing and caching on your PC.' : 'Keep this screen open until the stems are ready.' });
    const stems = await fetchAndDecodeStems(state.serverUrl, doneJob, (stage) => {
      setProcessing({ percent: stage.percent, detail: `Decoding ${stage.key} stem (${stage.index + 1}/4)…` });
    });
    const saved = await savePromise;
    setProcessing({ percent: 98, title: 'Building the console', detail: 'Wiring neural stems, meters, pads and waveform…' });
    await tick();
    await activateLoadedStems(stems, grid, {
      name: title, origin: 'file', sourceType: 'ai', id: saved?.id || null, offlineId: saved?.id || null,
      hash, mime: sourceBlob.type || '', size: sourceBlob.size || 0, aiJobId: doneJob.id
    });
    hideProcessing();
    toast(`Loaded “${title}” with neural stems.${rest.length ? ` ${rest.length} more track${rest.length === 1 ? '' : 's'} queued.` : ''}`, 'ok', 4200);
  } catch (err) {
    hideProcessing();
    toast(`Neural separation failed — using Instant split. ${err.message}`, '', 5200);
    try {
      await loadAudioBlobInstant(first, first.name, { origin: 'file', saveOffline: true });
    } catch (err2) { hideProcessing(); toast(err2.message || 'Could not import that file.', 'error', 5200); }
  }
}


/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */
function loadSessions() {
  try {
    const raw = localStorage.getItem(LS.sessions);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((s) => s && s.id && s.name && s.track && s.mix).slice(0, 30) : [];
  } catch (_) { return []; }
}
function persistSessions() {
  try { localStorage.setItem(LS.sessions, JSON.stringify(sessions)); return true; }
  catch (_) { toast('Browser storage is full; could not save the session list.', 'error', 4500); return false; }
}

function renderSessionList() {
  if (!dom.sessionList) return;
  dom.sessionList.innerHTML = '';
  if (!sessions.length) {
    const p = document.createElement('p'); p.className = 'empty-note'; p.textContent = 'No saved sessions yet. Tune a song, hit Save Session, and it will appear here.'; dom.sessionList.appendChild(p);
    return;
  }
  for (const session of sessions) {
    const row = document.createElement('div'); row.className = 'list-item session-item';
    const art = document.createElement('div'); art.className = 'list-art'; art.textContent = session.track.sourceType === 'ai' ? 'AI' : session.track.origin === 'demo' ? 'DEM' : 'SES';
    const main = document.createElement('div'); main.className = 'list-main';
    const strong = document.createElement('strong'); strong.textContent = session.name;
    const meta = document.createElement('span');
    const badges = [session.track.name, session.track.sourceType === 'ai' ? 'Neural' : 'Instant', new Date(session.savedAt).toLocaleString()];
    meta.textContent = badges.join(' · ');
    main.appendChild(strong); main.appendChild(meta);
    const actions = document.createElement('div'); actions.className = 'list-actions';
    const load = document.createElement('button'); load.type = 'button'; load.className = 'mini-btn'; load.textContent = 'Load';
    load.addEventListener('click', () => { loadSession(session).catch((err) => { hideProcessing(); toast(err.message || 'Could not reload that session.', 'error', 5200); }); });
    const del = document.createElement('button'); del.type = 'button'; del.className = 'mini-btn ghost'; del.textContent = 'Delete';
    del.addEventListener('click', () => {
      if (!window.confirm(`Delete the saved session “${session.name}”?`)) return;
      sessions = sessions.filter((s) => s.id !== session.id);
      persistSessions();
      renderSessionList();
      toast('Session deleted');
    });
    actions.appendChild(load); actions.appendChild(del);
    row.appendChild(art); row.appendChild(main); row.appendChild(actions);
    dom.sessionList.appendChild(row);
  }
}

async function saveSession(nameInput) {
  if (!engine.loaded || !state.currentTrack) { toast('Load a track first.', 'error'); return; }
  const tr = state.currentTrack;
  let name = String(nameInput || '').trim();
  if (!name) {
    const proposed = window.prompt('Name this remix session:', `${tr.name || 'Pocket Remix'} remix`);
    if (proposed === null) return;
    name = proposed.trim();
  }
  if (!name) { toast('Enter a session name.', 'error'); return; }
  if ((tr.origin === 'file' || tr.origin === 'offline') && !tr.offlineId) {
    toast('This track is not in the Offline Library, so the session can save settings but cannot reload its audio.', '', 4600);
  }
  const loop = engine.getLoop();
  const session = {
    id: uid('sess'), name: name.slice(0, 60), savedAt: Date.now(),
    track: {
      name: tr.name || 'Untitled', origin: tr.origin || 'offline', sourceType: tr.sourceType || 'instant',
      offlineId: tr.offlineId || null, serverPath: tr.serverPath || null,
      hash: tr.hash || null, mime: tr.mime || '', size: tr.size || 0
    },
    grid: { bpm: engine.bpm, beatOffset: engine.beatOffset },
    mix: mixerSnapshot(),
    quantize: state.quantize,
    loop: loop ? { start: loop.start, end: loop.end } : null,
    cues: state.cues.map((c) => (Number.isFinite(c) ? c : null)),
    pads: deepClone(state.padConfigs),
    activeBank: state.activeBank,
    activeTarget: state.activeTarget,
    mode: state.mode
  };
  sessions = [session, ...sessions.filter((s) => s.name !== session.name)].slice(0, 30);
  if (!persistSessions()) return;
  renderSessionList();
  if (dom.sessionNameInput) dom.sessionNameInput.value = '';
  toast(`Saved session “${session.name}”`, 'ok', 3200);
}

async function reloadSessionTrack(session) {
  const tr = session.track || {};
  if (tr.origin === 'demo') {
    await loadDemoTrack();
    return;
  }
  if (tr.origin === 'offline' || tr.origin === 'file') {
    if (!tr.offlineId) throw new Error('This session has no offline audio reference. Re-import the original file and save again.');
    const blob = await getOfflineTrackBlob(tr.offlineId);
    if (!blob) throw new Error('The offline audio for this session is missing. Re-import the original file.');
    await loadTrackFromBlob(blob, tr.name || 'Session track', {
      origin: 'offline', offlineId: tr.offlineId, hash: tr.hash || null, sourceTypePreferred: tr.sourceType || null
    });
    return;
  }
  if (tr.origin === 'server') {
    if (!state.serverUrl) throw new Error('Set the local server URL to reload this server session.');
    if (!state.serverOk) await testServer(true);
    if (!state.serverOk) throw new Error('The local server is offline. Connect it to reload this session.');
    if (!tr.serverPath) throw new Error('This server session has no library path.');
    const blob = await fetchLibraryTrackBlob(state.serverUrl, tr.serverPath);
    await loadTrackFromBlob(blob, tr.name || 'Server track', {
      origin: 'server', serverPath: tr.serverPath, sourceTypePreferred: tr.sourceType || null, hash: tr.hash || null
    });
    return;
  }
  throw new Error('This session does not contain a reloadable track.');
}

async function applySessionState(session) {
  if (session.grid) {
    engine.setBeatGrid(session.grid.bpm, session.grid.beatOffset || 0);
    state.bpm = engine.bpm; state.beatOffset = engine.beatOffset;
  }
  state.quantize = clamp(Number(session.quantize) || 0, 0, 8);
  engine.setQuantize(state.quantize);
  dom.quantizeSelect.value = String(state.quantize);
  dom.settingsQuantize.value = String(state.quantize);
  try { localStorage.setItem(LS.quantize, String(state.quantize)); } catch (_) { /* ignore */ }
  applySnapshot(session.mix, { clearIso: true });
  state.padConfigs = normalizePadConfigsForState(session.pads);
  savePadConfigs();
  state.cues = Array(8).fill(null).map((_, i) => {
    const v = session.cues?.[i];
    return Number.isFinite(v) && v >= 0 && v <= engine.duration ? v : null;
  });
  state.activeBank = BANKS.includes(session.activeBank) ? session.activeBank : 'loops';
  state.activeTarget = TARGETS.includes(session.activeTarget) ? session.activeTarget : 'mix';
  state.isoMode = null; state.isoSnapshot = null;
  state.activeLoopPad = null; state.loopEditMode = false; state.loopIn = null; state.loopOut = null;
  state.sampleCaptureMode = false;
  historyStack = [];
  redoStack = [];
  historyGesture = { key: '', time: 0 };
  updateUndoButton();
  renderPads();
  renderFxGrid();
  syncMixerControlsToState();
  refreshTrackUI();
  refreshBpmUI();
  refreshTransportUI();
  if (session.loop && session.loop.end > session.loop.start + 0.05 && session.loop.start >= 0 && session.loop.end <= engine.duration + 0.04) {
    await engine.activateLoopRegion(clamp(session.loop.start, 0, engine.duration), clamp(session.loop.end, 0, engine.duration), { playIfPaused: false });
  } else if (engine.getLoop()) {
    engine.clearLoop();
  }
  updateLoopUI();
  state.waveDirty = true;
}

/* ------------------------------------------------------------------ */
/* Multi-song projects + scene chains                                  */
/* ------------------------------------------------------------------ */
const MAX_PROJECT_SONGS = 32;
const MAX_PROJECT_SCENES = 32;

function normalizeProjectTrackRef(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const cache = raw.stemCache && typeof raw.stemCache === 'object' ? raw.stemCache : {};
  const text = (v, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : '');
  const originRaw = text(raw.origin, 12);
  const origin = ['demo', 'offline', 'file', 'server'].includes(originRaw) ? originRaw : 'offline';
  const offlineId = text(raw.offlineId ?? cache.offlineId, 200) || null;
  const serverPath = text(raw.serverPath ?? cache.serverPath, 400) || null;
  const hash = text(raw.hash ?? cache.hash, 160) || null;
  const size = Number(raw.size);
  return {
    name: text(raw.name, 120) || 'Untitled',
    origin,
    sourceType: text(raw.sourceType, 20) || (origin === 'demo' ? 'demo' : 'instant'),
    offlineId,
    serverPath,
    hash,
    mime: text(raw.mime, 100),
    size: Number.isFinite(size) && size > 0 ? Math.round(size) : 0,
    stemCache: { offlineId, serverPath, hash }
  };
}

function currentProjectTrackRef() {
  const tr = state.currentTrack;
  if (!tr) return null;
  return normalizeProjectTrackRef({
    name: tr.name, origin: tr.origin, sourceType: tr.sourceType,
    offlineId: tr.offlineId || (tr.origin === 'offline' || tr.origin === 'file' ? tr.id : null) || null,
    serverPath: tr.serverPath || null, hash: tr.hash || null,
    mime: tr.mime || '', size: tr.size || 0
  });
}

function trackRefsMatch(a, b) {
  if (!a || !b) return false;
  if (a.origin === 'demo' || b.origin === 'demo') return a.origin === 'demo' && b.origin === 'demo';
  if (a.offlineId && b.offlineId) return a.offlineId === b.offlineId;
  if (a.hash && b.hash) return a.hash === b.hash;
  if (a.serverPath && b.serverPath) return a.serverPath === b.serverPath;
  if (a.offlineId || b.offlineId || a.hash || b.hash || a.serverPath || b.serverPath) return false;
  return a.origin === b.origin && String(a.name || '').toLowerCase() === String(b.name || '').toLowerCase();
}

function songTrackMatchesCurrent(song) {
  return trackRefsMatch(song?.track, currentProjectTrackRef());
}

/** Keep a song's stem-cache hints while taking concrete IDs from the loaded track. */
function mergeProjectTrackRef(base, current) {
  const b = normalizeProjectTrackRef(base);
  const c = normalizeProjectTrackRef(current);
  return normalizeProjectTrackRef({
    ...b,
    ...c,
    name: c.name || b.name,
    origin: c.origin || b.origin,
    sourceType: c.sourceType || b.sourceType,
    offlineId: c.offlineId || b.offlineId || null,
    serverPath: c.serverPath || b.serverPath || null,
    hash: c.hash || b.hash || null,
    mime: c.mime || b.mime,
    size: c.size || b.size
  });
}

function normalizeProjectMix(raw) {
  const def = defaultMixSnapshot();
  const mix = raw && typeof raw === 'object' ? raw : {};
  const num = (v, fallback) => {
    if (v === null || v === undefined || v === '') return fallback;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const stems = {};
  for (const key of STEM_KEYS) {
    const st = mix.stems?.[key] && typeof mix.stems[key] === 'object' ? mix.stems[key] : {};
    stems[key] = {
      fader: clamp(num(st.fader, def.stems[key].fader), 0, 1),
      muted: Boolean(st.muted),
      solo: Boolean(st.solo)
    };
  }
  const eq = mix.eq && typeof mix.eq === 'object' ? mix.eq : {};
  return {
    stems,
    masterVolume: clamp(num(mix.masterVolume, def.masterVolume), 0, 1),
    eq: {
      low: clamp(num(eq.low, 0), -12, 12),
      mid: clamp(num(eq.mid, 0), -12, 12),
      high: clamp(num(eq.high, 0), -12, 12)
    },
    racks: normalizeRacks(mix.racks),
    tempoPercent: clamp(num(mix.tempoPercent, 100), 75, 125),
    pitchSemitones: clamp(num(mix.pitchSemitones, 0), -12, 12)
  };
}

function normalizeProjectGrid(raw) {
  const grid = raw && typeof raw === 'object' ? raw : {};
  const bpm = Number(grid.bpm);
  const offset = Number(grid.beatOffset);
  return {
    bpm: clamp(Number.isFinite(bpm) && bpm > 0 ? bpm : 100, 40, 240),
    beatOffset: Number.isFinite(offset) ? offset : 0
  };
}

function normalizeProjectLoop(loop) {
  if (!loop || typeof loop !== 'object') return null;
  const start = Number(loop.start);
  const end = Number(loop.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || end <= start + 0.05) return null;
  return { start, end };
}

function normalizeProjectCues(cues) {
  return Array(8).fill(null).map((_, i) => {
    const v = cues?.[i];
    return Number.isFinite(v) && v >= 0 ? v : null;
  });
}

function normalizeProjectQuantize(value, fallback = 1) {
  const q = Number(value);
  return Number.isFinite(q) ? clamp(q, 0, 8) : fallback;
}

function normalizeProjectScene(input, index = 0) {
  const raw = input && typeof input === 'object' ? input : {};
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 80) : uid('scene'),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 60) : `Scene ${index + 1}`,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
    mix: normalizeProjectMix(raw.mix),
    quantize: normalizeProjectQuantize(raw.quantize, 1),
    loop: normalizeProjectLoop(raw.loop),
    cues: normalizeProjectCues(raw.cues),
    pads: normalizePadConfigsForState(raw.pads),
    activeBank: BANKS.includes(raw.activeBank) ? raw.activeBank : 'loops',
    activeTarget: TARGETS.includes(raw.activeTarget) ? raw.activeTarget : 'mix'
  };
}

function normalizeProjectSong(input, index = 0) {
  const raw = input && typeof input === 'object' ? input : {};
  const track = normalizeProjectTrackRef(raw.track);
  const scenes = Array.isArray(raw.scenes)
    ? raw.scenes.slice(0, MAX_PROJECT_SCENES).map((scene, i) => normalizeProjectScene(scene, i))
    : [];
  const sceneRaw = raw.activeScene === null || raw.activeScene === undefined || raw.activeScene === '' ? NaN : Number(raw.activeScene);
  let activeScene = Number.isInteger(sceneRaw) ? sceneRaw : -1;
  if (!scenes.length || activeScene < 0 || activeScene >= scenes.length) activeScene = -1;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 80) : uid('song'),
    name: typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim().slice(0, 60)
      : (track.name || `Song ${index + 1}`).slice(0, 60),
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
    track,
    grid: normalizeProjectGrid(raw.grid),
    mix: normalizeProjectMix(raw.mix),
    quantize: normalizeProjectQuantize(raw.quantize, 1),
    loop: normalizeProjectLoop(raw.loop),
    cues: normalizeProjectCues(raw.cues),
    pads: normalizePadConfigsForState(raw.pads),
    activeBank: BANKS.includes(raw.activeBank) ? raw.activeBank : 'loops',
    activeTarget: TARGETS.includes(raw.activeTarget) ? raw.activeTarget : 'mix',
    scenes,
    activeScene
  };
}

function normalizeLiveProject(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const songs = [];
  const seen = new Set();
  if (Array.isArray(raw.songs)) {
    for (const entry of raw.songs) {
      if (songs.length >= MAX_PROJECT_SONGS) break;
      if (!entry || typeof entry !== 'object' || !entry.track || typeof entry.track !== 'object') continue;
      const song = normalizeProjectSong(entry, songs.length);
      if (seen.has(song.id)) song.id = uid('song');
      seen.add(song.id);
      songs.push(song);
    }
  }
  let activeSongId = typeof raw.activeSongId === 'string' ? raw.activeSongId : '';
  if (!songs.some((s) => s.id === activeSongId)) activeSongId = songs[0]?.id || '';
  return {
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 60) : 'Untitled Project',
    activeSongId,
    songs
  };
}

function createEmptyProject(name = 'Untitled Project') {
  return { name: String(name || 'Untitled Project').trim().slice(0, 60) || 'Untitled Project', activeSongId: '', songs: [] };
}

function loadLiveProject() {
  try {
    const raw = localStorage.getItem(LS.project);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return normalizeLiveProject(parsed);
  } catch (_) { return null; }
}

function persistLiveProject() {
  try {
    if (!liveProject) localStorage.removeItem(LS.project);
    else localStorage.setItem(LS.project, JSON.stringify(liveProject));
    return true;
  } catch (_) {
    toast('Browser storage is full; could not save the live project.', 'error', 4200);
    return false;
  }
}

function activeProjectSong() {
  if (!liveProject || !liveProject.songs.length) return null;
  return liveProject.songs.find((s) => s.id === liveProject.activeSongId) || liveProject.songs[0];
}

function currentSongSnapshot(base = null) {
  const current = currentProjectTrackRef();
  if (!current) return null;
  const loop = engine.initialized && engine.loaded ? engine.getLoop() : null;
  const b = base && typeof base === 'object' ? base : {};
  const track = b.track && trackRefsMatch(b.track, current)
    ? mergeProjectTrackRef(b.track, current)
    : current;
  return {
    id: b.id || uid('song'),
    name: b.name || track.name || 'Untitled Song',
    createdAt: b.createdAt || Date.now(),
    track,
    grid: engine.initialized
      ? { bpm: engine.bpm, beatOffset: engine.beatOffset }
      : { bpm: state.bpm, beatOffset: state.beatOffset },
    mix: mixerSnapshot(),
    quantize: state.quantize,
    loop: loop ? { start: loop.start, end: loop.end } : null,
    cues: state.cues.map((c) => (Number.isFinite(c) && c >= 0 ? c : null)),
    pads: deepClone(state.padConfigs),
    activeBank: state.activeBank,
    activeTarget: state.activeTarget,
    scenes: Array.isArray(b.scenes) ? deepClone(b.scenes) : [],
    activeScene: Number.isInteger(b.activeScene) ? b.activeScene : -1
  };
}

function captureCurrentProjectSong({ persist = true, render = true, create = true } = {}) {
  if (!engine.loaded || !state.currentTrack) return null;
  const ref = currentProjectTrackRef();
  if (!ref) return null;
  if (!liveProject) {
    liveProject = createEmptyProject(state.currentTrack.name ? `${state.currentTrack.name} project` : 'Untitled Project');
  }
  let index = liveProject.songs.findIndex((s) => s.id === liveProject.activeSongId && trackRefsMatch(s.track, ref));
  if (index < 0) index = liveProject.songs.findIndex((s) => trackRefsMatch(s.track, ref));
  let song;
  if (index >= 0) {
    song = normalizeProjectSong(currentSongSnapshot(liveProject.songs[index]), index);
    liveProject.songs[index] = song;
  } else if (create) {
    if (liveProject.songs.length >= MAX_PROJECT_SONGS) {
      const drop = liveProject.songs.findIndex((s) => s.id !== liveProject.activeSongId);
      if (drop >= 0) liveProject.songs.splice(drop, 1);
    }
    song = normalizeProjectSong(currentSongSnapshot(), liveProject.songs.length);
    liveProject.songs.push(song);
  } else {
    return null;
  }
  liveProject.activeSongId = song.id;
  if (persist) persistLiveProject();
  if (render) renderProjectUI();
  return song;
}

function addProjectSongFromCurrent() {
  if (!engine.loaded || !state.currentTrack) { toast('Load a track first.', 'error'); return; }
  if (projectSongBusy) return;
  if (!liveProject) liveProject = createEmptyProject();
  const existed = liveProject.songs.some((s) => trackRefsMatch(s.track, currentProjectTrackRef()));
  const song = captureCurrentProjectSong({ persist: false, render: false, create: true });
  if (!song) { toast('Could not add the current song to the project.', 'error'); return; }
  persistLiveProject();
  renderProjectUI();
  toast(existed ? `Updated “${song.name}” in the project` : `Added “${song.name}” to the project`, 'ok', 2800);
}

function removeProjectSong(songId) {
  if (!liveProject || projectSongBusy) return;
  const index = liveProject.songs.findIndex((s) => s.id === songId);
  if (index < 0) return;
  const song = liveProject.songs[index];
  if (!window.confirm(`Remove “${song.name}” from the project? Its audio stays in the library.`)) return;
  liveProject.songs.splice(index, 1);
  if (liveProject.activeSongId === songId) {
    const next = liveProject.songs[Math.min(index, liveProject.songs.length - 1)];
    liveProject.activeSongId = next?.id || '';
  }
  persistLiveProject();
  renderProjectUI();
  toast(`Removed “${song.name}” from the project`);
}

function renameLiveProject(nameInput) {
  if (projectSongBusy) return;
  const name = String(nameInput || '').trim().slice(0, 60);
  if (!name) { toast('Enter a project name.', 'error'); return; }
  if (!liveProject) liveProject = createEmptyProject(name);
  liveProject.name = name;
  persistLiveProject();
  renderProjectUI();
  toast(`Project renamed to “${name}”`, 'ok', 2400);
}

async function loadTrackForProjectSong(song) {
  const tr = song.track;
  if (!tr || tr.origin === 'demo') { await loadDemoTrack(); return; }
  if (tr.origin === 'offline' || tr.origin === 'file') {
    const meta = loadLibraryMeta();
    let found = null;
    if (tr.offlineId) found = meta.find((m) => m.id === tr.offlineId) || null;
    if (!found && tr.hash) found = meta.find((m) => m.hash && m.hash === tr.hash) || null;
    if (!found && tr.name) {
      const lower = String(tr.name).toLowerCase();
      found = meta.find((m) => String(m.name || '').toLowerCase() === lower) || null;
    }
    const id = found?.id || tr.offlineId;
    if (!id) throw new Error('This song is not in the Offline Library on this device. Re-import its audio file.');
    const blob = await getOfflineTrackBlob(id);
    if (!blob) throw new Error('The offline audio for this song is missing. Re-import its audio file.');
    await loadTrackFromBlob(blob, tr.name || found?.name || 'Project song', {
      origin: 'offline', offlineId: id, hash: tr.hash || found?.hash || null,
      serverPath: tr.serverPath || null, sourceTypePreferred: tr.sourceType || null
    });
    return;
  }
  if (tr.origin === 'server') {
    if (!state.serverUrl) throw new Error('Set the local server URL to load this server song.');
    if (!state.serverOk) await testServer(true);
    if (!state.serverOk) throw new Error('The local server is offline. Connect it and try again.');
    let serverPath = tr.serverPath;
    if (!serverPath) {
      if (!state.serverLibrary.length) await loadServerLibrary();
      const lower = String(tr.name || '').toLowerCase();
      const match = state.serverLibrary.find((m) => (tr.hash && m.hash && m.hash === tr.hash) ||
        (lower && String(m.name || '').toLowerCase() === lower));
      serverPath = match?.path || '';
    }
    if (!serverPath) throw new Error('This server song has no library path on the local server.');
    const blob = await fetchLibraryTrackBlob(state.serverUrl, serverPath);
    await loadTrackFromBlob(blob, tr.name || 'Server song', {
      origin: 'server', serverPath, hash: tr.hash || null, sourceTypePreferred: tr.sourceType || null
    });
    return;
  }
  throw new Error('This song reference cannot be loaded on this device.');
}

async function loadProjectSong(songId) {
  if (!liveProject) return false;
  const song = liveProject.songs.find((s) => s.id === songId);
  if (!song) return false;
  if (projectSongBusy) return false;
  if (state.recording) { toast('Stop recording before switching songs.', 'error'); return false; }
  if (!engine.initialized) { toast('Tap Launch Studio first to switch project songs.', '', 3000); return false; }
  projectSongBusy = true;
  renderProjectUI();
  try {
    const previous = activeProjectSong();
    if (previous && previous.id !== song.id && engine.loaded && state.currentTrack && songTrackMatchesCurrent(previous)) {
      captureCurrentProjectSong({ persist: false, render: false });
    }
    const needsTrack = !songTrackMatchesCurrent(song);
    if (needsTrack) {
      await loadTrackForProjectSong(song);
      const loadedRef = engine.loaded ? currentProjectTrackRef() : null;
      if (loadedRef) {
        song.track = mergeProjectTrackRef(song.track, loadedRef);
        const idx = liveProject.songs.findIndex((s) => s.id === song.id);
        if (idx >= 0) liveProject.songs[idx] = normalizeProjectSong(song, idx);
      }
    }
    liveProject.activeSongId = song.id;
    const active = liveProject.songs.find((s) => s.id === song.id) || song;
    await applyProjectMixToCurrentTrack(active);
    persistLiveProject();
    renderProjectUI();
    toast(`Loaded project song “${active.name}”`, 'ok', 2800);
    return true;
  } catch (err) {
    toast(`Could not load “${song.name}”: ${err.message || err}`, 'error', 5200);
    return false;
  } finally {
    projectSongBusy = false;
    renderProjectUI();
  }
}

async function switchProjectSongByOffset(delta) {
  if (!liveProject || liveProject.songs.length < 2) {
    toast('Add another song to the project first.', '', 2600);
    return false;
  }
  if (projectSongBusy) return false;
  const count = liveProject.songs.length;
  const current = liveProject.songs.findIndex((s) => s.id === liveProject.activeSongId);
  const base = current >= 0 ? current : (delta > 0 ? -1 : 0);
  const step = delta >= 0 ? 1 : -1;
  const next = ((base + step) % count + count) % count;
  return loadProjectSong(liveProject.songs[next].id);
}

async function selectProjectSongByIndex(index) {
  if (!liveProject || projectSongBusy) return false;
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= liveProject.songs.length) return false;
  return loadProjectSong(liveProject.songs[i].id);
}

function currentSceneSnapshot(nameInput, index) {
  const loop = engine.initialized && engine.loaded ? engine.getLoop() : null;
  return normalizeProjectScene({
    id: uid('scene'),
    name: typeof nameInput === 'string' && nameInput.trim() ? nameInput.trim().slice(0, 60) : `Scene ${index + 1}`,
    createdAt: Date.now(),
    mix: mixerSnapshot(),
    quantize: state.quantize,
    loop: loop ? { start: loop.start, end: loop.end } : null,
    cues: state.cues.map((c) => (Number.isFinite(c) && c >= 0 ? c : null)),
    pads: state.padConfigs,
    activeBank: state.activeBank,
    activeTarget: state.activeTarget
  }, index);
}

async function captureProjectScene(nameInput) {
  if (!engine.loaded || !state.currentTrack) { toast('Load a track first.', 'error'); return null; }
  if (projectSongBusy) return null;
  if (!liveProject) liveProject = createEmptyProject();
  let song = activeProjectSong();
  if (!song || !songTrackMatchesCurrent(song)) {
    song = captureCurrentProjectSong({ persist: false, render: false });
    if (!song) { toast('Could not add this song to the project.', 'error'); return null; }
  } else {
    const updated = captureCurrentProjectSong({ persist: false, render: false });
    if (updated) song = updated;
  }
  if (song.scenes.length >= MAX_PROJECT_SCENES) {
    toast(`This song already has ${MAX_PROJECT_SCENES} scenes. Delete one before capturing another.`, '', 3800);
    renderProjectUI();
    return null;
  }
  let name = typeof nameInput === 'string' ? nameInput.trim() : '';
  if (!name) {
    const proposed = window.prompt('Name this scene:', `Scene ${song.scenes.length + 1}`);
    if (proposed === null) { renderProjectUI(); return null; }
    name = proposed.trim();
  }
  if (!name) { toast('Enter a scene name.', 'error'); renderProjectUI(); return null; }
  const scene = currentSceneSnapshot(name.slice(0, 60), song.scenes.length);
  song.scenes.push(scene);
  song.activeScene = song.scenes.length - 1;
  persistLiveProject();
  renderProjectUI();
  toast(`Scene “${scene.name}” captured`, 'ok', 2600);
  return scene;
}

async function launchProjectScene(index) {
  if (projectSongBusy) return false;
  const song = activeProjectSong();
  if (!song) { toast('No song selected in the project.', '', 2600); return false; }
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= song.scenes.length) return false;
  if (!engine.initialized || !engine.loaded) { toast('Tap Launch Studio and load a track first.', 'error', 3400); return false; }
  if (state.recording) { toast('Stop recording before launching scenes.', 'error'); return false; }
  if (!songTrackMatchesCurrent(song)) {
    toast(`Load song “${song.name}” before launching its scenes.`, '', 3200);
    return false;
  }
  projectSongBusy = true;
  renderProjectUI();
  try {
    const scene = song.scenes[i];
    liveProject.activeSongId = song.id;
    await applyProjectMixToCurrentTrack({
      ...scene,
      grid: { bpm: engine.bpm, beatOffset: engine.beatOffset }
    });
    song.activeScene = i;
    persistLiveProject();
    renderProjectUI();
    toast(`Launched scene “${scene.name}”`, 'ok', 2600);
    return true;
  } catch (err) {
    toast(`Could not launch scene “${song.scenes[i]?.name || i + 1}”: ${err.message || err}`, 'error', 5000);
    return false;
  } finally {
    projectSongBusy = false;
    renderProjectUI();
  }
}

async function launchSceneByOffset(delta) {
  const song = activeProjectSong();
  if (!song) { toast('No song selected in the project.', '', 2600); return false; }
  if (!song.scenes.length) { toast(`“${song.name}” has no scenes yet. Capture one first.`, '', 3200); return false; }
  if (!songTrackMatchesCurrent(song)) {
    toast(`Load song “${song.name}” before launching its scenes.`, '', 3200);
    return false;
  }
  const count = song.scenes.length;
  const hasActive = Number.isInteger(song.activeScene) && song.activeScene >= 0 && song.activeScene < count;
  let next;
  if (delta >= 0) next = hasActive ? (song.activeScene + 1) % count : 0;
  else next = hasActive ? (song.activeScene - 1 + count) % count : count - 1;
  return launchProjectScene(next);
}

function deleteProjectScene(index) {
  const song = activeProjectSong();
  if (!song || projectSongBusy) return;
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= song.scenes.length) return;
  const scene = song.scenes[i];
  if (!window.confirm(`Delete scene “${scene.name}”?`)) return;
  song.scenes.splice(i, 1);
  if (!song.scenes.length) song.activeScene = -1;
  else if (song.activeScene === i) song.activeScene = -1;
  else if (song.activeScene > i) song.activeScene -= 1;
  persistLiveProject();
  renderProjectUI();
  toast('Scene deleted');
}

function moveProjectScene(index, delta) {
  const song = activeProjectSong();
  if (!song || projectSongBusy) return;
  const i = Number(index);
  const j = i + Number(delta);
  if (!Number.isInteger(i) || !Number.isInteger(j) || i < 0 || j < 0 || i >= song.scenes.length || j >= song.scenes.length) return;
  const [scene] = song.scenes.splice(i, 1);
  song.scenes.splice(j, 0, scene);
  if (song.activeScene === i) song.activeScene = j;
  else if (i < song.activeScene && j >= song.activeScene) song.activeScene -= 1;
  else if (i > song.activeScene && j <= song.activeScene) song.activeScene += 1;
  persistLiveProject();
  renderProjectUI();
}

function renderProjectUI() {
  if (!dom.projectSongList && !dom.projectSceneList) return;
  const project = liveProject;
  const songs = project?.songs || [];
  const active = activeProjectSong();
  const activeId = project?.activeSongId || '';
  if (dom.projectSongPill) {
    dom.projectSongPill.textContent = project && songs.length
      ? `${songs.length} song${songs.length === 1 ? '' : 's'}${active ? ` · ${active.name}` : ''}`
      : project ? '0 songs' : 'No project';
    dom.projectSongPill.className = `status-pill${active ? ' on' : ''}`;
  }
  if (dom.projectNameInput && document.activeElement !== dom.projectNameInput) {
    dom.projectNameInput.value = project?.name || '';
  }
  if (dom.btnProjectSongAdd) dom.btnProjectSongAdd.disabled = projectSongBusy || !engine.loaded || !state.currentTrack;
  if (dom.btnProjectSongPrev) dom.btnProjectSongPrev.disabled = projectSongBusy || songs.length < 2;
  if (dom.btnProjectSongNext) dom.btnProjectSongNext.disabled = projectSongBusy || songs.length < 2;
  if (dom.projectSongList) {
    dom.projectSongList.innerHTML = '';
    if (!songs.length) {
      const p = document.createElement('p'); p.className = 'empty-note';
      p.textContent = 'No songs in this project yet. Load a track and tap Add Current Song.';
      dom.projectSongList.appendChild(p);
    } else {
      for (let i = 0; i < songs.length; i++) {
        const song = songs[i];
        const isActive = song.id === activeId;
        const row = document.createElement('div');
        row.className = `list-item project-song-item${isActive ? ' active' : ''}`;
        const art = document.createElement('div'); art.className = 'list-art project-art'; art.textContent = `S${i + 1}`;
        const main = document.createElement('div'); main.className = 'list-main';
        const strong = document.createElement('strong'); strong.textContent = song.name;
        const meta = document.createElement('span');
        const origin = song.track.origin === 'demo' ? 'Demo' : song.track.origin === 'server' ? 'Local server' : 'Offline Library';
        meta.textContent = [origin, `${song.scenes.length} scene${song.scenes.length === 1 ? '' : 's'}`, `${formatBpm(song.grid.bpm)} BPM`].join(' · ');
        main.appendChild(strong); main.appendChild(meta);
        const actions = document.createElement('div'); actions.className = 'list-actions';
        const load = document.createElement('button'); load.type = 'button'; load.className = 'mini-btn';
        load.textContent = isActive ? 'Reload' : 'Load'; load.dataset.songLoad = song.id; load.disabled = projectSongBusy;
        const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'mini-btn ghost';
        remove.textContent = 'Remove'; remove.dataset.songRemove = song.id; remove.disabled = projectSongBusy;
        actions.appendChild(load); actions.appendChild(remove);
        row.appendChild(art); row.appendChild(main); row.appendChild(actions);
        dom.projectSongList.appendChild(row);
      }
    }
  }
  if (dom.projectSceneSongName) dom.projectSceneSongName.textContent = active ? active.name : 'No song selected';
  if (dom.btnSceneSave) dom.btnSceneSave.disabled = projectSongBusy || !engine.loaded || !state.currentTrack || !active;
  if (dom.btnScenePrev) dom.btnScenePrev.disabled = projectSongBusy || !active || active.scenes.length < 2;
  if (dom.btnSceneNext) dom.btnSceneNext.disabled = projectSongBusy || !active || active.scenes.length < 2;
  if (dom.projectSceneList) {
    dom.projectSceneList.innerHTML = '';
    if (!active) {
      const p = document.createElement('p'); p.className = 'empty-note';
      p.textContent = 'Add or load a song in the project to see and capture its scene chain.';
      dom.projectSceneList.appendChild(p);
    } else if (!active.scenes.length) {
      const p = document.createElement('p'); p.className = 'empty-note';
      p.textContent = `“${active.name}” has no scenes yet. Capture a scene to store the current mix, FX, loop, cues and pad banks.`;
      dom.projectSceneList.appendChild(p);
    } else {
      for (let i = 0; i < active.scenes.length; i++) {
        const scene = active.scenes[i];
        const isActive = i === active.activeScene;
        const row = document.createElement('div');
        row.className = `list-item project-scene-item${isActive ? ' active' : ''}`;
        const art = document.createElement('div'); art.className = 'list-art project-art'; art.textContent = `C${i + 1}`;
        const main = document.createElement('div'); main.className = 'list-main';
        const strong = document.createElement('strong'); strong.textContent = scene.name;
        const meta = document.createElement('span');
        const cueCount = scene.cues.filter((c) => Number.isFinite(c)).length;
        meta.textContent = [`Scene ${i + 1}`, scene.loop ? 'Loop saved' : 'No loop', `${cueCount} cue${cueCount === 1 ? '' : 's'}`, `${formatBpm(active.grid.bpm)} BPM`].join(' · ');
        main.appendChild(strong); main.appendChild(meta);
        const actions = document.createElement('div'); actions.className = 'list-actions';
        const launch = document.createElement('button'); launch.type = 'button'; launch.className = 'mini-btn';
        launch.textContent = isActive ? 'Relaunch' : 'Launch'; launch.dataset.sceneLaunch = String(i); launch.disabled = projectSongBusy;
        const up = document.createElement('button'); up.type = 'button'; up.className = 'mini-btn ghost';
        up.textContent = '↑'; up.dataset.sceneUp = String(i); up.title = 'Move scene earlier'; up.setAttribute('aria-label', `Move ${scene.name} earlier`);
        up.disabled = projectSongBusy || i === 0;
        const down = document.createElement('button'); down.type = 'button'; down.className = 'mini-btn ghost';
        down.textContent = '↓'; down.dataset.sceneDown = String(i); down.title = 'Move scene later'; down.setAttribute('aria-label', `Move ${scene.name} later`);
        down.disabled = projectSongBusy || i === active.scenes.length - 1;
        const del = document.createElement('button'); del.type = 'button'; del.className = 'mini-btn ghost';
        del.textContent = 'Delete'; del.dataset.sceneDelete = String(i); del.disabled = projectSongBusy;
        actions.appendChild(launch); actions.appendChild(up); actions.appendChild(down); actions.appendChild(del);
        row.appendChild(art); row.appendChild(main); row.appendChild(actions);
        dom.projectSceneList.appendChild(row);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Portable project files (.prs.json)                                  */
/* ------------------------------------------------------------------ */
function buildProjectFile() {
  const loaded = Boolean(engine.loaded && state.currentTrack);
  if (loaded) captureCurrentProjectSong({ persist: false, render: false });
  const projectSnapshot = liveProject ? normalizeLiveProject(liveProject) : null;
  const song = projectSnapshot
    ? projectSnapshot.songs.find((s) => s.id === projectSnapshot.activeSongId) || null
    : null;
  const tr = loaded ? currentProjectTrackRef() : (song?.track || null);
  const loop = loaded && engine.initialized ? engine.getLoop() : null;
  const loopSnap = loaded ? (loop ? { start: loop.start, end: loop.end } : null) : (song?.loop || null);
  const mix = loaded ? mixerSnapshot() : (song?.mix || defaultMixSnapshot());
  const quantize = loaded ? state.quantize : (song ? song.quantize : state.quantize);
  const cues = loaded
    ? state.cues.map((c) => (Number.isFinite(c) ? c : null))
    : (song ? deepClone(song.cues) : state.cues.map((c) => (Number.isFinite(c) ? c : null)));
  return {
    format: 'prs-project',
    version: 3,
    app: 'Pocket Remix Studio',
    exportedAt: new Date().toISOString(),
    notes: 'Audio is not embedded. Track references, stem-cache hints, per-song state and scene chains are used when the audio is available on this device.',
    track: tr,
    grid: loaded
      ? {
        bpm: engine.initialized ? engine.bpm : state.bpm,
        beatOffset: engine.initialized ? engine.beatOffset : state.beatOffset
      }
      : (song?.grid || { bpm: state.bpm, beatOffset: state.beatOffset }),
    mix,
    quantize,
    loop: loopSnap,
    cues,
    pads: loaded ? deepClone(state.padConfigs) : (song ? deepClone(song.pads) : deepClone(state.padConfigs)),
    activeBank: loaded ? state.activeBank : (song?.activeBank || state.activeBank),
    activeTarget: loaded ? state.activeTarget : (song?.activeTarget || state.activeTarget),
    mode: state.mode,
    prefs: {
      mode: state.mode, quantize: state.quantize, splitMode: state.splitMode, serverUrl: state.serverUrl
    },
    midi: midi ? midi.exportConfig() : null,
    sessions: deepClone(sessions),
    project: projectSnapshot && projectSnapshot.songs.length ? projectSnapshot : null
  };
}

async function exportProjectFile() {
  try {
    const project = buildProjectFile();
    const blob = new Blob([JSON.stringify(project, null, 2)], { type: 'application/json' });
    const slug = slugify(state.currentTrack?.name || 'pocket-remix') || 'pocket-remix';
    const date = new Date().toISOString().slice(0, 10);
    const filename = `pocket-remix-${slug}-${date}.prs.json`;
    if (iosCanShare()) {
      const shared = await iosShareBlob(blob, filename, { mime: 'application/json' });
      if (!shared) throw new Error('The native Share sheet could not open that file.');
      toast('Project ready to share as a portable .prs.json file', 'ok', 3200);
    } else {
      downloadBlob(blob, filename);
      toast('Project exported as a portable .prs.json file', 'ok', 3200);
    }
  } catch (err) {
    toast(`Could not export the project: ${err.message || err}`, 'error', 5000);
  }
}

function persistPrefsFromProject() {
  try {
    localStorage.setItem(LS.mode, state.mode);
    localStorage.setItem(LS.quantize, String(state.quantize));
    localStorage.setItem(LS.splitMode, state.splitMode);
    if (state.serverUrl) localStorage.setItem(LS.serverUrl, state.serverUrl);
    else localStorage.removeItem(LS.serverUrl);
  } catch (_) { /* ignore */ }
}

function applyPrefsFromProject(rawPrefs) {
  const prefs = rawPrefs && typeof rawPrefs === 'object' ? rawPrefs : {};
  if (prefs.mode === 'advanced' || prefs.mode === 'beginner') setMode(prefs.mode, { save: false });
  const q = Number(prefs.quantize);
  if (Number.isFinite(q)) state.quantize = clamp(q, 0, 8);
  if (prefs.splitMode === 'server' || prefs.splitMode === 'instant') state.splitMode = prefs.splitMode;
  let serverChanged = false;
  if (typeof prefs.serverUrl === 'string') {
    let url = '';
    if (prefs.serverUrl.trim()) {
      try { url = normalizeServerUrl(prefs.serverUrl); }
      catch (_) { url = state.serverUrl; }
    }
    serverChanged = url !== state.serverUrl;
    state.serverUrl = url;
  }
  persistPrefsFromProject();
  if (dom.settingsSplitMode) dom.settingsSplitMode.value = state.splitMode;
  if (dom.splitModeSelect) dom.splitModeSelect.value = state.splitMode;
  if (dom.quantizeSelect) dom.quantizeSelect.value = String(state.quantize);
  if (dom.settingsQuantize) dom.settingsQuantize.value = String(state.quantize);
  if (dom.serverUrlInput) dom.serverUrlInput.value = state.serverUrl;
  if (dom.settingsServerUrl) dom.settingsServerUrl.value = state.serverUrl;
  if (engine.initialized) engine.setQuantize(state.quantize);
  updateSplitModeHelp();
  if (serverChanged) {
    state.serverOk = false; state.serverHealth = null; state.serverLibrary = []; state.aiQueue = [];
    state.serverCache = emptyServerCache(); state.cacheRefreshPromise = null;
    renderAiQueue(); renderServerLibrary([], ''); renderCacheUI(); updateServerUI();
    if (state.serverUrl) testServer(false, { loadLibrary: true });
  } else if (state.serverUrl && !state.serverOk) {
    testServer(false, { loadLibrary: true });
  }
}

async function applyProjectMixToCurrentTrack(project) {
  if (!engine.loaded) throw new Error('No track is loaded.');
  const grid = project.grid && typeof project.grid === 'object' ? project.grid : {};
  const bpm = clamp(Number(grid.bpm) || engine.bpm || 100, 40, 240);
  engine.setBeatGrid(bpm, Number(grid.beatOffset) || 0);
  state.bpm = engine.bpm;
  state.beatOffset = engine.beatOffset;
  const q = Number(project.quantize);
  state.quantize = Number.isFinite(q) ? clamp(q, 0, 8) : state.quantize;
  engine.setQuantize(state.quantize);
  state.padConfigs = normalizePadConfigsForState(project.pads);
  savePadConfigs();
  state.activeBank = BANKS.includes(project.activeBank) ? project.activeBank : 'loops';
  state.activeTarget = TARGETS.includes(project.activeTarget) ? project.activeTarget : 'mix';
  state.cues = Array(8).fill(null).map((_, i) => {
    const v = project.cues?.[i];
    return Number.isFinite(v) && v >= 0 && v <= engine.duration ? v : null;
  });
  state.samples = Array(8).fill(null);
  state.sampleCaptureMode = false;
  state.activeLoopPad = null;
  state.loopEditMode = false;
  state.loopIn = null;
  state.loopOut = null;
  applySnapshot(project.mix || mixerSnapshot(), { clearIso: true });
  if (engine.getLoop()) engine.clearLoop();
  const loop = project.loop;
  if (loop && Number.isFinite(loop.start) && Number.isFinite(loop.end) &&
      loop.start >= 0 && loop.end > loop.start + 0.05 && loop.end <= engine.duration + 0.05) {
    await engine.activateLoopRegion(clamp(loop.start, 0, engine.duration), clamp(loop.end, 0, engine.duration), { playIfPaused: false });
  }
  historyStack = [];
  redoStack = [];
  historyGesture = { key: '', time: 0 };
  updateUndoButton();
  if (dom.quantizeSelect) dom.quantizeSelect.value = String(state.quantize);
  if (dom.settingsQuantize) dom.settingsQuantize.value = String(state.quantize);
  try { localStorage.setItem(LS.quantize, String(state.quantize)); } catch (_) { /* ignore */ }
  renderPads();
  renderFxGrid();
  syncMixerControlsToState();
  refreshTrackUI();
  refreshBpmUI();
  refreshTransportUI();
  updateLoopUI();
  state.waveDirty = true;
}

function projectNeedsAnotherTrack(project) {
  const tr = project.track;
  const cur = state.currentTrack;
  if (!tr) return false;
  if (tr.origin === 'demo') return cur?.origin !== 'demo';
  if (!cur) return true;
  if (cur.origin === 'demo') return true;
  if (tr.offlineId && cur.offlineId) return tr.offlineId !== cur.offlineId;
  if (tr.hash && cur.hash) return tr.hash !== cur.hash;
  if (tr.serverPath && cur.serverPath) return tr.serverPath !== cur.serverPath;
  return false;
}

async function maybeApplyPendingProject() {
  if (!pendingProject || !state.launched || !engine.loaded) return false;
  const project = pendingProject;
  if (projectNeedsAnotherTrack(project)) return false;
  pendingProject = null;
  try {
    await applyProjectMixToCurrentTrack(project);
    if (liveProject) {
      const active = activeProjectSong();
      if (active && songTrackMatchesCurrent(active)) {
        captureCurrentProjectSong({ persist: false, render: false });
        persistLiveProject();
      }
      renderProjectUI();
    }
    toast('Imported project settings applied to the loaded track.', 'ok', 3800);
    return true;
  } catch (err) {
    pendingProject = project;
    toast(`Could not apply the imported project: ${err.message || err}`, 'error', 5200);
    return false;
  }
}

async function applyImportedProject(project) {
  if (!project || project.format !== 'prs-project') throw new Error('Not a Pocket Remix Studio project file.');
  if (Number(project.version) > 3) throw new Error('This project was created by a newer app version.');
  if (project.midi && midi) {
    if (!midi.importConfig(project.midi)) throw new Error('The MIDI section of this project could not be imported.');
    renderMidiUI(midi.getSnapshot());
  }
  applyPrefsFromProject(project.prefs);
  if (Array.isArray(project.sessions)) {
    sessions = project.sessions
      .filter((s) => s && s.id && s.name && s.track && s.mix)
      .slice(0, 30);
    persistSessions();
    renderSessionList();
  }

  // v3 projects carry an ordered song list and per-song scene chains. Legacy v2
  // files only have top-level single-song fields and import as a one-song project.
  let importedLive = null;
  const hasProjectSongs = Boolean(project.project && typeof project.project === 'object' &&
    Array.isArray(project.project.songs) &&
    project.project.songs.some((s) => s && typeof s === 'object' && s.track && typeof s.track === 'object'));
  if (hasProjectSongs) {
    importedLive = normalizeLiveProject(project.project);
  } else if (project.track && typeof project.track === 'object') {
    const legacySong = normalizeProjectSong({
      id: uid('song'),
      name: String(project.track.name || 'Song 1').slice(0, 60) || 'Song 1',
      track: project.track,
      grid: project.grid,
      mix: project.mix,
      quantize: project.quantize,
      loop: project.loop,
      cues: project.cues,
      pads: project.pads,
      activeBank: project.activeBank,
      activeTarget: project.activeTarget,
      scenes: [],
      activeScene: -1
    }, 0);
    importedLive = normalizeLiveProject({
      name: legacySong.name || 'Imported Project',
      songs: [legacySong],
      activeSongId: legacySong.id
    });
  }
  if (importedLive && importedLive.songs.length) {
    liveProject = importedLive;
    persistLiveProject();
  }
  renderProjectUI();

  // Apply the active song's fields through the existing single-track import flow.
  const activeSong = importedLive ? activeProjectSong() : null;
  const effectiveProject = activeSong ? {
    ...project,
    track: activeSong.track,
    grid: activeSong.grid,
    mix: activeSong.mix,
    quantize: activeSong.quantize,
    loop: activeSong.loop,
    cues: activeSong.cues,
    pads: activeSong.pads,
    activeBank: activeSong.activeBank,
    activeTarget: activeSong.activeTarget
  } : project;

  if (!state.launched || !engine.initialized) {
    pendingProject = effectiveProject;
    toast('Project imported. Tap Launch Studio to apply it.', 'ok', 5200);
    return;
  }
  const tr = effectiveProject.track;
  if (!engine.loaded && tr?.origin === 'demo') {
    await loadDemoTrack();
  }
  if (!engine.loaded || projectNeedsAnotherTrack(effectiveProject)) {
    pendingProject = effectiveProject;
    const name = tr?.name || state.currentTrack?.name || 'the track';
    toast(tr?.origin === 'demo'
      ? 'Project imported. Load the demo track to apply its mix, cues and loop.'
      : `Project imported. Load “${name}” to apply its mix, cues and loop.`, 'ok', 5200);
    return;
  }
  await applyProjectMixToCurrentTrack(effectiveProject);
  if (importedLive) {
    liveProject.activeSongId = activeSong?.id || liveProject.activeSongId;
    captureCurrentProjectSong({ persist: false, render: false });
    persistLiveProject();
    renderProjectUI();
  }
  toast('Project restored onto the loaded track. Audio is not embedded in .prs.json.', 'ok', 5000);
}

async function importProjectFile(file) {
  if (!file) return;
  let project;
  try {
    const text = await file.text();
    project = JSON.parse(text);
  } catch (err) {
    throw new Error('That file is not valid JSON.');
  }
  await applyImportedProject(project);
}

async function loadSession(session) {
  if (!engine.initialized) { toast('Tap Launch Studio first.'); return; }
  if (state.recording) { toast('Stop recording before reloading a session.'); return; }
  showProcessing('RELOADING SESSION', 'Restoring your remix', session.name, 4, 'Fetching the source track, then restoring mixer, FX, cues and loop…');
  try {
    await reloadSessionTrack(session);
    await applySessionState(session);
    hideProcessing();
    toast(`Reloaded session “${session.name}”. Press Play.`, 'ok', 3500);
  } catch (err) {
    hideProcessing();
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Live recording + WAV export                                         */
/* ------------------------------------------------------------------ */
function slugify(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 42);
}

function refreshShareLabels() {
  if (dom.btnProjectExport) dom.btnProjectExport.textContent = iosCanShare() ? 'Share Project' : 'Export Project';
}

async function shareLatestTake(take) {
  if (!take || !take.blob) return;
  if (!iosCanShare()) { downloadBlob(take.blob, take.filename); return; }
  try {
    const shared = await iosShareBlob(take.blob, take.filename, { mime: take.mime });
    if (!shared) throw new Error('The native Share sheet could not open that file.');
  } catch (err) {
    toast(err.message || 'Could not share that audio file.', 'error', 5200);
  }
}

function renderLatestTake() {
  refreshShareLabels();
  const wrap = dom.recordingResult;
  if (!wrap) return;
  wrap.innerHTML = '';
  const take = state.latestTake;
  if (!take) {
    const p = document.createElement('p'); p.className = 'empty-note'; p.textContent = 'No take yet. Record a performance or export a WAV.'; wrap.appendChild(p); return;
  }
  const head = document.createElement('div'); head.className = 'list-item compact';
  const main = document.createElement('div'); main.className = 'list-main';
  const strong = document.createElement('strong'); strong.textContent = take.label;
  const meta = document.createElement('span');
  meta.textContent = [take.filename, fmtBytes(take.size), take.duration ? fmtTime(take.duration) : ''].filter(Boolean).join(' · ');
  main.appendChild(strong); main.appendChild(meta);
  const badge = document.createElement('span'); badge.className = `status-chip ${take.kind === 'export' ? 'done' : 'processing'}`; badge.textContent = take.kind === 'export' ? 'WAV' : (fileExtForMime(take.mime).toUpperCase());
  head.appendChild(main); head.appendChild(badge);
  wrap.appendChild(head);
  const audio = document.createElement('audio');
  audio.controls = true; audio.preload = 'metadata'; audio.src = take.url;
  wrap.appendChild(audio);
  const row = document.createElement('div'); row.className = 'button-row';
  const canShare = iosCanShare();
  const dl = document.createElement('button'); dl.type = 'button'; dl.className = 'primary-btn';
  dl.textContent = canShare ? 'Share audio file' : 'Download audio file';
  dl.addEventListener('click', () => {
    if (iosCanShare()) shareLatestTake(take);
    else downloadBlob(take.blob, take.filename);
  });
  row.appendChild(dl);
  wrap.appendChild(row);
}

function presentTake(blob, info = {}) {
  if (state.latestTake?.url) URL.revokeObjectURL(state.latestTake.url);
  if (!blob || !blob.size) { toast('The recording was empty.', 'error'); return; }
  const ext = info.ext || fileExtForMime(blob.type || info.mime || '') || 'm4a';
  const slug = slugify(state.currentTrack?.name || 'pocket-remix') || 'pocket-remix';
  const kind = info.kind || 'live';
  const filename = info.filename || `pocket-remix-${slug}-${kind === 'export' ? 'mix' : 'take'}-${Date.now()}.${ext}`;
  const url = URL.createObjectURL(blob);
  state.latestTake = {
    blob, url, filename, kind, size: blob.size, mime: blob.type || info.mime || '',
    label: info.label || (kind === 'export' ? 'WAV export' : 'Live remix take'),
    duration: info.duration || 0
  };
  renderLatestTake();
  const canShare = iosCanShare();
  const msg = kind === 'export'
    ? `WAV export ready. Tap ${canShare ? 'Share' : 'Download'} in Sessions.`
    : (canShare ? 'Live take captured. Open Sessions to share.' : 'Live take captured. Open Sessions to download.');
  dom.recordStatus.textContent = msg;
  dom.recordStatus2.textContent = msg;
}

function updateRecordButtons() {
  const recording = Boolean(state.recording);
  for (const btn of [dom.btnRecord, dom.btnRecord2]) {
    if (!btn) continue;
    btn.classList.toggle('recording', recording);
    btn.setAttribute('aria-pressed', String(recording));
  }
  if (dom.recordLabel) dom.recordLabel.textContent = recording ? 'Stop Recording' : 'Record live remix';
  if (dom.recordLabel2) dom.recordLabel2.textContent = recording ? 'Stop Recording' : 'Record live remix';
  if (!recording && dom.recordStatus && /^Recording live/.test(dom.recordStatus.textContent)) dom.recordStatus.textContent = 'Ready to capture your performance';
  if (!recording && dom.recordStatus2 && /^Recording live/.test(dom.recordStatus2.textContent)) dom.recordStatus2.textContent = 'Ready to capture your performance';
}

function updateRecordTick() {
  if (!state.recording) return;
  const now = performance.now();
  if (now - lastRecordUiTs < 180) return;
  lastRecordUiTs = now;
  const elapsed = (Date.now() - state.recordStartedAt) / 1000;
  const msg = `Recording live · ${fmtTime(elapsed)} · master output`;
  dom.recordStatus.textContent = msg;
  dom.recordStatus2.textContent = msg;
}

async function startRecording() {
  if (state.recording) return;
  if (!engine.initialized || !engine.loaded) { toast('Load a track first.', 'error'); return; }
  if (!engine.mediaDest) { toast('Live audio capture is not available in this browser. Use Export WAV instead.', 'error'); return; }
  if (typeof MediaRecorder === 'undefined') { toast('MediaRecorder is not available in this browser. Use Export WAV instead.', 'error', 4800); return; }
  try { await engine.ensureRunning(); } catch (_) { /* continue and report below */ }
  const mime = chooseAudioMime();
  let recorder;
  try {
    recorder = mime ? new MediaRecorder(engine.mediaDest.stream, { mimeType: mime, audioBitsPerSecond: 192000 }) : new MediaRecorder(engine.mediaDest.stream);
  } catch (err) {
    try { recorder = new MediaRecorder(engine.mediaDest.stream); }
    catch (err2) { toast('This browser refused to start audio recording. Use Export WAV instead.', 'error', 5000); return; }
  }
  const rec = { recorder, chunks: [], mime: recorder.mimeType || mime || 'audio/mp4', startedAt: Date.now() };
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
  recorder.onerror = (e) => {
    const err = e.error || e;
    toast(`Recording error: ${err.message || 'unknown error'}`, 'error', 5000);
    if (state.recording === rec) { state.recording = null; updateRecordButtons(); }
  };
  recorder.onstop = () => {
    try {
      const blob = new Blob(rec.chunks, { type: rec.mime || 'audio/mp4' });
      if (!blob.size) { dom.recordStatus.textContent = 'Recording produced no audio.'; dom.recordStatus2.textContent = 'Recording produced no audio.'; return; }
      presentTake(blob, { kind: 'live', label: 'Live remix take', mime: rec.mime });
    } catch (err) {
      toast('Could not finish the recording: ' + (err.message || err), 'error', 5000);
    }
  };
  state.recording = rec;
  state.recordStartedAt = Date.now();
  lastRecordUiTs = 0;
  try { recorder.start(250); }
  catch (err) { state.recording = null; toast('Could not start recording: ' + (err.message || err), 'error', 5000); return; }
  updateRecordButtons();
  updateRecordTick();
  if (!engine.playing) {
    engine.play().catch((err) => {
      toast('Playback could not start for recording: ' + (err.message || err), 'error', 5000);
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch (_) { /* ignore */ }
    });
  }
  toast('Recording live from the master output. Tap Stop Recording when finished.', 'ok', 3200);
}

function stopRecording() {
  if (!state.recording) return;
  const rec = state.recording;
  state.recording = null;
  state.recordStartedAt = 0;
  updateRecordButtons();
  dom.recordStatus.textContent = 'Finishing recording…';
  dom.recordStatus2.textContent = 'Finishing recording…';
  try {
    if (rec.recorder.state === 'recording') {
      try { rec.recorder.requestData(); } catch (_) { /* some implementations don't support requestData */ }
      // Give the final requestData chunk a moment to arrive before stopping.
      setTimeout(() => {
        try { if (rec.recorder.state !== 'inactive') rec.recorder.stop(); }
        catch (err) { toast('Could not stop the recorder: ' + (err.message || err), 'error', 5000); }
      }, 70);
    } else if (rec.recorder.state !== 'inactive') rec.recorder.stop();
    else if (rec.chunks.length) rec.recorder.onstop?.();
    else { dom.recordStatus.textContent = 'Recording produced no audio.'; dom.recordStatus2.textContent = 'Recording produced no audio.'; }
  } catch (err) {
    toast('Could not stop the recorder: ' + (err.message || err), 'error', 5000);
  }
}

async function toggleRecording() {
  if (state.recording) stopRecording();
  else await startRecording();
}

async function exportWavFromUI() {
  if (!engine.initialized || !engine.loaded) { toast('Load a track first.', 'error'); return; }
  if (state.recording) { toast('Stop recording before exporting.', 'error'); return; }
  const loop = engine.getLoop();
  showProcessing('RENDERING WAV', loop ? 'Bouncing 4 loop repeats' : 'Bouncing the full mix', 'Rendering offline with your fader/mute/solo state, master EQ, limiter and FX racks…', 18, 'Offline bitcrusher uses amplitude quantization; live playback uses the full bit + downsample worklet. Delay/echo/reverb and filter tails are included.');
  await tick();
  let percent = 18;
  const timer = setInterval(() => {
    percent = Math.min(86, percent + (percent < 50 ? 4 : 2));
    setProcessing({ percent, detail: percent < 55 ? 'Rendering stems through the FX racks…' : 'Applying key-lock pitch compensation and safety normalization…' });
  }, 420);
  try {
    const result = await engine.exportWav({ loopRepeats: 4 });
    clearInterval(timer);
    hideProcessing();
    const slug = slugify(state.currentTrack?.name || 'pocket-remix') || 'pocket-remix';
    presentTake(result.blob, {
      kind: 'export', label: loop ? `WAV bounce · ${result.repeats} loops` : 'WAV export', duration: result.duration,
      filename: `pocket-remix-${slug}-mix-${Date.now()}.wav`, mime: 'audio/wav', ext: 'wav'
    });
    switchView('sessions');
    toast(`WAV export ready. Tap ${iosCanShare() ? 'Share' : 'Download'} in Sessions.`, 'ok', 4200);
  } catch (err) {
    clearInterval(timer);
    hideProcessing();
    toast(err.message || 'Offline WAV export failed.', 'error', 5500);
  }
}

/* ------------------------------------------------------------------ */
/* Spotify UI                                                          */
/* ------------------------------------------------------------------ */
function runSpotifyAction(fn, successMessage = '') {
  return Promise.resolve().then(fn).then(() => {
    if (successMessage) toast(successMessage, 'ok');
    setTimeout(() => { if (spotify?.isAuthenticated()) spotify.getPlaybackState().catch(() => {}); }, 650);
  }).catch((err) => {
    toast(err.message || 'Spotify request failed.', 'error', 5200);
  });
}

function loadSpotifyProfile() {
  if (!spotify?.isAuthenticated() || state.spotifyProfile || spotifyProfilePromise || state.spotifyProfileAttempted) return;
  state.spotifyProfileAttempted = true;
  spotifyProfilePromise = spotify.getProfile().then((p) => {
    state.spotifyProfile = {
      display_name: p.display_name || p.id || 'Spotify user',
      email: p.email || '',
      country: p.country || '',
      product: p.product || ''
    };
    renderSpotifyUI(spotify.snapshot());
  }).catch((err) => { console.warn('Spotify profile', err); })
    .finally(() => { spotifyProfilePromise = null; });
}

async function refreshSpotifyDevices() {
  if (!spotify?.isAuthenticated()) return;
  if (state.spotifyDevicesBusy) return;
  state.spotifyDevicesBusy = true;
  try { await spotify.listDevices(); state.spotifyDevicesError = ''; }
  catch (err) { state.spotifyDevicesError = err.message || String(err); }
  finally { state.spotifyDevicesBusy = false; state.spotifyDevicesFetched = true; }
}

function updateSpotifyTabs() {
  for (const btn of dom.spBrowseTabs.querySelectorAll('.pad-bank-btn')) {
    btn.classList.toggle('active', btn.dataset.sptab === state.spotifyBrowseTab);
  }
  dom.spSearchRow.hidden = state.spotifyBrowseTab !== 'search';
}

function renderSpotifyList(emptyMessage = '') {
  if (!dom.spList) return;
  dom.spList.innerHTML = '';
  if (emptyMessage) {
    const p = document.createElement('p'); p.className = 'empty-note'; p.textContent = emptyMessage; dom.spList.appendChild(p); return;
  }
  if (state.spotifyPlaylistBack && state.spotifyListTitle) {
    const head = document.createElement('div'); head.className = 'list-item compact';
    const main = document.createElement('div'); main.className = 'list-main';
    const strong = document.createElement('strong'); strong.textContent = state.spotifyListTitle;
    const sub = document.createElement('span'); sub.textContent = 'Choose a track to play from there onward';
    main.appendChild(strong); main.appendChild(sub);
    const actions = document.createElement('div'); actions.className = 'list-actions';
    const back = document.createElement('button'); back.type = 'button'; back.className = 'mini-btn'; back.textContent = 'Back';
    back.addEventListener('click', () => switchSpotifyTab('playlists'));
    actions.appendChild(back);
    head.appendChild(main); head.appendChild(actions);
    dom.spList.appendChild(head);
  }
  if (!state.spotifyList.length) {
    const p = document.createElement('p'); p.className = 'empty-note'; p.textContent = 'Nothing here yet. Choose a playlist, liked songs or search for a track.'; dom.spList.appendChild(p); return;
  }
  state.spotifyList.forEach((item, index) => {
    const row = document.createElement('div'); row.className = 'list-item';
    const art = document.createElement('div'); art.className = 'list-art';
    if (item.image) { const img = document.createElement('img'); img.src = item.image; img.alt = ''; img.loading = 'lazy'; art.appendChild(img); }
    else art.textContent = item.kind === 'playlist' ? 'PL' : (item.kind === 'episode' ? 'EP' : 'SP');
    const main = document.createElement('div'); main.className = 'list-main';
    const strong = document.createElement('strong'); strong.textContent = item.name || 'Untitled';
    const sub = document.createElement('span');
    if (item.kind === 'playlist') sub.textContent = `${item.owner || 'Spotify'} · ${item.trackCount || 0} tracks`;
    else sub.textContent = [item.artists, item.album].filter(Boolean).join(' · ') || 'Spotify';
    main.appendChild(strong); main.appendChild(sub);
    const actions = document.createElement('div'); actions.className = 'list-actions';
    if (item.kind === 'playlist') {
      const open = document.createElement('button'); open.type = 'button'; open.className = 'mini-btn ghost'; open.textContent = 'Open';
      open.addEventListener('click', () => { openSpotifyPlaylist(item).catch((err) => toast(err.message || 'Could not open that playlist.', 'error', 5000)); });
      const play = document.createElement('button'); play.type = 'button'; play.className = 'mini-btn'; play.textContent = 'Play';
      play.addEventListener('click', () => runSpotifyAction(() => spotify.playPlaylist(item.uri)));
      actions.appendChild(open); actions.appendChild(play);
    } else {
      const play = document.createElement('button'); play.type = 'button'; play.className = 'mini-btn'; play.textContent = 'Play';
      play.addEventListener('click', () => runSpotifyAction(() => spotify.playTracks(state.spotifyList, index)));
      actions.appendChild(play);
    }
    row.appendChild(art); row.appendChild(main); row.appendChild(actions);
    dom.spList.appendChild(row);
  });
}

async function openSpotifyPlaylist(item) {
  if (!spotify?.isAuthenticated()) { toast('Connect Spotify first.', 'error'); return; }
  if (state.spotifyLoading) return;
  state.spotifyLoading = true;
  state.spotifyList = []; state.spotifyListKind = ''; state.spotifyListTitle = '';
  dom.spList.innerHTML = '<p class="empty-note">Loading playlist…</p>';
  try {
    const tracks = await spotify.getPlaylistTracks(item.id);
    state.spotifyList = tracks;
    state.spotifyListKind = 'tracks';
    state.spotifyListTitle = `${item.name} · ${item.owner || 'Spotify'}`;
    state.spotifyPlaylistBack = true;
    state.spotifyLoading = false;
    renderSpotifyList();
  } catch (err) {
    state.spotifyLoading = false;
    renderSpotifyList(err.message || 'Could not load that playlist.');
    toast(err.message || 'Could not load that playlist.', 'error', 5000);
  }
}

async function loadSpotifyBrowseTab(tab, query = '') {
  if (!dom.spList) return;
  if (!spotify?.isAuthenticated()) {
    state.spotifyList = []; state.spotifyListKind = ''; state.spotifyListTitle = '';
    renderSpotifyList('Connect Spotify to browse your playlists, liked songs and search.');
    return;
  }
  if (spotifyBrowseLoading) return;
  spotifyBrowseLoading = true;
  state.spotifyLoading = true;
  state.spotifyPlaylistBack = false;
  state.spotifyList = []; state.spotifyListKind = ''; state.spotifyListTitle = '';
  const loadingLabel = tab === 'playlists' ? 'Loading your playlists…' : tab === 'liked' ? 'Loading your liked songs…' : 'Searching Spotify…';
  dom.spList.innerHTML = `<p class="empty-note">${loadingLabel}</p>`;
  try {
    let items, kind, title;
    if (tab === 'playlists') { items = await spotify.getPlaylists(); kind = 'playlists'; title = 'Your Playlists'; }
    else if (tab === 'liked') { items = await spotify.getLikedTracks(); kind = 'tracks'; title = 'Liked Songs'; }
    else { items = await spotify.searchTracks(query); kind = 'tracks'; title = `Search: ${query}`; }
    state.spotifyList = items;
    state.spotifyListKind = kind;
    state.spotifyListTitle = title;
    state.spotifyLoading = false;
    spotifyBrowseLoading = false;
    renderSpotifyList();
  } catch (err) {
    state.spotifyLoading = false;
    spotifyBrowseLoading = false;
    state.spotifyList = [];
    renderSpotifyList(err.message || 'Spotify could not answer. Check your connection and try again.');
  }
}

function switchSpotifyTab(tab) {
  if (!['playlists', 'liked', 'search'].includes(tab)) return;
  state.spotifyBrowseTab = tab;
  state.spotifyPlaylistBack = false;
  updateSpotifyTabs();
  if (!spotify?.isAuthenticated()) {
    renderSpotifyList('Connect Spotify to browse your playlists, liked songs and search.');
    return;
  }
  if (tab === 'search') {
    if (dom.spSearchInput.value.trim()) loadSpotifyBrowseTab('search', dom.spSearchInput.value.trim());
    else { state.spotifyList = []; renderSpotifyList('Search for a track, artist or album. Playback stays in Spotify.'); dom.spSearchInput.focus(); }
    return;
  }
  loadSpotifyBrowseTab(tab);
}

function maybeLoadSpotifyBrowse() {
  if (!spotify?.isAuthenticated() || state.activeView !== 'spotify') return;
  if (spotifyBrowseLoading || state.spotifyAutoLoaded) return;
  if (state.spotifyBrowseTab === 'search' && !dom.spSearchInput.value.trim()) {
    renderSpotifyList('Search for a track, artist or album. Playback stays in Spotify.');
    return;
  }
  state.spotifyAutoLoaded = true;
  loadSpotifyBrowseTab(state.spotifyBrowseTab || 'playlists', dom.spSearchInput.value.trim());
}

function renderSpotifyUI(snap) {
  if (!dom.spotifyPill || !snap) return;
  const auth = Boolean(snap.authenticated);
  dom.spotifyPill.textContent = auth ? (snap.sdkReady ? 'SDK ready' : 'Connected') : 'Not connected';
  dom.spotifyPill.className = `status-pill ${auth ? (snap.sdkError ? 'warn' : 'on') : ''}`.trim();
  dom.btnSpotifyLogin.hidden = auth;
  dom.btnSpotifyLogout.hidden = !auth;
  if (document.activeElement !== dom.spotifyClientId) dom.spotifyClientId.value = snap.clientId || '';
  dom.spotifyRedirectUri.textContent = snap.redirectUri || (spotify ? spotify.getRedirectUri() : `${location.origin}${location.pathname}`);
  let detail;
  if (!auth) {
    detail = 'Premium account required for in-browser playback and playback control. Your own free Client ID is used; no secret and no paid API.';
  } else {
    const name = state.spotifyProfile?.display_name;
    const prod = state.spotifyProfile?.product;
    detail = name ? `Connected as ${name}${prod ? ` (${prod})` : ''}. ` : 'Connected via the official Web API. ';
    if (snap.sdkError) detail += `In-browser player: ${snap.sdkError}`;
    else if (snap.sdkReady) detail += 'In-browser player ready. Pick a track or tap Use This Browser.';
    else detail += 'Remote control uses the selected Spotify device. In-browser playback needs Premium and a supported browser.';
  }
  dom.spotifyAuthDetail.textContent = detail;

  const playback = snap.playback;
  if (!auth) {
    dom.spotifyDevicePill.textContent = 'Not connected';
    dom.spotifyDevicePill.className = 'status-pill';
  } else if (snap.usingLocalPlayer && snap.localActive) {
    dom.spotifyDevicePill.textContent = 'This browser'; dom.spotifyDevicePill.className = 'status-pill on';
  } else if (snap.usingLocalPlayer) {
    dom.spotifyDevicePill.textContent = 'This browser'; dom.spotifyDevicePill.className = 'status-pill warn';
  } else {
    const dev = (snap.devices || []).find((d) => d.id === snap.targetDeviceId);
    dom.spotifyDevicePill.textContent = dev?.name || playback?.deviceName || 'Active device';
    dom.spotifyDevicePill.className = `status-pill ${playback ? 'on' : ''}`.trim();
  }

  if (playback?.track) {
    dom.spNowTitle.textContent = playback.track.name || 'Spotify track';
    dom.spNowArtist.textContent = [playback.track.artists, playback.track.album].filter(Boolean).join(' · ') || 'Spotify';
    if (playback.track.image) { dom.spNowArt.style.backgroundImage = `url("${playback.track.image.replace(/"/g, '\\"')}")`; dom.spNowArt.textContent = ''; }
    else { dom.spNowArt.style.backgroundImage = ''; dom.spNowArt.textContent = 'SP'; }
    const pos = spotify ? spotify.getLivePosition() : playback.position;
    dom.spNowStatus.textContent = `${playback.paused ? 'PAUSED' : 'PLAYING'} · ${playback.deviceName || 'Spotify'} · ${fmtTime(pos)} / ${fmtTime(playback.duration || playback.track.duration_ms || 0)}`;
    dom.spPlay.textContent = playback.paused ? 'Play' : 'Pause';
    dom.spPlay.classList.toggle('playing', !playback.paused);
  } else {
    dom.spNowTitle.textContent = 'Nothing playing';
    dom.spNowArtist.textContent = auth ? 'Choose a track in Browse, or start Spotify on a device.' : 'Connect to control Spotify here.';
    dom.spNowArt.style.backgroundImage = ''; dom.spNowArt.textContent = 'SP';
    dom.spNowStatus.textContent = auth ? 'No active playback' : 'Not connected';
    dom.spPlay.textContent = 'Play';
    dom.spPlay.classList.remove('playing');
  }
  const disable = !auth;
  for (const btn of [dom.spPrev, dom.spPlay, dom.spNext, dom.spTransfer, dom.btnSpDevices]) if (btn) btn.disabled = disable;
  dom.spDeviceSelect.disabled = disable;
  dom.spPlay.disabled = disable;

  // Device selector
  const signatures = [];
  signatures.push('active');
  for (const d of (snap.devices || [])) signatures.push(`${d.id}:${d.name}:${d.active ? 1 : 0}`);
  if (snap.deviceId && !(snap.devices || []).some((d) => d.id === snap.deviceId)) signatures.push(`${snap.deviceId}:This browser (Pocket Remix Studio):${snap.localActive ? 1 : 0}`);
  const sig = JSON.stringify(signatures) + '|' + (snap.targetDeviceId || '');
  if (sig !== state.spDeviceSig) {
    state.spDeviceSig = sig;
    const select = dom.spDeviceSelect;
    select.innerHTML = '';
    const activeOpt = document.createElement('option'); activeOpt.value = 'active'; activeOpt.textContent = 'Active Spotify device'; select.appendChild(activeOpt);
    for (const d of (snap.devices || [])) {
      const o = document.createElement('option'); o.value = d.id; o.textContent = `${d.name}${d.active ? ' · active' : ''}${d.type ? ` (${d.type})` : ''}`; select.appendChild(o);
    }
    if (snap.deviceId && !(snap.devices || []).some((d) => d.id === snap.deviceId)) {
      const o = document.createElement('option'); o.value = snap.deviceId; o.textContent = 'This browser (Pocket Remix Studio)'; select.appendChild(o);
    }
    select.value = snap.targetDeviceId || 'active';
    if (![...select.options].some((o) => o.value === select.value)) select.value = 'active';
  }
}

function updateSpotifyProgress(ts) {
  if (state.activeView !== 'spotify' || !spotify?.isAuthenticated() || !dom.spNowStatus) return;
  if (ts - lastSpotifyUiTs < 450) return;
  lastSpotifyUiTs = ts;
  const snap = state.spotifySnap;
  if (snap?.playback?.track) {
    const pos = spotify.getLivePosition();
    dom.spNowStatus.textContent = `${snap.playback.paused ? 'PAUSED' : 'PLAYING'} · ${snap.playback.deviceName || 'Spotify'} · ${fmtTime(pos)} / ${fmtTime(snap.playback.duration || snap.playback.track.duration_ms || 0)}`;
  } else {
    dom.spNowStatus.textContent = 'No active playback';
  }
}

function handleSpotifyChange(snap) {
  const wasAuth = Boolean(state.spotifySnap?.authenticated);
  state.spotifySnap = snap;
  if (!dom.spotifyPill) return;
  if (snap.authenticated && !wasAuth) {
    state.spotifyAutoLoaded = false;
    state.spotifyList = []; state.spotifyListKind = ''; state.spotifyListTitle = '';
    state.spotifyPlaylistBack = false;
    state.spotifyProfile = null;
    state.spotifyProfileAttempted = false;
    state.spotifyDevicesFetched = false;
    state.spotifyDevicesError = '';
    renderSpotifyList('Loading your Spotify library…');
    refreshSpotifyDevices();
    loadSpotifyProfile();
    maybeLoadSpotifyBrowse();
    if (state.activeView === 'spotify') spotify.startPolling();
  } else if (!snap.authenticated) {
    state.spotifyAutoLoaded = false;
    state.spotifyList = []; state.spotifyListKind = ''; state.spotifyListTitle = '';
    state.spotifyProfile = null;
    state.spotifyProfileAttempted = false;
    state.spotifyDevicesFetched = false;
    state.spotifyDevicesError = '';
    renderSpotifyList('Connect Spotify to browse your playlists, liked songs and search.');
  } else if (snap.authenticated && !state.spotifyDevicesFetched && !state.spotifyDevicesBusy) {
    refreshSpotifyDevices();
  }
  renderSpotifyUI(snap);
  if (state.activeView === 'spotify') maybeLoadSpotifyBrowse();
}

/* ------------------------------------------------------------------ */
/* Settings + capabilities                                             */
/* ------------------------------------------------------------------ */
function setMode(mode, opts = {}) {
  state.mode = mode === 'advanced' ? 'advanced' : 'beginner';
  if (dom.app) dom.app.dataset.mode = state.mode;
  if (dom.btnMode) {
    dom.btnMode.textContent = state.mode === 'beginner' ? 'Beginner' : 'Advanced';
    dom.btnMode.title = state.mode === 'beginner' ? 'Switch to Advanced mode for fine controls' : 'Switch to Beginner mode for a simpler console';
    dom.btnMode.classList.toggle('active', state.mode === 'advanced');
  }
  if (dom.settingsAdvanced) dom.settingsAdvanced.checked = state.mode === 'advanced';
  if (opts.save !== false) { try { localStorage.setItem(LS.mode, state.mode); } catch (_) { /* ignore */ } }
}

function handleLiveInputChange(snapshot) {
  liveSnapshot = snapshot;
  renderLiveInputUI();
}

function renderLiveInputUI() {
  if (!dom.liveInputPill) return;
  const snap = liveSnapshot || { running: false, mode: 'idle', tone: 'idle', status: 'Idle.', level: 0 };
  dom.liveInputPill.textContent = snap.running ? 'Live' : 'Off';
  dom.liveInputPill.className = `status-pill${snap.running ? ' on' : (snap.tone === 'warn' ? ' warn' : '')}`;
  if (dom.liveInputStatus) dom.liveInputStatus.textContent = snap.status || 'Idle. Choose a source and tap Start live input.';
  if (dom.liveLevel) dom.liveLevel.value = Math.round(clamp(Number(snap.level) || 0, 0, 1) * 100);
  if (dom.btnLiveStart) dom.btnLiveStart.disabled = Boolean(snap.running);
  if (dom.btnLiveStop) dom.btnLiveStop.disabled = !snap.running && snap.mode === 'idle';
  if (dom.liveInputStats) {
    const bits = [
      `${snap.blocks || 0} blocks`, `${snap.dropped || 0} dropped`, `${snap.underruns || 0} underruns`,
      `${snap.latencyMs || 0} ms buffered ahead`, `${((snap.sampleRate || 0) / 1000).toFixed(1)} kHz`
    ];
    if (snap.streamMode === 'stems') bits.push('four stems on the PC');
    dom.liveInputStats.textContent = bits.join(' · ');
  }
  if (dom.btnLiveBenchmark) dom.btnLiveBenchmark.disabled = !state.serverUrl;
}

function liveSourceOptions(caps) {
  const options = [{ value: 'tone', label: 'Test tone · 220 Hz (no microphone or PC needed)', disabled: false }];
  for (const device of liveSnapshot?.devices || []) {
    options.push({
      value: `device:${device.deviceId}`,
      label: `Microphone · ${device.label}`,
      disabled: !caps.getUserMedia
    });
  }
  if (!(liveSnapshot?.devices || []).length) {
    options.push({
      value: 'device:',
      label: caps.getUserMedia ? 'Default microphone (tap Refresh sources to list devices)' : 'Microphone unavailable in this browser',
      disabled: !caps.getUserMedia
    });
  }
  for (const source of liveServerSources) {
    options.push({
      value: `server:${source.id}`,
      label: `PC · ${source.name}${source.detail ? ` · ${source.detail}` : ''}`,
      disabled: false
    });
  }
  return options;
}

async function refreshLiveSources() {
  if (!liveInput) return;
  const caps = liveInput.capabilities();
  await liveInput.refreshDevices();
  liveSnapshot = liveInput.snapshot();
  liveServerSources = [];
  liveServerNotes = [];
  if (state.serverUrl) {
    try {
      const info = await fetchLiveSources(state.serverUrl, { pageHttps: location.protocol === 'https:' });
      liveServerSources = info.sources;
      liveServerNotes = info.capabilities?.notes || [];
    } catch (err) {
      liveServerNotes = [err?.message || 'Could not list the PC live sources.'];
    }
  }
  if (dom.liveSourceSelect) {
    const previous = dom.liveSourceSelect.value;
    dom.liveSourceSelect.innerHTML = '';
    for (const option of liveSourceOptions(caps)) {
      const el = document.createElement('option');
      el.value = option.value;
      el.textContent = option.label;
      el.disabled = option.disabled;
      dom.liveSourceSelect.appendChild(el);
    }
    if ([...dom.liveSourceSelect.options].some((o) => o.value === previous && !o.disabled)) {
      dom.liveSourceSelect.value = previous;
    }
  }
  if (dom.liveStreamUrl && !dom.liveStreamUrl.value && state.serverUrl) {
    try { dom.liveStreamUrl.value = wsUrlForServer(state.serverUrl, { pageHttps: location.protocol === 'https:' }); } catch (_) { /* mixed-content hint only */ }
  }
  if (dom.liveServerNote) {
    dom.liveServerNote.textContent = liveServerSources.length
      ? `${liveServerSources.length} PC live source${liveServerSources.length === 1 ? '' : 's'} listed. Four-stem mode needs Demucs on your PC; the mix mode works without it.`
      : (liveServerNotes.length ? liveServerNotes.join(' ') : 'Connect the PC server to list its loopback and test-tone sources.');
  }
  renderLiveInputUI();
}

async function startLiveInput() {
  if (!liveInput) return;
  try {
    const value = dom.liveSourceSelect?.value || 'tone';
    if (value.startsWith('device:')) {
      liveSnapshot = await liveInput.startDevice(value.slice('device:'.length));
    } else if (value.startsWith('server:')) {
      if (!state.serverUrl) throw new Error('Set the PC server URL in Music → Local preprocessing server first.');
      const url = liveStreamUrl(state.serverUrl, {
        source: value.slice('server:'.length),
        mode: dom.liveModeSelect?.value === 'stems' ? 'stems' : 'mix',
        pageHttps: location.protocol === 'https:',
        segment: 7.8,
        overlap: 0.25
      });
      liveSnapshot = await liveInput.startStream(url);
    } else {
      liveSnapshot = await liveInput.startTone();
    }
    renderLiveInputUI();
  } catch (err) {
    liveSnapshot = { ...liveInput.snapshot(), status: err?.message || 'Could not start live input.', tone: 'warn' };
    renderLiveInputUI();
    toast(liveSnapshot.status, 'error', 5200);
  }
}

function stopLiveInput() {
  if (!liveInput) return;
  liveSnapshot = liveInput.stop();
  renderLiveInputUI();
}

function streamLiveFromPc() {
  if (!liveInput) return;
  let url = (dom.liveStreamUrl?.value || '').trim();
  try {
    if (!url && state.serverUrl) url = wsUrlForServer(state.serverUrl, { pageHttps: location.protocol === 'https:' });
    if (!url) throw new Error('Add the PC server URL first, or paste a wss:// live stream address.');
    liveInput.startStream(url).then((snapshot) => {
      liveSnapshot = snapshot;
      renderLiveInputUI();
    }).catch((err) => {
      liveSnapshot = { ...liveInput.snapshot(), status: err?.message || 'The PC live stream failed.', tone: 'warn' };
      renderLiveInputUI();
      toast(liveSnapshot.status, 'error', 5200);
    });
  } catch (err) {
    liveSnapshot = { ...liveInput.snapshot(), status: err?.message || 'The PC live stream failed.', tone: 'warn' };
    renderLiveInputUI();
    toast(liveSnapshot.status, 'error', 5200);
  }
}

async function benchmarkLiveOnPc() {
  if (!dom.liveBenchmarkResult) return;
  if (!state.serverUrl) {
    dom.liveBenchmarkResult.textContent = 'Set the PC server URL in Music → Local preprocessing server first.';
    return;
  }
  dom.liveBenchmarkResult.textContent = 'Running a 2-chunk htdemucs benchmark on your PC…';
  try {
    const base = httpUrlForServer(state.serverUrl, { pageHttps: location.protocol === 'https:' });
    const url = new URL('/api/live/benchmark', base);
    url.searchParams.set('chunks', '2');
    url.searchParams.set('segment', '7');
    const response = await fetch(url, { method: 'POST', headers: { Accept: 'application/json' } });
    const body = await response.json();
    if (!response.ok) throw new Error(body.detail || body.error || `PC benchmark failed (HTTP ${response.status}).`);
    if (body.available === false) {
      dom.liveBenchmarkResult.textContent = `PC benchmark unavailable: ${body.error || body.detail || 'Demucs is not installed.'}`;
      return;
    }
    const limit = body.plan?.realtimeRtfBelow ?? 0.75;
    dom.liveBenchmarkResult.textContent = `PC benchmark: RTF ${body.realTimeFactor} · ${body.averageChunkSeconds} s per ${body.segmentSeconds} s chunk · peak ${body.peakGpuMemoryMb} MB VRAM · ${body.continuousLiveFourStem ? `continuous four-stem live: yes (RTF < ${limit})` : `continuous four-stem live: not yet (needs RTF < ${limit})`} · ${body.gpu || body.device || ''}`;
  } catch (err) {
    dom.liveBenchmarkResult.textContent = err?.message || 'The PC benchmark failed.';
  }
}

function updateCapabilityNotice() {
  if (!dom.capabilityNotice) return;
  const caps = browserCapabilities();
  const sr = engine.ctx?.sampleRate;
  const engineBit = engine.initialized
    ? `Audio engine running at ${sr ? `${(sr / 1000).toFixed(1)} kHz` : 'device rate'} · ${engine.keyLockActive ? 'independent key lock active' : 'turntable-linked pitch fallback'} · bitcrusher ${engine.bitcrusherWorklet ? 'worklet' : 'waveshaper fallback'}`
    : 'Audio engine not started yet — tap Launch Studio.';
  const rec = caps.mediaRecorder ? `Live recording: ${chooseAudioMime() || 'browser default container'}` : 'Live recording: unavailable';
  dom.capabilityNotice.textContent = `${engineBit}. ${rec} · Offline WAV export: ${caps.offlineRender ? 'available' : 'unavailable'}. Accepted picker types: MP3, WAV, FLAC, AAC, M4A; Safari reports whether each file can decode. Offline stem splitting and the demo work fully on this device. ${liveInput && liveInput.capabilities().getUserMedia ? 'Live microphone capture is available.' : 'Live microphone capture is unavailable in this browser; use the test tone or the PC stream.'}`;
}

async function updateSettingsDiagnostics() {
  if (!dom.settingsDiagnostics) return;
  const caps = browserCapabilities();
  const lines = [];
  lines.push(`Engine: ${engine.initialized ? 'initialized' : 'not launched'} · context ${engine.ctx?.state || 'n/a'} · ${engine.ctx?.sampleRate || 'n/a'} Hz`);
  lines.push(`Key lock: ${engine.keyLockActive ? 'AudioWorklet active' : 'turntable-linked fallback'} · bitcrusher: ${engine.bitcrusherWorklet ? 'worklet' : 'waveshaper fallback'}`);
  lines.push(`Recorder: ${caps.mediaRecorder ? (chooseAudioMime() || 'default container') : 'unavailable'} · offline WAV: ${caps.offlineRender ? 'yes' : 'no'}`);
  lines.push(`Network: ${navigator.onLine ? 'online' : 'offline'} · Service worker: ${caps.serviceWorker ? 'supported' : 'unavailable'} · Display: ${caps.standalone ? 'home-screen app' : 'browser tab'}`);
  if (liveInput) {
    const live = liveInput.snapshot();
    lines.push(`Live input: ${live.running ? live.source : 'idle'} · ${live.streamMode === 'stems' ? 'four stems' : 'stereo mix'} · ${live.blocks || 0} blocks · ${live.dropped || 0} dropped · ${live.underruns || 0} underruns · ${live.latencyMs || 0} ms ahead · microphone ${live.capabilities.getUserMedia ? 'available' : 'unavailable'} · WebSocket ${live.capabilities.webSocket ? 'ready' : 'unavailable'} · ${liveServerSources.length} PC sources`);
  }
  try {
    const est = await estimateStorage();
    if (est) lines.push(`Storage: ${fmtBytes(est.usage)} used of ${fmtBytes(est.quota)} available`);
  } catch (_) { /* ignore */ }
  if (state.latestTake) lines.push(`Latest take: ${state.latestTake.filename} · ${fmtBytes(state.latestTake.size)}`);
  dom.settingsDiagnostics.textContent = lines.join('\n');
}

function updateSettingsDiagnosticsSoon() {
  if (!dom.settingsDialog?.open) return;
  updateSettingsDiagnostics().catch(() => {});
}

function openSettings() {
  dom.settingsAdvanced.checked = state.mode === 'advanced';
  dom.settingsQuantize.value = String(state.quantize);
  dom.settingsServerUrl.value = state.serverUrl;
  dom.settingsSplitMode.value = state.splitMode;
  dom.settingsDiagnostics.textContent = 'Gathering diagnostics…';
  if (!dom.settingsDialog.open) dom.settingsDialog.showModal();
  updateSettingsDiagnostics().catch(() => {});
}

function saveSettingsFromDialog() {
  const adv = Boolean(dom.settingsAdvanced.checked);
  setMode(adv ? 'advanced' : 'beginner');
  const q = parseFloat(dom.settingsQuantize.value);
  state.quantize = Number.isFinite(q) ? clamp(q, 0, 8) : 1;
  engine.setQuantize(state.quantize);
  dom.quantizeSelect.value = String(state.quantize);
  try { localStorage.setItem(LS.quantize, String(state.quantize)); } catch (_) { /* ignore */ }
  const newSplit = dom.settingsSplitMode.value === 'server' ? 'server' : 'instant';
  state.splitMode = newSplit;
  dom.splitModeSelect.value = newSplit;
  try { localStorage.setItem(LS.splitMode, newSplit); } catch (_) { /* ignore */ }
  let newUrl = '';
  const rawUrl = dom.settingsServerUrl.value.trim();
  if (rawUrl) {
    try { newUrl = normalizeServerUrl(rawUrl); }
    catch (err) { toast(err.message || 'Enter a valid server URL.', 'error'); return; }
  }
  const changed = newUrl !== state.serverUrl;
  state.serverUrl = newUrl;
  try {
    if (newUrl) localStorage.setItem(LS.serverUrl, newUrl); else localStorage.removeItem(LS.serverUrl);
  } catch (_) { /* ignore */ }
  dom.serverUrlInput.value = newUrl;
  dom.settingsServerUrl.value = newUrl;
  dom.settingsDialog.close();
  updateSplitModeHelp();
  if (changed) {
    state.serverOk = false; state.serverHealth = null; state.serverLibrary = []; state.aiQueue = [];
    state.serverCache = emptyServerCache(); state.cacheRefreshPromise = null;
    renderAiQueue(); renderServerLibrary([], '');
    renderCacheUI();
    updateServerUI();
    if (newUrl) testServer(false, { loadLibrary: true });
  } else if (newUrl && !state.serverOk) {
    testServer(false, { loadLibrary: true });
  }
  toast('Settings saved', 'ok');
}

/* ------------------------------------------------------------------ */
/* Mode + navigation                                                   */
/* ------------------------------------------------------------------ */
const VIEW_IDS = ['remix', 'midi', 'library', 'spotify', 'sessions', 'guide'];
function switchView(view) {
  if (!VIEW_IDS.includes(view)) return;
  state.activeView = view;
  for (const section of $$('.view')) section.classList.toggle('active', section.id === `view-${view}`);
  for (const btn of $$('.tab-btn')) btn.classList.toggle('active', btn.dataset.view === view);
  try { window.scrollTo(0, 0); } catch (_) { /* ignore */ }
  if (view === 'library') {
    refreshOfflineLibrary();
    updateCapabilityNotice();
    if (state.serverOk) loadServerLibrary(); else renderServerLibrary([], '');
  } else if (view === 'sessions') {
    renderSessionList();
    renderProjectUI();
    renderLatestTake();
  } else if (view === 'midi') {
    if (midi) renderMidiUI(midi.getSnapshot());
    if (isDesktop()) refreshDesktopUI().catch(() => {});
    refreshAudioOutputs().catch(() => {});
  } else if (view === 'spotify') {
    updateSpotifyTabs();
    if (spotify?.isAuthenticated()) {
      spotify.startPolling();
      renderSpotifyUI(spotify.snapshot());
      refreshSpotifyDevices();
      maybeLoadSpotifyBrowse();
    } else {
      renderSpotifyList('Connect Spotify to browse your playlists, liked songs and search.');
    }
  }
  if (view !== 'spotify') spotify?.stopPolling();
}

/* ------------------------------------------------------------------ */
/* MIDI engine + virtual LX25+ surface                                 */
/* ------------------------------------------------------------------ */
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const MIDI_VIRTUAL_TRANSPORT = [
  ['transportLoop', 'Loop'], ['transportRewind', 'Rewind'], ['transportForward', 'Forward'],
  ['transportStop', 'Stop'], ['transportPlay', 'Play'], ['transportRecord', 'Rec']
];
const MIDI_VIRTUAL_PAD_COLORS = ['#ff4d8d', '#ffb020', '#4d8bff', '#2ee6b6', '#39d5f2', '#4d8bff', '#a07bff', '#ff7b54'];

function midiNoteName(note) {
  const n = clamp(Math.round(Number(note) || 0), 0, 127);
  return `${NOTE_NAMES[n % 12]}${Math.floor(n / 12) - 1}`;
}

function midiVirtualChannel() {
  const ch = midiSnapshot?.settings?.channel;
  return ch === 'omni' || ch == null ? 1 : clamp(Math.round(Number(ch)) || 1, 1, 16);
}

function ensureMidiSampler() {
  if (!midiSampler && engine.ctx && engine.samplerBus) {
    midiSampler = new MidiSampler(engine.ctx, engine.samplerBus, {
      getSample: () => state.samples.find(Boolean) || null
    });
    midiSampler.setGain(0.85);
  }
  return midiSampler;
}

function virtualLabelForAction(actionId) {
  const meta = MIDI_ACTIONS[actionId];
  if (!meta) return 'Unmapped';
  const labels = {
    'stem.toggleMute:vocals': 'Vocal mute', 'stem.toggleMute:drums': 'Drum mute',
    'stem.toggleMute:bass': 'Bass mute', 'stem.toggleMute:other': 'Other mute',
    'stem.volume:vocals': 'Vocal vol', 'stem.volume:drums': 'Drum vol',
    'stem.volume:bass': 'Bass vol', 'stem.volume:other': 'Other vol',
    'fx.lowpass': 'Low-pass', 'fx.highpass': 'High-pass', 'fx.intensity': 'FX intensity',
    'loop.length': 'Loop length', 'fx.modulation': 'FX modulation', 'pitch.bend': 'Pitch bend',
    'transport.togglePlay': 'Play/Pause', 'transport.stop': 'Stop', 'transport.restart': 'Restart',
    'transport.toggleRecord': 'Record', 'transport.toggleLoop': 'Loop toggle',
    'transport.seekBack': 'Rewind', 'transport.seekForward': 'Forward', 'transport.panic': 'Panic',
    'sample.capture': 'Arm capture', 'synth.play': 'Sampler', 'synth.vibrato': 'Vibrato',
    'profile.next': 'Next profile', 'profile.prev': 'Previous profile',
    'transport.undo': 'Undo', 'transport.redo': 'Redo', 'transport.prevCue': 'Prev cue', 'transport.nextCue': 'Next cue'
  };
  if (labels[actionId]) return labels[actionId];
  return meta.label
    .replace(/^Toggle /, '').replace(/^Trigger /, '').replace(/^Capture 1 beat to /, 'Capture → ')
    .replace(/^Loop /, '').replace(' (momentary)', '').replace(/ \(.*\)$/, '');
}

function buildMidiVirtualSurface() {
  if (dom.midiChannelSelect && dom.midiChannelSelect.options.length <= 1) {
    for (let c = 1; c <= 16; c++) {
      const o = document.createElement('option');
      o.value = String(c);
      o.textContent = `Channel ${c}`;
      dom.midiChannelSelect.appendChild(o);
    }
  }
  if (dom.midiHardwarePreset) {
    dom.midiHardwarePreset.innerHTML = HARDWARE_PRESETS
      .map((p) => `<option value="${p.id}">${p.label}</option>`).join('');
  }
  if (dom.midiEncoderMode) {
    dom.midiEncoderMode.innerHTML = ENCODER_MODES
      .map((m) => `<option value="${m.id}">${m.label}</option>`).join('');
  }
  if (dom.midiOutputChannel && dom.midiOutputChannel.options.length === 0) {
    for (let c = 1; c <= 16; c++) {
      const o = document.createElement('option');
      o.value = String(c);
      o.textContent = `Channel ${c}`;
      dom.midiOutputChannel.appendChild(o);
    }
  }
  if (dom.midiVirtualTransport && !dom.midiVirtualTransport.childElementCount) {
    dom.midiVirtualTransport.innerHTML = '';
    for (const [logical, label] of MIDI_VIRTUAL_TRANSPORT) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'midi-transport-btn';
      btn.dataset.midiVirtual = logical;
      btn.textContent = label;
      dom.midiVirtualTransport.appendChild(btn);
    }
  }
  if (dom.midiVirtualPads && !dom.midiVirtualPads.childElementCount) {
    dom.midiVirtualPads.innerHTML = '';
    for (let i = 1; i <= 8; i++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'midi-pad';
      btn.dataset.midiVirtual = `pad${i}`;
      btn.style.setProperty('--pad-color', MIDI_VIRTUAL_PAD_COLORS[i - 1]);
      btn.innerHTML = `<span class="midi-control-name">Pad ${i}</span><span class="midi-control-action" data-midi-action-label></span>`;
      dom.midiVirtualPads.appendChild(btn);
    }
  }
  if (dom.midiVirtualKnobs && !dom.midiVirtualKnobs.childElementCount) {
    dom.midiVirtualKnobs.innerHTML = '';
    for (let i = 1; i <= 8; i++) {
      const wrap = document.createElement('label');
      wrap.className = 'midi-knob';
      wrap.innerHTML = `<strong><span>Knob ${i}</span><output>0</output></strong><input type="range" min="0" max="127" step="1" value="0" data-midi-knob="knob${i}" aria-label="Virtual knob ${i}"><span class="midi-control-action" data-midi-action-label></span>`;
      dom.midiVirtualKnobs.appendChild(wrap);
    }
  }
}

function renderMidiStatus(snapshot) {
  if (dom.midiPill) {
    let text = 'MIDI off';
    if (!snapshot.supported) text = 'Unsupported';
    else if (snapshot.error) text = 'MIDI error';
    else if (snapshot.connected) text = 'MIDI connected';
    else if (snapshot.initialized) text = 'No input';
    dom.midiPill.textContent = text;
    dom.midiPill.className = `status-pill ${snapshot.connected ? 'on' : snapshot.initialized && snapshot.supported ? 'warn' : ''}`.trim();
  }
  if (dom.midiStatusDetail) {
    let text;
    if (!snapshot.supported) {
      text = 'Web MIDI is not available in this browser. Use the desktop app, native iOS shell, Chrome or Edge. The virtual surface below still works.';
    } else if (snapshot.error) {
      text = snapshot.error;
    } else if (snapshot.connected) {
      text = `Connected to ${snapshot.selectedInputName || 'MIDI input'}${snapshot.nativeBackend ? ' via native Core MIDI (iOS shell)' : ''} · channel filter ${midiChannelLabel(snapshot.settings.channel)}` +
        `${snapshot.lx25Detected ? ' · Nektar Impact LX25+ detected' : ''}` +
        `${snapshot.detectedPreset ? ` · hardware Preset ${snapshot.detectedPreset} detected` : ''}.`;
    } else if (snapshot.initialized) {
      text = snapshot.inputs.length
        ? 'MIDI access granted. Choose an input or tap Refresh; Auto-connect picks the LX25+ or the first connected input. The virtual surface works too.'
        : snapshot.nativeBackend
          ? 'Native Core MIDI is active, but no MIDI inputs are connected. Connect the LX25+ and tap Refresh. The virtual surface works without hardware.'
          : 'MIDI access granted, but no MIDI inputs are connected. Plug in the LX25+ and tap Refresh. The virtual surface works without hardware.';
    } else {
      text = 'Tap Enable MIDI and allow MIDI access. Web MIDI works in Chrome/Edge, supported Safari versions, the desktop app and the native iOS shell.';
    }
    dom.midiStatusDetail.textContent = text;
  }
  if (dom.midiActivityCount) dom.midiActivityCount.textContent = `${snapshot.messageCount} message${snapshot.messageCount === 1 ? '' : 's'}`;
  if (dom.midiLastActivity) {
    dom.midiLastActivity.textContent = snapshot.lastMessageAt
      ? `Last MIDI activity ${new Date(snapshot.lastMessageAt).toLocaleTimeString([], { hour12: false })} · ${snapshot.activeNotes} active note${snapshot.activeNotes === 1 ? '' : 's'} · press Panic to release stuck notes.`
      : 'No MIDI messages yet. Virtual controls and hardware both count here.';
  }
  if (dom.btnMidiEnable) {
    dom.btnMidiEnable.disabled = snapshot.initialized || !snapshot.supported;
    dom.btnMidiEnable.textContent = snapshot.initialized ? 'MIDI Enabled' : 'Enable MIDI';
  }
}

function renderMidiInputs(snapshot) {
  if (dom.midiAutoConnect) dom.midiAutoConnect.checked = Boolean(snapshot.settings.autoConnect);
  if (dom.midiInputMonitor) dom.midiInputMonitor.checked = Boolean(snapshot.settings.inputMonitor);
  if (dom.midiChannelSelect) dom.midiChannelSelect.value = String(snapshot.settings.channel);
  if (!dom.midiInputSelect) return;
  const sig = `${JSON.stringify(snapshot.inputs)}|${snapshot.selectedInputId}`;
  if (sig === midiSync.inputs) return;
  midiSync.inputs = sig;
  const select = dom.midiInputSelect;
  select.innerHTML = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = snapshot.inputs.length ? 'No input selected' : 'No MIDI inputs found';
  select.appendChild(none);
  for (const input of snapshot.inputs) {
    const o = document.createElement('option');
    o.value = input.id;
    o.textContent = `${input.name}${input.manufacturer ? ` · ${input.manufacturer}` : ''}${input.isLx25 ? ' · LX25+' : ''}${input.state === 'connected' ? '' : ` · ${input.state}`}`;
    select.appendChild(o);
  }
  select.value = snapshot.selectedInputId || '';
}

function renderMidiProfiles(snapshot) {
  const profile = snapshot.profiles.find((p) => p.id === snapshot.activeProfileId) || snapshot.profiles[0];
  if (dom.midiProfileSelect) {
    const sig = `${JSON.stringify(snapshot.profiles.map((p) => [p.id, p.name, p.builtin]))}|${snapshot.activeProfileId}`;
    if (sig !== midiSync.profileList) {
      midiSync.profileList = sig;
      dom.midiProfileSelect.innerHTML = '';
      for (const p of snapshot.profiles) {
        const o = document.createElement('option');
        o.value = p.id;
        o.textContent = `${p.name}${p.builtin ? '' : ' · custom'}`;
        dom.midiProfileSelect.appendChild(o);
      }
    }
    dom.midiProfileSelect.value = snapshot.activeProfileId;
  }
  if (dom.midiHardwarePreset && profile) dom.midiHardwarePreset.value = profile.controllerPreset;
  if (dom.midiEncoderMode && profile) dom.midiEncoderMode.value = profile.encoderMode || 'absolute';
  if (dom.midiSoftTakeover && profile) dom.midiSoftTakeover.checked = Boolean(profile.softTakeover);
  if (dom.btnMidiProfileDelete) dom.btnMidiProfileDelete.disabled = !profile || profile.builtin || snapshot.profiles.length <= 1;
  if (dom.midiProfileDetail && profile) {
    const presetText = profile.controllerPreset === 'auto'
      ? (snapshot.detectedPreset ? `auto → Preset ${snapshot.detectedPreset}` : 'auto-detect waiting for a knob or fader CC')
      : `Preset ${profile.controllerPreset}`;
    const zone = normalizeKeyboardZone(profile.keyboardZone);
    dom.midiProfileDetail.textContent = `Profile “${profile.name}” · ${profile.kind === 'lx25' ? 'LX25+ mode' : 'Universal MIDI'} · ${presetText} · knobs ${encoderModeLabel(profile.encoderMode || 'absolute')} · soft takeover ${profile.softTakeover ? 'on' : 'off'} · keyboard zone notes ${zone.low}–${zone.high} · Program Change switching ${profile.programChangeSwitch ? 'on' : 'off'}.`;
  }
  if (dom.midiLearnBanner) {
    const learn = snapshot.learn;
    dom.midiLearnBanner.classList.toggle('active', Boolean(learn));
    if (learn) {
      const meta = LOGICAL_BY_ID[learn.logical];
      dom.midiLearnBanner.textContent = `Listening for ${meta?.label || learn.logical}… ${learn.logical === 'keyboard' ? 'press a key' : 'move a control'} on the LX25+ or virtual surface (12 s).`;
    } else {
      dom.midiLearnBanner.textContent = 'MIDI Learn idle. Tap Learn on any mapping row, then move a control.';
    }
  }
}

function renderMidiMappings(snapshot) {
  if (!dom.midiMappings) return;
  const profile = snapshot.profiles.find((p) => p.id === snapshot.activeProfileId) || snapshot.profiles[0];
  if (!profile) return;
  const sig = JSON.stringify({
    id: profile.id, preset: profile.controllerPreset, detected: snapshot.detectedPreset,
    actions: profile.logicalActions, overrides: profile.overrides, zone: profile.keyboardZone,
    learn: snapshot.learn?.logical || null
  });
  if (sig !== midiSync.mapping) {
    midiSync.mapping = sig;
    dom.midiMappings.innerHTML = '';
    for (const group of CONTROL_GROUPS) {
      const controls = LOGICAL_CONTROLS.filter((c) => c.group === group);
      if (!controls.length) continue;
      const section = document.createElement('div');
      section.className = 'midi-map-group';
      const title = document.createElement('h3');
      title.className = 'midi-map-group-title';
      title.textContent = group;
      section.appendChild(title);
      for (const c of controls) {
        const learned = Boolean(profile.overrides?.[c.id]);
        const listening = snapshot.learn?.logical === c.id;
        const action = profile.logicalActions[c.id] || c.defaultAction;
        const source = displaySourceForLogical(profile, c.id, snapshot.detectedPreset);
        const row = document.createElement('div');
        row.className = `midi-map-row${learned ? ' learned' : ''}${listening ? ' learning' : ''}`;
        row.dataset.midiRow = c.id;
        row.innerHTML = `<div class="midi-map-main"><span class="midi-map-label">${c.label}${learned ? ' · learned' : ''}</span><span class="midi-map-source">${source}</span></div><div class="midi-map-controls"><select data-midi-action="${c.id}" aria-label="${c.label} action">${actionOptionsHtml(action)}</select><div class="midi-map-buttons"><button class="midi-map-btn learn${listening ? ' active' : ''}" type="button" data-midi-learn="${c.id}">${listening ? 'Listening… move a control' : 'Learn'}</button><button class="midi-map-btn" type="button" data-midi-clear="${c.id}"${learned ? '' : ' disabled'}>Clear</button></div></div>`;
        section.appendChild(row);
      }
      dom.midiMappings.appendChild(section);
    }
  }
  const learnedCount = Object.keys(profile.overrides || {}).length +
    (profile.keyboardZone && profile.keyboardZone.low !== 48 ? 1 : 0);
  if (dom.midiMappedPill) dom.midiMappedPill.textContent = `${learnedCount} learned`;
}

function renderMidiVirtualKeys(snapshot) {
  if (!dom.midiVirtualKeys) return;
  const profile = snapshot.profiles.find((p) => p.id === snapshot.activeProfileId) || snapshot.profiles[0];
  if (!profile) return;
  const zone = normalizeKeyboardZone(profile.keyboardZone);
  const keySig = `${zone.low}-${zone.high}-${snapshot.activeProfileId}`;
  if (keySig !== midiSync.virtualKeys) {
    midiSync.virtualKeys = keySig;
    dom.midiVirtualKeys.innerHTML = '';
    for (let note = zone.low; note <= zone.high; note++) {
      const key = document.createElement('button');
      key.type = 'button';
      key.className = 'midi-key';
      key.dataset.midiKey = String(note);
      const isBlack = [1, 3, 6, 8, 10].includes(note % 12);
      if (isBlack) key.classList.add('black');
      key.textContent = isBlack ? '' : midiNoteName(note);
      key.title = midiNoteName(note);
      key.setAttribute('aria-label', `${midiNoteName(note)} sample pad key`);
      dom.midiVirtualKeys.appendChild(key);
    }
  }
  if (dom.midiVirtualZoneLabel) dom.midiVirtualZoneLabel.textContent = `${midiNoteName(zone.low)}–${midiNoteName(zone.high)}`;
  const active = new Set((snapshot.activeNoteList || []).map((n) => n.note));
  for (const key of dom.midiVirtualKeys.querySelectorAll('.midi-key')) {
    key.classList.toggle('active', active.has(Number(key.dataset.midiKey)));
  }
}

function renderMidiVirtualSurface(snapshot) {
  const profile = snapshot.profiles.find((p) => p.id === snapshot.activeProfileId) || snapshot.profiles[0];
  if (!profile) return;
  const actions = profile.logicalActions || {};
  if (dom.midiVirtualProfileName) dom.midiVirtualProfileName.textContent = profile.name;
  for (const el of document.querySelectorAll('[data-midi-virtual]')) {
    const label = el.querySelector('[data-midi-action-label]');
    if (label) label.textContent = virtualLabelForAction(actions[el.dataset.midiVirtual]);
  }
  for (const wrap of document.querySelectorAll('.midi-knob')) {
    const input = wrap.querySelector('input[data-midi-knob]');
    const out = wrap.querySelector('output');
    if (input && out) out.textContent = String(Math.round((Number(input.value) / 127) * 100));
  }
  if (dom.midiVirtualBend && document.activeElement !== dom.midiVirtualBend) {
    const bend = clamp(Number(snapshot.pitchBend) || 0, -1, 1);
    dom.midiVirtualBend.value = String(Math.round(bend * 100));
    if (dom.midiVirtualBendOut) dom.midiVirtualBendOut.textContent = bend.toFixed(2);
  }
  if (dom.midiVirtualModOut && dom.midiVirtualMod) dom.midiVirtualModOut.textContent = dom.midiVirtualMod.value;
  renderMidiVirtualKeys(snapshot);
}

function renderMidiMonitor(snapshot) {
  if (!dom.midiMonitorList) return;
  const entries = snapshot.monitor || [];
  const last = entries[entries.length - 1];
  const sig = `${snapshot.messageCount}:${entries.length}:${last?.time || 0}:${last?.text || ''}:${snapshot.settings?.inputMonitor ? 1 : 0}`;
  if (sig === midiSync.monitor) return;
  midiSync.monitor = sig;
  dom.midiMonitorList.innerHTML = '';
  if (!entries.length) {
    const p = document.createElement('p');
    p.className = 'empty-note';
    p.textContent = snapshot.settings?.inputMonitor ? 'No MIDI messages yet.' : 'Input monitor is off. Turn it on tap-by-tap in Controller to record messages.';
    dom.midiMonitorList.appendChild(p);
    return;
  }
  for (const entry of entries.slice(-60).reverse()) {
    const row = document.createElement('div');
    row.className = 'midi-monitor-row';
    if (entry.filtered) row.classList.add('filtered');
    if (entry.learn) row.classList.add('learn');
    else if (entry.direction === 'SYSTEM' || entry.direction === 'PANIC' || entry.direction === 'RELEASE') row.classList.add('system');
    else if (entry.matched) row.classList.add('matched');
    const time = document.createElement('span');
    time.className = 'midi-monitor-time';
    time.textContent = new Date(entry.time || Date.now()).toLocaleTimeString([], { hour12: false });
    row.appendChild(time);
    row.appendChild(document.createTextNode(entry.text || ''));
    dom.midiMonitorList.appendChild(row);
  }
}

function renderMidiOutputs(snapshot) {
  if (dom.midiLedFeedback) dom.midiLedFeedback.checked = snapshot.settings.ledFeedback !== false;
  if (dom.midiClockOut) dom.midiClockOut.checked = Boolean(snapshot.settings.clockOut);
  if (dom.midiOutputChannel) dom.midiOutputChannel.value = String(clamp(Number(snapshot.settings.outputChannel) || 1, 1, 16));
  if (!dom.midiOutputSelect) return;
  const id = snapshot.settings.outputId || '';
  const sig = `${JSON.stringify(snapshot.outputs || [])}|${id}`;
  if (sig === midiSync.outputs) return;
  midiSync.outputs = sig;
  const select = dom.midiOutputSelect;
  select.innerHTML = '';
  const off = document.createElement('option');
  off.value = '';
  off.textContent = 'Off (no MIDI feedback or clock)';
  select.appendChild(off);
  const sim = document.createElement('option');
  sim.value = 'simulated';
  sim.textContent = 'Simulated output (record only)';
  select.appendChild(sim);
  for (const out of snapshot.outputs || []) {
    const o = document.createElement('option');
    o.value = out.id;
    o.textContent = `${out.name}${out.manufacturer ? ` · ${out.manufacturer}` : ''}${out.isLx25 ? ' · LX25+' : ''}${out.state === 'connected' ? '' : ` · ${out.state}`}`;
    select.appendChild(o);
  }
  if (id && id !== 'simulated' && !(snapshot.outputs || []).some((o) => o.id === id)) {
    const o = document.createElement('option');
    o.value = id;
    o.textContent = 'Selected output (unavailable)';
    select.appendChild(o);
  }
  select.value = id;
}

function renderMidiOutputLog(snapshot) {
  if (!dom.midiOutputList) return;
  const entries = snapshot.outbox || [];
  const last = entries[entries.length - 1];
  const sig = `${snapshot.outputCount}:${entries.length}:${last?.time || 0}:${last?.text || ''}:${snapshot.settings?.outputId || ''}:${snapshot.settings?.outputChannel || 1}:${snapshot.clockRunning ? 1 : 0}`;
  if (sig === midiSync.outputLog) return;
  midiSync.outputLog = sig;
  dom.midiOutputList.innerHTML = '';
  if (!entries.length) {
    const p = document.createElement('p');
    p.className = 'empty-note';
    p.textContent = 'No outgoing messages yet. Select a MIDI output (or Simulated) and enable LED feedback or clock out.';
    dom.midiOutputList.appendChild(p);
    return;
  }
  for (const entry of entries.slice(-40).reverse()) {
    const row = document.createElement('div');
    row.className = 'midi-monitor-row';
    if (entry.delivered === false) row.classList.add('filtered');
    else if (entry.simulated) row.classList.add('matched');
    else row.classList.add('system');
    if (entry.bytes && entry.bytes[0] >= 0xF8) row.classList.add('system');
    const time = document.createElement('span');
    time.className = 'midi-monitor-time';
    time.textContent = new Date(entry.time || Date.now()).toLocaleTimeString([], { hour12: false });
    row.appendChild(time);
    row.appendChild(document.createTextNode(
      `OUT${entry.simulated ? ' · simulated' : ''}${entry.delivered === false ? ' · not delivered' : ''} · ${entry.text || ''}${entry.label ? ` · ${entry.label}` : ''}`
    ));
    dom.midiOutputList.appendChild(row);
  }
}

function renderMidiUI(snapshot) {
  if (!snapshot) return;
  midiSnapshot = snapshot;
  renderMidiStatus(snapshot);
  renderMidiInputs(snapshot);
  renderMidiOutputs(snapshot);
  renderMidiProfiles(snapshot);
  renderMidiMappings(snapshot);
  renderMidiVirtualSurface(snapshot);
  renderMidiMonitor(snapshot);
  renderMidiOutputLog(snapshot);
}

function handleMidiChange(snapshot) {
  midiSnapshot = snapshot;
  renderMidiUI(snapshot);
}

function handleMidiMonitor(entry) {
  if (!entry || !dom.midiLastActivity) return;
  dom.midiLastActivity.textContent = `${new Date(entry.time || Date.now()).toLocaleTimeString([], { hour12: false })} · ${entry.text || ''}`;
}

function handleMidiLearn(result) {
  if (!result) return;
  if (result.ok) toast(result.message || 'MIDI Learn complete.', 'ok', 3800);
  else toast(result.message || 'MIDI Learn failed.', 'error', 4800);
}

function handleMidiProfileSwitch(profile, index, source) {
  if (!profile) return;
  const how = source === 'program' ? 'Program Change' : source === 'manual' ? 'profile selected' : source;
  toast(`MIDI profile: ${profile.name} (${how})`, 'ok', 2200);
}

function clearMidiMonitor() {
  if (!midi) return;
  midi.monitor.length = 0;
  midiSync.monitor = '';
  renderMidiUI(midi.getSnapshot());
  toast('MIDI monitor cleared');
}

/* ------------------------------------------------------------------ */
/* MIDI action dispatch                                                */
/* ------------------------------------------------------------------ */
function getMidiActionValue(action) {
  if (!action || typeof action !== 'string') return null;
  if (action.startsWith('stem.volume:')) {
    const key = action.split(':')[1];
    const st = state.stems?.[key];
    return st && Number.isFinite(st.fader) ? st.fader : null;
  }
  if (action.startsWith('fx.')) {
    const which = action.slice(3);
    const rack = state.racks?.[state.activeTarget || 'mix'];
    if (!rack) return null;
    if (which === 'intensity') return Number.isFinite(rack.reverb) ? clamp(rack.reverb / 0.5, 0, 1) : null;
    if (which === 'modulation') return Number.isFinite(rack.flanger) ? rack.flanger : null;
    if (EFFECT_IDS.includes(which)) return Number.isFinite(rack[which]) ? rack[which] : null;
    return null;
  }
  if (action === 'master.volume') return Number.isFinite(state.masterVolume) ? state.masterVolume : null;
  if (action.startsWith('master.eq:')) {
    const band = action.split(':')[1];
    return Number.isFinite(state.eq?.[band]) ? clamp((state.eq[band] + 12) / 24, 0, 1) : null;
  }
  if (action === 'tempo.set') return clamp((state.tempoPercent - 75) / 50, 0, 1);
  if (action === 'pitch.set') return clamp((state.pitchSemitones + 12) / 24, 0, 1);
  if (action === 'loop.length') {
    const lengths = [0.25, 0.5, 1, 2, 4, 8, 16];
    const beats = Number(state.midiLoopBeats);
    let idx = lengths.findIndex((b) => Math.abs(b - beats) < 0.001);
    if (idx < 0) idx = 4;
    return (idx + 0.5) / lengths.length;
  }
  if (action === 'synth.vibrato') return midiSampler ? clamp(Number(midiSampler.vibrato) || 0, 0, 1) : 0;
  return null;
}

function getMidiTransportInfo() {
  return {
    playing: Boolean(engine.playing),
    bpm: engine.initialized ? engine.getEffectiveBpm() : state.bpm,
    position: engine.initialized && engine.loaded ? engine.getSourcePos() : 0
  };
}

function getMidiActionActive(action) {
  if (!action || typeof action !== 'string') return false;
  if (action.startsWith('stem.toggleMute:')) {
    const st = state.stems?.[action.split(':')[1]];
    return Boolean(st?.muted);
  }
  if (action.startsWith('loop.toggle:')) {
    if (!engine.initialized || !engine.loaded) return false;
    const loop = engine.getLoop();
    if (!loop) return false;
    const part = action.split(':')[1];
    if (part === 'custom') return true;
    const beats = Number(part);
    if (!Number.isFinite(beats)) return false;
    const beatDur = 60 / Math.max(40, engine.bpm);
    return Math.abs((loop.end - loop.start) / beatDur - beats) < 0.1;
  }
  if (action === 'reverse.toggle') return Boolean(engine.reverse);
  if (action === 'vocal.iso') return state.isoMode === 'vocal';
  if (action === 'instrumental') return state.isoMode === 'instrumental';
  if (action === 'sample.capture') return Boolean(state.sampleCaptureMode);
  if (action.startsWith('sample.trigger:')) {
    const idx = Number(action.split(':')[1]);
    return Boolean(state.samples?.[idx]);
  }
  if (action === 'transport.togglePlay') return Boolean(engine.playing);
  if (action === 'transport.toggleRecord') return Boolean(state.recording);
  if (action === 'transport.toggleLoop') return Boolean(engine.initialized && engine.loaded && engine.getLoop());
  if (action.startsWith('scene.launch:')) {
    const song = activeProjectSong();
    return Boolean(song && song.activeScene === Number(action.split(':')[1]));
  }
  if (action.startsWith('project.song:')) {
    const idx = Number(action.split(':')[1]);
    return Boolean(liveProject && Number.isInteger(idx) && liveProject.songs[idx]?.id === liveProject.activeSongId);
  }
  return false;
}

function syncMidiFeedbackNow() {
  if (!midi) return;
  try {
    midi.syncTransport(getMidiTransportInfo());
    midi.refreshFeedback();
  } catch (err) { console.warn('MIDI feedback sync', err); }
}

function handleMidiAction(action, value, payload = {}) {
  Promise.resolve(dispatchMidiAction(action, value, payload || {})).catch((err) => {
    console.error('MIDI action failed', action, err);
    toast(`MIDI action failed: ${err?.message || err}`, 'error', 4200);
  });
}

function midiSeekByBeats(delta) {
  if (!engine.loaded) return;
  const beatSec = 60 / Math.max(40, engine.bpm);
  const pos = clamp(engine.getSourcePos() + delta * 4 * beatSec, 0, engine.duration);
  engine.seek(pos);
  lastTimeSecond = -1;
  refreshTransportUI();
  updateLoopUI();
}

async function midiJumpCue(dir) {
  if (!engine.loaded) return;
  const pos = engine.getSourcePos();
  const cues = state.cues
    .map((c, i) => ({ c, i }))
    .filter((x) => Number.isFinite(x.c))
    .sort((a, b) => a.c - b.c);
  const target = dir < 0
    ? cues.filter((x) => x.c < pos - 0.05).pop()
    : cues.find((x) => x.c > pos + 0.05);
  if (!target) {
    toast(dir < 0 ? 'No hot cue before the playhead.' : 'No hot cue after the playhead.');
    return;
  }
  state.activeLoopPad = null;
  await engine.triggerCue(target.c, { quantize: state.quantize });
  lastTimeSecond = -1;
  updateLoopUI();
}

function panicMidi() {
  if (midiSampler) midiSampler.releaseAll();
  if (midi) midi.panic('manual panic');
  toast('MIDI panic: all notes and controllers released', 'ok', 2400);
}

async function dispatchMidiAction(action, value, payload) {
  if (!action || !MIDI_ACTIONS[action]) return;
  const phase = payload.phase;
  const v = clamp(Number(value) || 0, 0, 1);
  const loaded = engine.loaded;

  if (action.startsWith('stem.toggleMute:')) {
    const key = action.split(':')[1];
    if (!STEM_KEYS.includes(key)) return;
    if (!loaded) { toast('Load a track first.', '', 1800); return; }
    pushHistory();
    state.stems[key].muted = !state.stems[key].muted;
    state.isoMode = null;
    state.isoSnapshot = null;
    applyAllStemState();
    refreshPadStates();
    toast(`${STEM_META[key].name} ${state.stems[key].muted ? 'muted' : 'unmuted'}`, '', 1200);
    return;
  }
  if (action.startsWith('stem.volume:')) {
    const key = action.split(':')[1];
    if (!STEM_KEYS.includes(key)) return;
    pushHistoryGesture(`midi:${action}`);
    state.stems[key].fader = v;
    applyStemState(key);
    return;
  }
  if (action === 'vocal.iso') {
    if (!loaded) { toast('Load a track first.', '', 1600); return; }
    toggleIso('vocal');
    return;
  }
  if (action === 'instrumental') {
    if (!loaded) { toast('Load a track first.', '', 1600); return; }
    toggleIso('instrumental');
    return;
  }
  if (action === 'reverse.toggle') {
    if (!loaded) { toast('Load a track first.', '', 1600); return; }
    await engine.toggleReverse();
    refreshQuickModes();
    refreshPadStates();
    return;
  }
  if (action === 'brake.hold') {
    if (!loaded) return;
    if (phase === 'on') engine.setBrake(0.55);
    else if (phase === 'off' || payload.all) engine.setBrake(1);
    return;
  }
  if (action === 'sample.capture') {
    if (!loaded) { toast('Load a track first.', '', 1600); return; }
    toggleSampleCaptureMode();
    return;
  }
  if (action.startsWith('sample.capture:')) {
    const idx = clamp(Number(action.split(':')[1]), 0, 7);
    await captureSampleToPad(idx);
    return;
  }
  if (action.startsWith('sample.trigger:')) {
    const idx = clamp(Number(action.split(':')[1]), 0, 7);
    if (!loaded) { toast('Load a track first.', '', 1600); return; }
    const buffer = state.samples[idx];
    if (!buffer) { toast(`Sample ${idx + 1} is empty. Capture a beat first.`, '', 2000); return; }
    await engine.triggerSample(buffer, { quantize: state.quantize, gain: 0.92 });
    return;
  }
  if (action.startsWith('loop.toggle:')) {
    const part = action.split(':')[1];
    if (part === 'custom') { await toggleLoopButton(); return; }
    if (!loaded) { toast('Load a track first.', '', 1600); return; }
    const beats = Number(part) || 1;
    const idx = LOOP_ACTIONS.findIndex((a) => a.action === `loop:${part}`);
    if (idx >= 0 && state.activeLoopPad === idx && engine.getLoop()) {
      engine.clearLoop();
      state.activeLoopPad = null;
      updateLoopUI();
      return;
    }
    state.activeLoopPad = idx >= 0 ? idx : null;
    state.midiLoopBeats = beats;
    try {
      await engine.startLoopBeats(beats, { hold: false });
      updateLoopUI();
    } catch (err) {
      state.activeLoopPad = null;
      toast(err.message || 'Loop failed.', 'error', 3600);
    }
    return;
  }
  if (action === 'loop.length') {
    const lengths = [0.25, 0.5, 1, 2, 4, 8, 16];
    const beats = lengths[Math.min(lengths.length - 1, Math.floor(clamp(v, 0, 0.9999) * lengths.length))];
    if (beats === state.midiLoopBeats) return;
    const hadLoop = Boolean(engine.loaded && (engine.getLoop() || state.activeLoopPad != null));
    state.midiLoopBeats = beats;
    if (hadLoop) {
      state.activeLoopPad = null;
      try {
        await engine.startLoopBeats(beats, { hold: false });
        updateLoopUI();
      } catch (err) {
        toast(err.message || 'Loop length update failed.', 'error', 3600);
      }
    }
    return;
  }
  if (action.startsWith('fx.')) {
    const which = action.slice(3);
    if (which === 'modulation') {
      const val = clamp(v, 0, 1);
      const target = state.activeTarget;
      pushHistoryGesture('midi:fx.modulation');
      for (const [fx, weight] of [['flanger', 1], ['echo', 0.45]]) {
        state.racks[target][fx] = clamp(val * weight, 0, 1);
        if (engine.initialized) engine.setRackValue(target, fx, state.racks[target][fx]);
      }
      renderFxGrid();
      return;
    }
    if (which === 'intensity') {
      const val = clamp(v, 0, 1);
      const target = state.activeTarget;
      const weights = { reverb: 0.5, echo: 0.45, delay: 0.4, flanger: 0.35, bitcrusher: 0.3, distortion: 0.25, vinyl: 0.3 };
      pushHistoryGesture('midi:fx.intensity');
      for (const [fx, weight] of Object.entries(weights)) {
        state.racks[target][fx] = clamp(val * weight, 0, 1);
        if (engine.initialized) engine.setRackValue(target, fx, state.racks[target][fx]);
      }
      renderFxGrid();
      return;
    }
    if (EFFECT_IDS.includes(which)) {
      const target = state.activeTarget;
      pushHistoryGesture(`midi:${action}`);
      state.racks[target][which] = v;
      if (engine.initialized) engine.setRackValue(target, which, v);
      renderFxGrid();
    }
    return;
  }
  if (action === 'master.volume') {
    pushHistoryGesture('midi:master.volume');
    state.masterVolume = v;
    if (engine.initialized) engine.setMasterVolume(state.masterVolume);
    if (dom.masterVal) dom.masterVal.textContent = `${Math.round(state.masterVolume * 100)}%`;
    masterFaderControl?.sync();
    return;
  }
  if (action.startsWith('master.eq:')) {
    const band = action.split(':')[1];
    if (!['low', 'mid', 'high'].includes(band)) return;
    const db = Math.round((clamp(v, 0, 1) * 24 - 12) * 10) / 10;
    pushHistoryGesture(`midi:${action}`);
    state.eq[band] = db;
    if (engine.initialized) engine.setMasterEq(state.eq.low, state.eq.mid, state.eq.high);
    const input = band === 'low' ? dom.eqLow : band === 'mid' ? dom.eqMid : dom.eqHigh;
    const output = band === 'low' ? dom.eqLowOut : band === 'mid' ? dom.eqMidOut : dom.eqHighOut;
    if (input) input.value = String(db);
    if (output) output.textContent = signed(db);
    return;
  }
  if (action === 'tempo.set') {
    pushHistoryGesture('midi:tempo.set');
    state.tempoPercent = Math.round(75 + clamp(v, 0, 1) * 50);
    if (engine.initialized) engine.setTempo(state.tempoPercent / 100);
    refreshBpmUI();
    return;
  }
  if (action === 'pitch.set') {
    pushHistoryGesture('midi:pitch.set');
    state.pitchSemitones = Math.round(clamp(v, 0, 1) * 24 - 12);
    if (engine.initialized) engine.setPitch(state.pitchSemitones);
    refreshBpmUI();
    return;
  }
  if (action === 'transport.togglePlay') {
    if (!engine.initialized) {
      try { await engine.init(); await engine.ensureRunning(); } catch (err) { toast(err.message || 'Audio could not start.', 'error', 4200); return; }
    }
    if (!engine.loaded) { toast('Load a track first.', '', 1800); return; }
    if (engine.playing) engine.pause(); else await engine.play();
    refreshTransportUI();
    return;
  }
  if (action === 'transport.stop') {
    if (!engine.loaded) return;
    engine.pause();
    engine.seek(0);
    lastTimeSecond = -1;
    refreshTransportUI();
    updateLoopUI();
    return;
  }
  if (action === 'transport.restart') {
    if (!engine.loaded) return;
    engine.restart();
    lastTimeSecond = -1;
    refreshTransportUI();
    updateLoopUI();
    return;
  }
  if (action === 'transport.toggleRecord') {
    await toggleRecording();
    return;
  }
  if (action === 'transport.toggleLoop') {
    await toggleLoopButton();
    return;
  }
  if (action === 'transport.seekBack') { midiSeekByBeats(-1); return; }
  if (action === 'transport.seekForward') { midiSeekByBeats(1); return; }
  if (action === 'transport.prevCue') { await midiJumpCue(-1); return; }
  if (action === 'transport.nextCue') { await midiJumpCue(1); return; }
  if (action === 'transport.panic') { panicMidi(); return; }
  if (action === 'transport.undo' || action === 'edit.undo') { undoMixer(); return; }
  if (action === 'transport.redo' || action === 'edit.redo') { redoMixer(); return; }
  if (action === 'synth.play') {
    const sampler = ensureMidiSampler();
    if (!sampler) return;
    if (phase === 'off' || payload.all) {
      if (payload.all || payload.note == null) sampler.releaseAll();
      else sampler.release(payload.note);
      return;
    }
    if (payload.note != null) {
      const vel = clamp(v > 0.001 ? v : 0.8, 0.05, 1);
      sampler.trigger(payload.note, vel);
    }
    return;
  }
  if (action === 'synth.vibrato') {
    ensureMidiSampler()?.setVibrato(v);
    return;
  }
  if (action === 'pitch.bend') {
    ensureMidiSampler()?.setPitchBend(clamp(Number(value) || 0, -1, 1));
    return;
  }
  if (action === 'profile.next') { midi?.stepProfile(1); return; }
  if (action === 'profile.prev') { midi?.stepProfile(-1); return; }
  if (action === 'project.nextSong') { await switchProjectSongByOffset(1); return; }
  if (action === 'project.prevSong') { await switchProjectSongByOffset(-1); return; }
  if (action.startsWith('project.song:')) { await selectProjectSongByIndex(Number(action.split(':')[1])); return; }
  if (action === 'scene.next') { await launchSceneByOffset(1); return; }
  if (action === 'scene.prev') { await launchSceneByOffset(-1); return; }
  if (action.startsWith('scene.launch:')) { await launchProjectScene(Number(action.split(':')[1])); return; }
}

/* ------------------------------------------------------------------ */
/* MIDI UI bindings                                                    */
/* ------------------------------------------------------------------ */
function bindMidiEvents() {
  buildMidiVirtualSurface();

  const withMidi = async (fn, okMessage = '') => {
    if (!midi) return;
    try {
      const snap = await fn();
      if (snap) renderMidiUI(snap);
      if (okMessage) toast(okMessage, 'ok', 2200);
    } catch (err) { toast(err?.message || 'MIDI operation failed.', 'error', 4600); }
  };

  if (dom.btnMidiEnable) {
    dom.btnMidiEnable.addEventListener('click', () => {
      if (!midi) return;
      withMidi(() => midi.init().then((snap) => {
        if (snap.connected) toast('MIDI connected', 'ok', 2400);
        else if (snap.error) toast(snap.error, 'error', 4600);
        else toast('MIDI access granted. No input is connected yet.', '', 3400);
        return snap;
      }));
    });
  }
  if (dom.btnMidiRefresh) {
    dom.btnMidiRefresh.addEventListener('click', () => {
      withMidi(() => midi.reconnect().then((snap) => {
        if (snap.connected) toast('MIDI input refreshed', 'ok', 2000);
        else if (snap.initialized) toast('No MIDI input connected. Plug in the LX25+ and refresh.', '', 3400);
        return snap;
      }));
    });
  }
  if (dom.midiInputSelect) {
    dom.midiInputSelect.addEventListener('change', () => {
      withMidi(() => midi.selectInput(dom.midiInputSelect.value).then((snap) => {
        toast(snap.connected ? `Using ${snap.selectedInputName || 'MIDI input'}` : 'MIDI input disconnected or none selected', snap.connected ? 'ok' : '', 2600);
        return snap;
      }));
    });
  }
  if (dom.midiChannelSelect) {
    dom.midiChannelSelect.addEventListener('change', () => {
      if (!midi) return;
      midi.setChannel(dom.midiChannelSelect.value === 'omni' ? 'omni' : Number(dom.midiChannelSelect.value));
    });
  }
  if (dom.midiAutoConnect) dom.midiAutoConnect.addEventListener('change', () => { midi?.setAutoConnect(dom.midiAutoConnect.checked); });
  if (dom.midiInputMonitor) dom.midiInputMonitor.addEventListener('change', () => { midi?.setInputMonitor(dom.midiInputMonitor.checked); });
  if (dom.midiOutputSelect) {
    dom.midiOutputSelect.addEventListener('change', () => {
      if (!midi) return;
      const id = dom.midiOutputSelect.value;
      midi.setOutput(id);
      const name = midi.selectedOutputName();
      toast(id ? `MIDI output: ${name}` : 'MIDI output off', 'ok', 2600);
    });
  }
  if (dom.midiOutputChannel) {
    dom.midiOutputChannel.addEventListener('change', () => {
      if (!midi) return;
      midi.setOutputChannel(Number(dom.midiOutputChannel.value));
      toast(`MIDI feedback channel ${dom.midiOutputChannel.value}`, 'ok', 2000);
    });
  }
  if (dom.midiLedFeedback) {
    dom.midiLedFeedback.addEventListener('change', () => {
      if (!midi) return;
      midi.setLedFeedback(dom.midiLedFeedback.checked);
      toast(dom.midiLedFeedback.checked ? 'LED feedback on' : 'LED feedback off', 'ok', 2200);
    });
  }
  if (dom.midiClockOut) {
    dom.midiClockOut.addEventListener('change', () => {
      if (!midi) return;
      midi.setClockOut(dom.midiClockOut.checked);
      toast(dom.midiClockOut.checked ? 'MIDI clock + transport out on (while playing)' : 'MIDI clock + transport out off', 'ok', 2600);
    });
  }
  if (dom.btnMidiRefreshOut) {
    dom.btnMidiRefreshOut.addEventListener('click', () => {
      withMidi(() => midi.reconnect().then((snap) => {
        toast('MIDI inputs and outputs refreshed', 'ok', 2000);
        return snap;
      }));
    });
  }
  if (dom.btnMidiOutputClear) {
    dom.btnMidiOutputClear.addEventListener('click', () => {
      if (!midi) return;
      midi.clearOutbox();
      renderMidiOutputLog(midi.getSnapshot());
    });
  }
  if (dom.midiProfileSelect) {
    dom.midiProfileSelect.addEventListener('change', () => {
      if (!midi) return;
      if (!midi.selectProfile(dom.midiProfileSelect.value)) toast('Could not select that profile.', 'error', 3600);
    });
  }
  if (dom.midiHardwarePreset) {
    dom.midiHardwarePreset.addEventListener('change', () => {
      if (!midi) return;
      midi.setHardwarePreset(dom.midiHardwarePreset.value);
      toast(dom.midiHardwarePreset.value === 'auto' ? 'LX25+ preset auto-detect enabled' : `Using LX25+ Preset ${dom.midiHardwarePreset.value} mapping`, 'ok', 2200);
    });
  }
  if (dom.midiEncoderMode) {
    dom.midiEncoderMode.addEventListener('change', () => {
      if (!midi) return;
      midi.setEncoderMode(dom.midiEncoderMode.value);
      const mode = ENCODER_MODES.find((m) => m.id === dom.midiEncoderMode.value);
      toast(`Knob encoder mode: ${mode ? mode.label : dom.midiEncoderMode.value}`, 'ok', 2600);
    });
  }
  if (dom.midiSoftTakeover) {
    dom.midiSoftTakeover.addEventListener('change', () => {
      if (!midi) return;
      const on = dom.midiSoftTakeover.checked;
      midi.setSoftTakeover(on);
      toast(on ? 'Soft takeover on: move the control to the current value to pick it up.' : 'Soft takeover off: absolute knobs and the fader apply immediately.', 'ok', 3000);
    });
  }
  if (dom.btnMidiProfileNew) {
    dom.btnMidiProfileNew.addEventListener('click', () => {
      if (!midi) return;
      const proposed = window.prompt('Name the new MIDI profile (it copies the active profile):', '');
      if (proposed === null) return;
      const result = midi.createProfile(proposed);
      if (!result.ok) toast(result.error || 'Could not create the profile.', 'error', 3800);
    });
  }
  if (dom.btnMidiProfileDelete) {
    dom.btnMidiProfileDelete.addEventListener('click', () => {
      if (!midi) return;
      const profile = midi.activeProfile();
      if (!profile) return;
      if (profile.builtin) { toast('Built-in profiles cannot be deleted. Create a custom profile from one instead.', '', 3600); return; }
      if (!window.confirm(`Delete the custom MIDI profile “${profile.name}”?`)) return;
      const result = midi.deleteProfile(profile.id);
      if (!result.ok) toast(result.error || 'Could not delete the profile.', 'error', 3800);
    });
  }
  if (dom.btnMidiResetMappings) {
    dom.btnMidiResetMappings.addEventListener('click', () => {
      if (!midi) return;
      const profile = midi.activeProfile();
      if (!profile) return;
      if (!window.confirm(`Reset all actions, Learn overrides and the keyboard zone for “${profile.name}”?`)) return;
      midi.resetProfileMappings();
      toast('Profile mappings reset to defaults', 'ok', 2400);
    });
  }
  if (dom.btnMidiExportConfig) {
    dom.btnMidiExportConfig.addEventListener('click', () => {
      if (!midi) return;
      try {
        const config = midi.exportConfig();
        const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
        downloadBlob(blob, 'pocket-remix-midi-config.json');
        toast('MIDI profiles and settings exported', 'ok', 2600);
      } catch (err) { toast(`Could not export MIDI config: ${err.message || err}`, 'error', 4200); }
    });
  }
  if (dom.btnMidiPanic) dom.btnMidiPanic.addEventListener('click', panicMidi);
  if (dom.btnMidiMonitorClear) dom.btnMidiMonitorClear.addEventListener('click', clearMidiMonitor);

  // Mapping editor (delegated)
  if (dom.midiMappings) {
    dom.midiMappings.addEventListener('change', (e) => {
      const select = e.target.closest('select[data-midi-action]');
      if (!select || !midi) return;
      const logical = select.dataset.midiAction;
      if (midi.setAction(logical, select.value)) {
        toast(`${LOGICAL_BY_ID[logical]?.label || logical} → ${MIDI_ACTIONS[select.value]?.label || select.value}`, 'ok', 2000);
      }
    });
    dom.midiMappings.addEventListener('click', (e) => {
      if (!midi) return;
      const learnBtn = e.target.closest('[data-midi-learn]');
      if (learnBtn) {
        const logical = learnBtn.dataset.midiLearn;
        if (midi.learnArmed?.logical === logical) {
          midi.cancelLearn();
          renderMidiUI(midi.getSnapshot());
          toast('MIDI Learn cancelled');
          return;
        }
        if (midi.armLearn(logical)) {
          const meta = LOGICAL_BY_ID[logical];
          toast(`MIDI Learn: ${logical === 'keyboard' ? 'press a keyboard key' : `move ${meta?.label || logical} on the LX25+ or virtual surface`} within 12 s.`, '', 3000);
        }
        return;
      }
      const clearBtn = e.target.closest('[data-midi-clear]');
      if (clearBtn) {
        const logical = clearBtn.dataset.midiClear;
        if (midi.clearMapping(logical)) {
          toast(`Cleared learned mapping for ${LOGICAL_BY_ID[logical]?.label || logical}`, 'ok', 2200);
          renderMidiUI(midi.getSnapshot());
        }
      }
    });
  }

  // Virtual surface buttons (transport, pads, footswitch)
  const virtualDown = (e) => {
    const btn = e.target.closest('[data-midi-virtual]');
    if (!btn || !midi) return;
    e.preventDefault();
    try { btn.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    btn.classList.add('active');
    midi.simulateControl(btn.dataset.midiVirtual, 1, { channel: midiVirtualChannel() });
  };
  const virtualUp = (e) => {
    const btn = e.target.closest('[data-midi-virtual]');
    if (!btn || !midi) return;
    btn.classList.remove('active');
    midi.simulateControl(btn.dataset.midiVirtual, 0, { channel: midiVirtualChannel() });
  };
  for (const container of [dom.midiVirtualTransport, dom.midiVirtualPads]) {
    if (!container) continue;
    container.addEventListener('pointerdown', virtualDown);
    container.addEventListener('pointerup', virtualUp);
    container.addEventListener('pointercancel', virtualUp);
    container.addEventListener('lostpointercapture', virtualUp);
  }
  if (dom.midiVirtualFootswitch) {
    dom.midiVirtualFootswitch.addEventListener('pointerdown', (e) => {
      if (!midi) return;
      e.preventDefault();
      try { dom.midiVirtualFootswitch.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      dom.midiVirtualFootswitch.classList.add('active');
      midi.simulateControl('footswitch', 1, { channel: midiVirtualChannel() });
    });
    const footUp = () => {
      dom.midiVirtualFootswitch.classList.remove('active');
      midi?.simulateControl('footswitch', 0, { channel: midiVirtualChannel() });
    };
    dom.midiVirtualFootswitch.addEventListener('pointerup', footUp);
    dom.midiVirtualFootswitch.addEventListener('pointercancel', footUp);
    dom.midiVirtualFootswitch.addEventListener('lostpointercapture', footUp);
  }

  // Virtual keyboard
  if (dom.midiVirtualKeys) {
    const keyDown = (e) => {
      const key = e.target.closest('.midi-key');
      if (!key || !midi) return;
      e.preventDefault();
      try { key.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      key.classList.add('active');
      midi.simulateControl('keyboard', 1, { note: Number(key.dataset.midiKey), velocity: 0.8, channel: midiVirtualChannel() });
    };
    const keyUp = (e) => {
      const key = e.target.closest('.midi-key');
      if (!key || !midi) return;
      key.classList.remove('active');
      midi.simulateControl('keyboard', 0, { note: Number(key.dataset.midiKey), channel: midiVirtualChannel() });
    };
    dom.midiVirtualKeys.addEventListener('pointerdown', keyDown);
    dom.midiVirtualKeys.addEventListener('pointerup', keyUp);
    dom.midiVirtualKeys.addEventListener('pointercancel', keyUp);
    dom.midiVirtualKeys.addEventListener('lostpointercapture', keyUp);
  }

  // Virtual knobs + fader + wheels
  if (dom.midiVirtualKnobs) {
    dom.midiVirtualKnobs.addEventListener('input', (e) => {
      const input = e.target.closest('input[data-midi-knob]');
      if (!input || !midi) return;
      const logical = input.dataset.midiKnob;
      const v = clamp(Number(input.value) / 127, 0, 1);
      const out = input.closest('.midi-knob')?.querySelector('output');
      if (out) out.textContent = String(Math.round(v * 100));
      midi.simulateControl(logical, v, { channel: midiVirtualChannel() });
    });
  }
  if (dom.midiVirtualFader) {
    dom.midiVirtualFader.addEventListener('input', () => {
      if (!midi) return;
      const v = clamp(Number(dom.midiVirtualFader.value) / 127, 0, 1);
      midi.simulateControl('fader1', v, { channel: midiVirtualChannel() });
    });
  }
  if (dom.midiVirtualBend) {
    dom.midiVirtualBend.addEventListener('input', () => {
      if (!midi) return;
      const v = clamp(Number(dom.midiVirtualBend.value) / 100, -1, 1);
      if (dom.midiVirtualBendOut) dom.midiVirtualBendOut.textContent = v.toFixed(2);
      midi.simulateControl('pitchBend', v, { channel: midiVirtualChannel() });
    });
    const spring = () => {
      if (!midi) return;
      dom.midiVirtualBend.value = '0';
      if (dom.midiVirtualBendOut) dom.midiVirtualBendOut.textContent = '0.00';
      midi.simulateControl('pitchBend', 0, { channel: midiVirtualChannel() });
    };
    dom.midiVirtualBend.addEventListener('pointerup', spring);
    dom.midiVirtualBend.addEventListener('pointercancel', spring);
    dom.midiVirtualBend.addEventListener('lostpointercapture', spring);
  }
  if (dom.midiVirtualMod) {
    dom.midiVirtualMod.addEventListener('input', () => {
      if (!midi) return;
      const raw = clamp(Number(dom.midiVirtualMod.value), 0, 127);
      if (dom.midiVirtualModOut) dom.midiVirtualModOut.textContent = String(Math.round(raw));
      midi.simulateControl('modWheel', raw / 127, { channel: midiVirtualChannel() });
    });
  }
}

/* ------------------------------------------------------------------ */
/* Desktop shell bridge (Electron)                                     */
/* ------------------------------------------------------------------ */
function setDesktopButtonDisabled(id, disabled) {
  if (dom[id]) dom[id].disabled = Boolean(disabled);
}

function appendDesktopLog(entry) {
  if (!entry) return;
  const line = typeof entry === 'string' ? entry : String(entry.line ?? entry.message ?? '');
  if (!line) return;
  const source = typeof entry === 'object' ? (entry.source || 'log') : 'log';
  const time = new Date((typeof entry === 'object' && entry.time) || Date.now())
    .toLocaleTimeString([], { hour12: false });
  for (const part of line.replace(/\r/g, '').split('\n')) {
    if (!part.trim()) continue;
    desktopLogLines.push(`[${time}] ${source}: ${part}`);
  }
  if (desktopLogLines.length > 260) desktopLogLines = desktopLogLines.slice(-260);
  if (dom.desktopServerLog) {
    dom.desktopServerLog.textContent = desktopLogLines.join('\n');
    dom.desktopServerLog.scrollTop = dom.desktopServerLog.scrollHeight;
  }
}

function renderDesktopStatus(status) {
  if (!dom.desktopServerPill) return;
  if (!isDesktop()) {
    dom.desktopServerPill.textContent = isIosNative() ? 'iOS shell' : 'Browser mode';
    dom.desktopServerPill.className = 'status-pill';
    return;
  }
  if (status && Array.isArray(status.logLines) && status.logLines.length && !desktopLogLines.length) {
    desktopLogLines = status.logLines.slice(-120).map((e) => {
      const time = new Date(e.time || Date.now()).toLocaleTimeString([], { hour12: false });
      return `[${time}] ${e.source || 'log'}: ${e.line || ''}`;
    });
    if (dom.desktopServerLog) {
      dom.desktopServerLog.textContent = desktopLogLines.join('\n');
      dom.desktopServerLog.scrollTop = dom.desktopServerLog.scrollHeight;
    }
  }
  const installed = Boolean(status?.installed);
  dom.desktopServerPill.textContent = status?.running ? 'Server running'
    : installed ? 'Server installed' : 'Setup needed';
  dom.desktopServerPill.className = `status-pill ${status?.running ? 'on' : installed ? '' : 'warn'}`.trim();
  if (dom.desktopServerDetail) {
    if (status?.running) {
      dom.desktopServerDetail.textContent = `Local server ${status.url || 'http://127.0.0.1:8000'} is running${status.pid ? ` (PID ${status.pid})` : ''}. The server URL is set automatically in Music; audio stays on this PC.`;
    } else if (status?.error) {
      dom.desktopServerDetail.textContent = status.error;
    } else if (installed) {
      dom.desktopServerDetail.textContent = 'Prerequisites are installed. Tap Start Local Server to launch FastAPI + Demucs in the background. The server listens on 127.0.0.1:8000.';
    } else {
      dom.desktopServerDetail.textContent = 'Tap Install Server Prerequisites to create the server virtual environment and download PyTorch/Demucs (require network; the first run takes several minutes). Python 3.10–3.12 and FFmpeg are separate system prerequisites.';
    }
  }
  if (dom.btnDesktopStartServer) dom.btnDesktopStartServer.disabled = !installed || Boolean(status?.running);
  if (dom.btnDesktopStopServer) dom.btnDesktopStopServer.disabled = !status?.running;
}

async function refreshDesktopUI() {
  if (!isDesktop()) {
    desktopStatus = null;
    renderDesktopStatus(null);
    if (dom.desktopServerPill) {
      dom.desktopServerPill.textContent = isIosNative() ? 'iOS shell' : 'Browser mode';
      dom.desktopServerPill.className = 'status-pill';
    }
    for (const id of ['btnDesktopStartServer', 'btnDesktopStopServer']) setDesktopButtonDisabled(id, true);
    return;
  }
  const status = await desktopServerStatus();
  desktopStatus = status;
  renderDesktopStatus(status);
}

async function refreshAudioOutputs() {
  const listEl = dom.desktopAudioOutputs;
  if (!listEl) return;
  let outputs = [];
  try { outputs = await listAudioOutputs(); } catch (_) { outputs = []; }
  listEl.innerHTML = '';
  if (!outputs.length) {
    const p = document.createElement('p');
    p.className = 'empty-note';
    p.textContent = 'No output labels available yet. The app follows the OS default audio device; open sound settings to choose it (Voicemeeter on Windows, PipeWire/PulseAudio/ALSA on Linux).';
    listEl.appendChild(p);
    return;
  }
  for (const out of outputs) {
    const row = document.createElement('div');
    row.className = 'list-item compact';
    const main = document.createElement('div');
    main.className = 'list-main';
    const strong = document.createElement('strong');
    strong.textContent = out.label || 'Audio output';
    const meta = document.createElement('span');
    meta.textContent = out.isDefault ? 'System default output' : 'Output device';
    main.appendChild(strong);
    main.appendChild(meta);
    row.appendChild(main);
    listEl.appendChild(row);
  }
}

async function waitForServerReady(url, timeoutMs = 40000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const health = await checkHealth(url);
      state.serverHealth = health || {};
      state.serverOk = true;
      updateServerUI();
      return health;
    } catch (_) {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  }
  return null;
}

async function setLocalServerUrl(url, opts = {}) {
  let normalized;
  try { normalized = normalizeServerUrl(url); }
  catch (err) { if (!opts.silent) toast(err.message || 'Invalid server URL.', 'error', 4200); return false; }
  const changed = normalized !== state.serverUrl;
  state.serverUrl = normalized;
  try { localStorage.setItem(LS.serverUrl, normalized); } catch (_) { /* ignore */ }
  if (dom.serverUrlInput) dom.serverUrlInput.value = normalized;
  if (dom.settingsServerUrl) dom.settingsServerUrl.value = normalized;
  if (changed) {
    state.aiQueue = [];
    state.serverLibrary = [];
    state.serverCache = emptyServerCache(); state.cacheRefreshPromise = null;
    renderAiQueue();
    renderServerLibrary([], '');
    renderCacheUI();
  }
  state.serverOk = false;
  state.serverHealth = null;
  updateServerUI();
  if (!opts.silent) {
    const health = await testServer(false, { loadLibrary: true });
    if (health) toast('Local server connected', 'ok', 3000);
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Native iOS shell bridge (Now Playing, remote commands, Files)       */
/* ------------------------------------------------------------------ */
function iosNowPlayingPayload() {
  const tr = state.currentTrack;
  if (!tr || !engine.initialized || !engine.loaded) {
    return { active: false, playing: false, title: '', artist: '', album: 'Pocket Remix Studio', duration: 0, elapsed: 0, rate: 0 };
  }
  const playing = Boolean(engine.playing);
  const duration = Math.max(0, Number(engine.duration) || 0);
  let elapsed = 0;
  try { elapsed = Number(engine.getSourcePos()) || 0; } catch (_) { elapsed = 0; }
  elapsed = Math.min(duration, Math.max(0, elapsed));
  const type = tr.sourceType || 'instant';
  const artist = type === 'demo' ? 'Original Demo' : type === 'ai' ? 'Neural stems' : 'Pocket Remix Studio';
  return {
    active: true,
    playing,
    title: tr.name || 'Untitled',
    artist,
    album: 'Pocket Remix Studio',
    duration,
    elapsed,
    rate: playing ? clamp(state.tempoPercent / 100, 0.5, 1.5) : 0,
    sourceType: type
  };
}

function syncIosNowPlaying(force = false) {
  if (!isIosNative()) return;
  const payload = iosNowPlayingPayload();
  const sig = JSON.stringify(payload);
  if (!force && sig === lastNowPlayingSig) return;
  lastNowPlayingSig = sig;
  iosSetNowPlaying(payload);
}

async function handleIosRemoteCommand(command, value = 0) {
  if (command === 'play' || command === 'togglePlayPause') {
    if (command === 'togglePlayPause' && engine.playing) return handleIosRemoteCommand('pause', 0);
    if (!engine.initialized) {
      try { await engine.init(); } catch (_) { return false; }
    }
    if (!engine.loaded) return false;
    try { await engine.ensureRunning(); } catch (_) { /* engine.play reports below */ }
    if (!engine.playing) await engine.play();
    refreshTransportUI();
    syncIosNowPlaying(true);
    return true;
  }
  if (command === 'pause') {
    if (engine.playing) engine.pause();
    refreshTransportUI();
    syncIosNowPlaying(true);
    return true;
  }
  if (command === 'stop') {
    if (engine.loaded) {
      if (engine.playing) engine.pause();
      engine.seek(0);
      lastTimeSecond = -1;
      refreshTransportUI();
      updateLoopUI();
    }
    syncIosNowPlaying(true);
    return true;
  }
  if (command === 'seek') {
    if (engine.initialized && engine.loaded) {
      engine.seek(clamp(Number(value) || 0, 0, engine.duration || 0));
      lastTimeSecond = -1;
      refreshTransportUI();
      updateLoopUI();
    }
    syncIosNowPlaying(true);
    return true;
  }
  if (command === 'sync') {
    syncIosNowPlaying(true);
    return true;
  }
  return false;
}

function setupIosBridge() {
  if (!isIosNative()) return;
  if (!iosRemoteCleanup) {
    iosRemoteCleanup = iosOnRemoteCommand((command, value) => {
      Promise.resolve(handleIosRemoteCommand(String(command || ''), Number(value) || 0))
        .catch((err) => console.warn('iOS remote command', err));
    });
  }
  syncIosNowPlaying(true);
}

async function setupDesktopBridge() {
  try { desktopInfo = await getDesktopInfo(); } catch (_) { desktopInfo = null; }
  const desktop = isDesktop();
  const iosNative = isIosNative();
  if (dom.desktopInfoLine) {
    if (desktop && desktopInfo) {
      const platform = desktopInfo.platform === 'win32' ? 'Windows'
        : desktopInfo.platform === 'linux' ? 'Linux' : (desktopInfo.platform || 'Desktop');
      dom.desktopInfoLine.textContent = `Desktop app ${desktopInfo.appVersion || ''} · ${platform} ${desktopInfo.arch || ''} · Electron ${desktopInfo.versions?.electron || ''} · secure local prs:// protocol. One-click neural server management and OS sound settings are available.`;
    } else if (iosNative) {
      const info = iosGetInfo();
      dom.desktopInfoLine.textContent = `Native iOS shell ${info.appVersion || ''} · SwiftUI/WKWebView host with AVAudioSession background playback, Files exports and Share sheet, Now Playing and native Core MIDI fallback. Desktop one-click neural server setup stays in the Windows/Linux app; connect this iPhone to your PC server URL in Music.`;
    } else {
      dom.desktopInfoLine.textContent = 'Browser/PWA mode. Desktop-only tools (one-click neural server install/start, server log, OS sound settings) are available in the Windows and Linux desktop app; the MIDI engine and virtual surface work here unchanged.';
    }
  }
  if (!desktopListenersBound) {
    desktopListenersBound = true;
    desktopOnServerLog((entry) => appendDesktopLog(entry));
    desktopOnServerStatus((status) => {
      desktopStatus = status;
      renderDesktopStatus(status);
    });
    desktopOnSetupOutput((payload) => {
      if (!payload) return;
      if (payload.message) {
        appendDesktopLog({ source: 'setup', line: payload.message, time: Date.now() });
        toast(payload.message, '', 4200);
      }
    });
  }
  await refreshDesktopUI();
  await refreshAudioOutputs();
}

async function installDesktopServerFlow() {
  if (!isDesktop()) {
    toast('One-click server setup is available in the desktop app. On the PWA use server/install_windows.ps1 or install_linux.sh.', '', 4800);
    return;
  }
  setDesktopButtonDisabled('btnDesktopInstallServer', true);
  if (dom.desktopServerPill) {
    dom.desktopServerPill.textContent = 'Installing…';
    dom.desktopServerPill.className = 'status-pill warn';
  }
  appendDesktopLog({ source: 'system', line: 'Installing Python prerequisites (PyTorch, Demucs, FastAPI). The first run downloads large packages; watch this log.', time: Date.now() });
  toast('Installing server prerequisites. Watch the local server log.', '', 4200);
  try {
    const result = await desktopInstallServer();
    if (result?.ok) toast('Server prerequisites installed. Tap Start Local Server.', 'ok', 4800);
    else toast(result?.error || 'Prerequisite install failed. See the log.', 'error', 5600);
  } catch (err) {
    toast(`Prerequisite install failed: ${err.message || err}`, 'error', 5600);
  } finally {
    await refreshDesktopUI();
  }
}

async function startDesktopServerFlow() {
  if (!isDesktop()) {
    toast('Start the optional local server from the desktop app, or connect to your own HTTPS server URL in Music.', '', 4600);
    return;
  }
  setDesktopButtonDisabled('btnDesktopStartServer', true);
  try {
    const result = await desktopStartServer();
    if (result?.ok) {
      desktopStatus = result.status || await desktopServerStatus();
      renderDesktopStatus(desktopStatus);
      const url = desktopStatus?.url || result.url || 'http://127.0.0.1:8000';
      await setLocalServerUrl(url, { silent: true });
      toast(`Local server process started. Waiting for ${state.serverUrl}…`, '', 3200);
      const health = await waitForServerReady(state.serverUrl, 40000);
      if (health) {
        toast('Neural server connected and ready', 'ok', 3800);
        loadServerLibrary();
      } else {
        toast('Server process is running but not answering yet. Watch the log, then tap Refresh status in Music.', '', 5200);
      }
    } else {
      toast(result?.error || 'Server did not start. Check the log.', 'error', 5200);
    }
  } catch (err) {
    toast(`Server did not start: ${err.message || err}`, 'error', 5200);
  } finally {
    await refreshDesktopUI();
  }
}

async function stopDesktopServerFlow() {
  if (!isDesktop()) { toast('Server controls are available in the desktop app.', '', 3600); return; }
  try {
    const result = await desktopStopServer();
    if (result?.ok) {
      toast('Local server stopped', 'ok', 2600);
      state.serverOk = false; state.serverHealth = null; state.serverLibrary = [];
      state.serverCache = emptyServerCache(); state.cacheRefreshPromise = null;
      renderServerLibrary([], '');
      renderCacheUI();
      updateServerUI();
    } else {
      toast(result?.error || 'Could not stop the server.', 'error', 4200);
    }
  } catch (err) {
    toast(`Could not stop the server: ${err.message || err}`, 'error', 4200);
  } finally {
    await refreshDesktopUI();
  }
}

async function openDesktopServerFolderFlow() {
  const result = await desktopOpenServerFolder();
  if (!result?.ok) toast(result?.error || 'Server folder is available in the desktop app.', '', 3600);
}

async function openDesktopAudioSettingsFlow() {
  const result = await desktopOpenAudioSettings();
  if (result?.ok) toast(result.message || 'Opened your OS sound settings. Choose Voicemeeter / PipeWire / PulseAudio / ALSA output there.', 'ok', 3600);
  else toast(result?.error || 'Open your OS sound settings to choose the audio output device.', '', 4600);
}

async function toggleDesktopFullscreenFlow() {
  const result = await desktopToggleFullscreen();
  if (!result?.ok) toast(result?.error || 'Fullscreen is not available here.', '', 3200);
}

function bindDesktopEvents() {
  if (dom.btnDesktopInstallServer) dom.btnDesktopInstallServer.addEventListener('click', installDesktopServerFlow);
  if (dom.btnDesktopStartServer) dom.btnDesktopStartServer.addEventListener('click', startDesktopServerFlow);
  if (dom.btnDesktopStopServer) dom.btnDesktopStopServer.addEventListener('click', stopDesktopServerFlow);
  if (dom.btnDesktopOpenFolder) dom.btnDesktopOpenFolder.addEventListener('click', openDesktopServerFolderFlow);
  if (dom.btnDesktopAudioSettings) dom.btnDesktopAudioSettings.addEventListener('click', openDesktopAudioSettingsFlow);
  if (dom.btnDesktopFullscreen) dom.btnDesktopFullscreen.addEventListener('click', toggleDesktopFullscreenFlow);
  if (dom.btnDesktopOutputsRefresh) dom.btnDesktopOutputsRefresh.addEventListener('click', () => { refreshAudioOutputs(); });
}

/* ------------------------------------------------------------------ */
/* Launch + bindings + boot                                            */
/* ------------------------------------------------------------------ */
function bindEvents() {
  bindMidiEvents();
  bindDesktopEvents();
  // Engine events keep transport, loop, grid and key-lock UI honest even when
  // playback changes without a direct button handler (natural end, pad hold, etc.).
  engine.on('transport', () => { refreshTransportUI(); updateLoopUI(); syncMidiFeedbackNow(); syncIosNowPlaying(true); });
  engine.on('loop', () => { updateLoopUI(); refreshPadStates(); syncMidiFeedbackNow(); });
  engine.on('rate', () => { refreshBpmUI(); refreshQuickModes(); refreshPadStates(); syncMidiFeedbackNow(); syncIosNowPlaying(true); });
  engine.on('grid', () => { refreshBpmUI(); syncMidiFeedbackNow(); });
  engine.on('reverse', () => { refreshQuickModes(); refreshPadStates(); syncMidiFeedbackNow(); });
  engine.on('trackloaded', () => { refreshTransportUI(); refreshBpmUI(); updateLoopUI(); syncMidiFeedbackNow(); syncIosNowPlaying(true); });
  engine.on('init', () => { updateCapabilityNotice(); refreshBpmUI(); updateSettingsDiagnosticsSoon(); syncIosNowPlaying(true); });

  dom.btnLaunch.addEventListener('click', () => { launchStudio().catch((err) => toast(err.message || 'Launch failed.', 'error', 5200)); });
  for (const btn of $$('.tab-btn')) btn.addEventListener('click', () => switchView(btn.dataset.view));
  dom.btnMode.addEventListener('click', () => {
    setMode(state.mode === 'beginner' ? 'advanced' : 'beginner');
    toast(state.mode === 'beginner' ? 'Beginner mode: simplified controls' : 'Advanced mode: fine controls visible');
    setMode(state.mode, { save: false });
  });
  dom.btnSettings.addEventListener('click', openSettings);

  // Transport
  dom.btnPlay.addEventListener('click', async () => {
    try {
      if (!engine.initialized) await engine.init();
      if (!engine.loaded) { toast('Load a track first.', 'error'); return; }
      if (engine.playing) engine.pause(); else await engine.play();
      refreshTransportUI();
      if (engine.playing) {
        setTimeout(() => {
          if (engine.playing && engine.ctx.state !== 'running') {
            toast('iOS is still holding Web Audio suspended. Keep this browser on screen, or open this page in Safari, then tap Play again.', '', 5600);
          }
        }, 550);
      }
    } catch (err) { toast(err.message || 'Playback failed.', 'error', 5000); }
  });
  dom.btnRestart.addEventListener('click', () => {
    if (!engine.loaded) return;
    engine.restart();
    refreshTransportUI();
    updateLoopUI();
  });
  dom.btnLoop.addEventListener('click', () => { toggleLoopButton().catch((err) => toast(err.message, 'error')); });
  dom.btnLoopIn.addEventListener('click', setLoopInAtPlayhead);
  dom.btnLoopOut.addEventListener('click', setLoopOutAtPlayhead);
  dom.btnLoopDrag.addEventListener('click', toggleLoopSelectMode);
  dom.btnLoopClear.addEventListener('click', clearLoopMarkers);

  // Waveform
  dom.waveform.addEventListener('pointerdown', onWavePointerDown);
  window.addEventListener('pointermove', onWavePointerMove, { passive: false });
  window.addEventListener('pointerup', onWavePointerEnd);
  window.addEventListener('pointercancel', onWavePointerEnd);

  // Mixer
  dom.channelStrips.addEventListener('click', (e) => {
    const btn = e.target.closest('.stem-btn');
    if (!btn) return;
    const key = btn.dataset.stem;
    if (!STEM_KEYS.includes(key)) return;
    if (btn.dataset.action === 'mute') toggleStemFlag(key, 'muted');
    else if (btn.dataset.action === 'solo') toggleStemFlag(key, 'solo');
  });
  dom.btnVocalIso.addEventListener('click', () => { if (engine.loaded) toggleIso('vocal'); else toast('Load a track first.'); });
  dom.btnInstrumental.addEventListener('click', () => { if (engine.loaded) toggleIso('instrumental'); else toast('Load a track first.'); });
  dom.btnReverse.addEventListener('click', () => {
    if (!engine.loaded) { toast('Load a track first.'); return; }
    engine.toggleReverse().then(() => { refreshQuickModes(); refreshPadStates(); }).catch((err) => toast(err.message || 'Reverse failed.', 'error', 5000));
  });

  // EQ
  for (const [band, input, output] of [['low', dom.eqLow, dom.eqLowOut], ['mid', dom.eqMid, dom.eqMidOut], ['high', dom.eqHigh, dom.eqHighOut]]) {
    const start = () => pushHistory();
    input.addEventListener('pointerdown', start);
    input.addEventListener('keydown', start);
    input.addEventListener('input', () => {
      state.eq[band] = clamp(Number(input.value) || 0, -12, 12);
      output.textContent = signed(state.eq[band]);
      if (engine.initialized) engine.setMasterEq(state.eq.low, state.eq.mid, state.eq.high);
      if (midi) midi.resetContinuous();
    });
  }

  // Tempo + pitch
  const tempoStart = () => pushHistory();
  dom.tempoSlider.addEventListener('pointerdown', tempoStart);
  dom.tempoSlider.addEventListener('keydown', tempoStart);
  dom.tempoSlider.addEventListener('input', () => {
    state.tempoPercent = clamp(Number(dom.tempoSlider.value) || 100, 75, 125);
    if (engine.initialized) engine.setTempo(state.tempoPercent / 100);
    if (midi) midi.resetContinuous();
    refreshBpmUI();
  });
  const pitchStart = () => pushHistory();
  dom.pitchSlider.addEventListener('pointerdown', pitchStart);
  dom.pitchSlider.addEventListener('keydown', pitchStart);
  dom.pitchSlider.addEventListener('input', () => {
    state.pitchSemitones = clamp(Number(dom.pitchSlider.value) || 0, -12, 12);
    if (engine.initialized) engine.setPitch(state.pitchSemitones);
    if (midi) midi.resetContinuous();
    refreshBpmUI();
  });
  let tapTimes = [];
  dom.btnTapTempo.addEventListener('click', () => {
    const now = performance.now();
    if (tapTimes.length && now - tapTimes[tapTimes.length - 1] > 2200) tapTimes = [];
    tapTimes.push(now);
    if (tapTimes.length > 9) tapTimes = tapTimes.slice(-9);
    toast(tapTimes.length < 2 ? 'Keep tapping the beat…' : 'Tap tempo reading…', '', 900);
    if (tapTimes.length >= 2) {
      const bpm = bpmFromTaps(tapTimes);
      if (bpm) {
        setBpmManual(bpm);
        toast(`Tap tempo: ${formatBpm(engine.bpm)} BPM`, 'ok', 1500);
      }
    }
  });
  dom.btnBpmEdit.addEventListener('click', () => {
    if (!engine.loaded) { toast('Load a track first.'); return; }
    const proposed = window.prompt('Enter the song BPM (40–240):', String(formatBpm(engine.bpm)));
    if (proposed === null) return;
    const bpm = Number(proposed);
    if (!Number.isFinite(bpm) || bpm < 40 || bpm > 240) { toast('Enter a BPM between 40 and 240.', 'error'); return; }
    setBpmManual(bpm);
  });
  dom.btnBpmHelp.addEventListener('click', () => toast('BPM and beat grid are detected automatically on import. Tap or Edit corrects them. Quantize makes loop, cue and sample pads land on the beat.', '', 5200));

  // Undo / redo / reset
  dom.btnUndo.addEventListener('click', undoMixer);
  if (dom.btnRedo) dom.btnRedo.addEventListener('click', redoMixer);
  dom.btnReset.addEventListener('click', resetMixer);

  // Pads
  dom.padBanks.addEventListener('click', (e) => {
    const btn = e.target.closest('.pad-bank-btn');
    if (!btn || !BANKS.includes(btn.dataset.bank)) return;
    state.activeBank = btn.dataset.bank;
    state.padEditMode = false;
    dom.btnPadEdit.classList.remove('active');
    state.sampleCaptureMode = false;
    renderPads();
    updateLoopUI();
  });
  dom.btnPadEdit.addEventListener('click', () => {
    state.padEditMode = !state.padEditMode;
    dom.btnPadEdit.classList.toggle('active', state.padEditMode);
    if (state.padEditMode) toast('Tap a pad to customize its label and action.');
    else toast('Pad editing off');
    refreshPadStates();
  });
  dom.btnSampleCapture.addEventListener('click', toggleSampleCaptureMode);
  dom.padEditForm.addEventListener('submit', (e) => {
    const submitter = e.submitter;
    if (!submitter || submitter.value === 'save') {
      e.preventDefault();
      savePadEditor();
    }
  });
  dom.padEditDialog.addEventListener('close', () => {
    state.padEditContext = null;
    state.padEditMode = false;
    dom.btnPadEdit.classList.remove('active');
    refreshPadStates();
  });

  // FX
  dom.fxTargets.addEventListener('click', (e) => {
    const btn = e.target.closest('.fx-target-btn');
    if (!btn || !TARGETS.includes(btn.dataset.target)) return;
    state.activeTarget = btn.dataset.target;
    if (midi) midi.resetContinuous();
    renderFxGrid();
  });
  dom.fxGrid.addEventListener('input', (e) => {
    const slider = e.target.closest('input[data-fx-slider]');
    if (!slider) return;
    const fx = slider.dataset.fxSlider;
    if (!EFFECT_IDS.includes(fx)) return;
    state.racks[state.activeTarget][fx] = clamp(Number(slider.value) / 100, 0, 1);
    if (engine.initialized) engine.setRackValue(state.activeTarget, fx, state.racks[state.activeTarget][fx]);
    if (midi) midi.resetContinuous();
    renderFxGrid();
  });
  dom.fxGrid.addEventListener('pointerdown', (e) => { if (e.target.closest('input[data-fx-slider]')) pushHistory(); });
  dom.fxGrid.addEventListener('keydown', (e) => { if (e.target.closest('input[data-fx-slider]')) pushHistory(); });
  dom.fxGrid.addEventListener('click', (e) => {
    const resetBtn = e.target.closest('[data-reset-fx]');
    if (!resetBtn) return;
    const fx = resetBtn.dataset.resetFx;
    pushHistory();
    state.racks[state.activeTarget][fx] = 0;
    if (engine.initialized) engine.setRackValue(state.activeTarget, fx, 0);
    if (midi) midi.resetContinuous();
    renderFxGrid();
  });
  dom.btnFxReset.addEventListener('click', clearCurrentTargetFx);
  dom.btnFxPresetApply.addEventListener('click', applySelectedFxPreset);
  dom.btnFxPresetSave.addEventListener('click', saveFxPresetFavorite);
  dom.btnFxPresetDelete.addEventListener('click', deleteFxPresetFavorite);
  dom.fxPresetSelect.addEventListener('change', () => { state.fxPresetId = dom.fxPresetSelect.value; });

  // Quantize
  dom.quantizeSelect.addEventListener('change', () => {
    const q = parseFloat(dom.quantizeSelect.value);
    state.quantize = Number.isFinite(q) ? clamp(q, 0, 8) : 1;
    engine.setQuantize(state.quantize);
    dom.settingsQuantize.value = String(state.quantize);
    try { localStorage.setItem(LS.quantize, String(state.quantize)); } catch (_) { /* ignore */ }
    toast(state.quantize > 0 ? `Quantize: ${formatBeats(state.quantize)} beat grid` : 'Quantize off: pads trigger immediately');
  });

  // File import
  if (dom.btnLiveStart) dom.btnLiveStart.addEventListener('click', () => { startLiveInput(); });
  if (dom.btnLiveStop) dom.btnLiveStop.addEventListener('click', stopLiveInput);
  if (dom.btnLiveRefresh) dom.btnLiveRefresh.addEventListener('click', () => { refreshLiveSources().catch(() => {}); });
  if (dom.btnLiveStream) dom.btnLiveStream.addEventListener('click', streamLiveFromPc);
  if (dom.btnLiveBenchmark) dom.btnLiveBenchmark.addEventListener('click', () => { benchmarkLiveOnPc(); });
  dom.btnPickFiles.addEventListener('click', () => dom.fileInput.click());
  dom.fileInput.addEventListener('change', () => {
    // Copy the live FileList before clearing the input; clearing .value can
    // empty the FileList itself in WebKit.
    const files = Array.from(dom.fileInput.files || []);
    dom.fileInput.value = '';
    if (!files.length) return;
    importFiles(files).catch((err) => { hideProcessing(); toast(err.message || 'Import failed.', 'error', 5200); });
  });
  dom.btnLoadDemo.addEventListener('click', () => {
    if (!engine.initialized) { toast('Tap Launch Studio first.', 'error'); return; }
    loadDemoTrack().catch((err) => toast(err.message || 'Could not load the demo.', 'error', 5000));
  });
  dom.splitModeSelect.addEventListener('change', () => {
    state.splitMode = dom.splitModeSelect.value === 'server' ? 'server' : 'instant';
    dom.settingsSplitMode.value = state.splitMode;
    try { localStorage.setItem(LS.splitMode, state.splitMode); } catch (_) { /* ignore */ }
    updateSplitModeHelp();
    if (state.splitMode === 'server' && state.serverUrl && !state.serverOk) testServer(false);
  });

  // Server
  dom.btnServerSave.addEventListener('click', async () => {
    const raw = dom.serverUrlInput.value.trim();
    let url = '';
    if (raw) {
      try { url = normalizeServerUrl(raw); }
      catch (err) { toast(err.message || 'Enter a valid server URL.', 'error'); return; }
    }
    const changed = url !== state.serverUrl;
    state.serverUrl = url;
    try { if (url) localStorage.setItem(LS.serverUrl, url); else localStorage.removeItem(LS.serverUrl); } catch (_) { /* ignore */ }
    dom.serverUrlInput.value = url;
    dom.settingsServerUrl.value = url;
    if (changed) { state.aiQueue = []; state.serverLibrary = []; state.serverCache = emptyServerCache(); state.cacheRefreshPromise = null; renderAiQueue(); renderServerLibrary([], ''); renderCacheUI(); }
    state.serverOk = false; state.serverHealth = null;
    updateServerUI();
    if (!url) { toast('Local server forgotten'); return; }
    const health = await testServer(false, { loadLibrary: true });
    if (health) toast('Local server connected', 'ok');
  });
  dom.btnServerRefresh.addEventListener('click', async () => {
    const health = await testServer(false, { loadLibrary: true });
    if (health) toast('Server status refreshed', 'ok', 1800);
  });
  dom.btnServerLibrary.addEventListener('click', () => { loadServerLibrary(); });
  if (dom.btnServerCacheRefresh) dom.btnServerCacheRefresh.addEventListener('click', async () => {
    if (!state.serverUrl) { toast('Connect the local server first.'); return; }
    if (state.cacheBusy) return;
    if (!state.serverOk) await testServer(true);
    if (!state.serverOk) { renderCacheUI(); toast('The local server is offline.', 'error', 4200); return; }
    await refreshServerCache(true);
    if (state.serverCache.error) toast(state.serverCache.error, 'error', 5200);
    else toast('Server stem cache refreshed', 'ok', 2000);
  });
  if (dom.btnClearServerCache) dom.btnClearServerCache.addEventListener('click', () => { clearAllCachedStems(); });
  if (dom.cacheList) {
    dom.cacheList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cache-delete]');
      if (!btn || btn.disabled) return;
      deleteCacheRow(btn.dataset.cacheDelete);
    });
  }
  if (dom.offlineLibrarySearch) {
    dom.offlineLibrarySearch.addEventListener('input', () => {
      state.offlineSearch = dom.offlineLibrarySearch.value;
      refreshOfflineLibrary();
    });
  }
  if (dom.serverLibrarySearch) {
    dom.serverLibrarySearch.addEventListener('input', () => {
      state.serverLibrarySearch = dom.serverLibrarySearch.value;
      renderServerLibrary(state.serverLibrary, state.serverLibraryError);
    });
  }
  if (dom.cacheSearch) {
    dom.cacheSearch.addEventListener('input', () => {
      state.cacheSearch = dom.cacheSearch.value;
      renderCacheUI();
    });
  }
  if (dom.cacheFilters) {
    dom.cacheFilters.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cache-filter]');
      if (!btn) return;
      state.cacheFilter = normalizeCacheFilter(btn.dataset.cacheFilter);
      renderCacheUI();
    });
  }
  if (dom.btnCacheSortLargest) {
    dom.btnCacheSortLargest.addEventListener('click', () => {
      state.cacheLargestFirst = !state.cacheLargestFirst;
      renderCacheUI();
    });
  }
  dom.btnServerClear.addEventListener('click', () => {
    state.serverUrl = ''; state.serverOk = false; state.serverHealth = null; state.serverLibrary = []; state.aiQueue = [];
    state.serverCache = emptyServerCache(); state.cacheRefreshPromise = null;
    try { localStorage.removeItem(LS.serverUrl); } catch (_) { /* ignore */ }
    dom.serverUrlInput.value = ''; dom.settingsServerUrl.value = '';
    renderAiQueue(); renderServerLibrary([], ''); renderCacheUI(); updateServerUI();
    toast('Local server forgotten');
  });

  // Session + recording + export
  dom.btnSessionSave.addEventListener('click', () => { saveSession(dom.sessionNameInput.value).catch((err) => toast(err.message || 'Could not save session.', 'error', 5000)); });
  dom.sessionNameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); dom.btnSessionSave.click(); } });
  dom.btnRecord.addEventListener('click', () => { toggleRecording().catch((err) => toast(err.message || 'Recording failed.', 'error', 5000)); });
  dom.btnRecord2.addEventListener('click', () => { toggleRecording().catch((err) => toast(err.message || 'Recording failed.', 'error', 5000)); });
  dom.btnExport.addEventListener('click', () => { exportWavFromUI(); });
  dom.btnExport2.addEventListener('click', () => { exportWavFromUI(); });
  dom.btnSaveSession.addEventListener('click', () => { saveSession('').catch((err) => toast(err.message || 'Could not save session.', 'error', 5000)); });

  // Multi-song projects + scene chains
  if (dom.btnProjectNameSave) dom.btnProjectNameSave.addEventListener('click', () => { renameLiveProject(dom.projectNameInput?.value || ''); });
  if (dom.projectNameInput) dom.projectNameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); dom.btnProjectNameSave?.click(); } });
  if (dom.btnProjectSongAdd) dom.btnProjectSongAdd.addEventListener('click', addProjectSongFromCurrent);
  if (dom.btnProjectSongPrev) dom.btnProjectSongPrev.addEventListener('click', () => { switchProjectSongByOffset(-1).catch(() => {}); });
  if (dom.btnProjectSongNext) dom.btnProjectSongNext.addEventListener('click', () => { switchProjectSongByOffset(1).catch(() => {}); });
  if (dom.projectSongList) {
    dom.projectSongList.addEventListener('click', (e) => {
      const loadBtn = e.target.closest('[data-song-load]');
      if (loadBtn) { loadProjectSong(loadBtn.dataset.songLoad).catch((err) => toast(err.message || 'Could not load that song.', 'error', 5000)); return; }
      const removeBtn = e.target.closest('[data-song-remove]');
      if (removeBtn) removeProjectSong(removeBtn.dataset.songRemove);
    });
  }
  if (dom.btnSceneSave) dom.btnSceneSave.addEventListener('click', () => { captureProjectScene('').catch((err) => toast(err.message || 'Could not capture that scene.', 'error', 5000)); });
  if (dom.btnScenePrev) dom.btnScenePrev.addEventListener('click', () => { launchSceneByOffset(-1).catch(() => {}); });
  if (dom.btnSceneNext) dom.btnSceneNext.addEventListener('click', () => { launchSceneByOffset(1).catch(() => {}); });
  if (dom.projectSceneList) {
    dom.projectSceneList.addEventListener('click', (e) => {
      const launchBtn = e.target.closest('[data-scene-launch]');
      if (launchBtn) { launchProjectScene(Number(launchBtn.dataset.sceneLaunch)).catch(() => {}); return; }
      const upBtn = e.target.closest('[data-scene-up]');
      if (upBtn) { moveProjectScene(Number(upBtn.dataset.sceneUp), -1); return; }
      const downBtn = e.target.closest('[data-scene-down]');
      if (downBtn) { moveProjectScene(Number(downBtn.dataset.sceneDown), 1); return; }
      const delBtn = e.target.closest('[data-scene-delete]');
      if (delBtn) deleteProjectScene(Number(delBtn.dataset.sceneDelete));
    });
  }

  // Portable project files (.prs.json)
  if (dom.btnProjectExport) dom.btnProjectExport.addEventListener('click', exportProjectFile);
  if (dom.btnProjectImport && dom.projectFileInput) {
    dom.btnProjectImport.addEventListener('click', () => dom.projectFileInput.click());
    dom.projectFileInput.addEventListener('change', async () => {
      const file = dom.projectFileInput.files && dom.projectFileInput.files[0];
      if (!file) return;
      try {
        await importProjectFile(file);
      } catch (err) {
        toast(err.message || 'Could not import that project file.', 'error', 5200);
      } finally {
        dom.projectFileInput.value = '';
      }
    });
  }

  // Spotify
  dom.btnSpotifyLogin.addEventListener('click', async () => {
    try {
      spotify.setClientId(dom.spotifyClientId.value);
      sessionStorage.setItem('prs_spotify_return', '1');
      await spotify.beginLogin(dom.spotifyClientId.value);
    } catch (err) { toast(err.message || 'Spotify login could not start.', 'error', 5200); }
  });
  dom.btnSpotifyLogout.addEventListener('click', () => {
    if (!window.confirm('Disconnect Spotify from Pocket Remix Studio?')) return;
    spotify.logout();
    state.spotifySnap = spotify.snapshot();
    state.spotifyAutoLoaded = false;
    state.spotifyList = []; state.spotifyListKind = ''; state.spotifyListTitle = '';
    state.spotifyProfile = null; state.spotifyProfileAttempted = false;
    state.spotifyDevicesFetched = false; state.spotifyDevicesError = '';
    renderSpotifyUI(state.spotifySnap);
    renderSpotifyList('Connect Spotify to browse your playlists, liked songs and search.');
    toast('Spotify disconnected');
  });
  dom.btnCopyRedirect.addEventListener('click', async () => {
    const text = dom.spotifyRedirectUri.textContent || '';
    try { await navigator.clipboard.writeText(text); toast('Redirect URI copied', 'ok'); }
    catch (_) { toast('Select and copy the Redirect URI shown above.'); }
  });
  dom.spPlay.addEventListener('click', () => { if (!spotify?.isAuthenticated()) { toast('Connect Spotify first.', 'error'); return; } runSpotifyAction(() => spotify.togglePlay()); });
  dom.spPrev.addEventListener('click', () => { if (!spotify?.isAuthenticated()) return; runSpotifyAction(() => spotify.previous()); });
  dom.spNext.addEventListener('click', () => { if (!spotify?.isAuthenticated()) return; runSpotifyAction(() => spotify.next()); });
  dom.spTransfer.addEventListener('click', async () => {
    if (!spotify?.isAuthenticated()) { toast('Connect Spotify first.', 'error'); return; }
    dom.spTransfer.disabled = true;
    try {
      await spotify.useBrowserPlayer();
      toast('This browser is now the Spotify device. Choose a track to play.', 'ok', 4000);
    } catch (err) { toast(err.message || 'Spotify player could not start in this browser.', 'error', 5200); }
    finally { dom.spTransfer.disabled = false; renderSpotifyUI(spotify.snapshot()); }
  });
  dom.btnSpDevices.addEventListener('click', async () => {
    if (!spotify?.isAuthenticated()) { toast('Connect Spotify first.', 'error'); return; }
    state.spotifyDevicesError = '';
    await refreshSpotifyDevices();
    if (state.spotifyDevicesError) toast(state.spotifyDevicesError, 'error', 4800);
    else toast('Spotify devices refreshed', 'ok');
  });
  dom.spDeviceSelect.addEventListener('change', () => {
    if (!spotify) return;
    spotify.setTargetDevice(dom.spDeviceSelect.value);
  });
  dom.spBrowseTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.pad-bank-btn');
    if (!btn || !btn.dataset.sptab) return;
    switchSpotifyTab(btn.dataset.sptab);
  });
  dom.btnSpSearch.addEventListener('click', () => {
    const q = dom.spSearchInput.value.trim();
    if (!q) { toast('Type something to search Spotify.'); return; }
    switchSpotifyTab('search');
    if (state.spotifyBrowseTab === 'search') loadSpotifyBrowseTab('search', q);
  });
  dom.spSearchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); dom.btnSpSearch.click(); } });

  // Settings
  dom.btnSettingsSave.addEventListener('click', (e) => { e.preventDefault(); saveSettingsFromDialog(); });
  dom.btnClearOffline.addEventListener('click', async () => {
    const items = loadLibraryMeta();
    const refs = referencesForCacheTargets(items.map((item) => ({ offlineId: item.id, hash: item.hash || '' })));
    const refNote = hasCacheReferences(refs)
      ? ` Still referenced by ${describeCacheReferences(refs)}; saved sessions and projects keep their hash links, but those songs will need the files re-imported.`
      : '';
    if (!window.confirm(`Remove all imported tracks from the Offline Library? This does not delete server cached stems or your original files.${refNote}`)) return;
    try {
      await clearOfflineLibrary();
      refreshOfflineLibrary();
      updateSettingsDiagnostics().catch(() => {});
      toast('Offline Library cleared', 'ok');
    } catch (err) { toast(err.message || 'Could not clear the Offline Library.', 'error', 5000); }
  });

  // Resize + visibility
  const relayout = () => {
    resizeWaveform();
    for (const key of STEM_KEYS) stemFaders[key]?.sync();
    masterFaderControl?.sync();
    if (engine.loaded) state.waveDirty = true;
  };
  window.addEventListener('resize', relayout, { passive: true });
  window.addEventListener('orientationchange', () => setTimeout(relayout, 220));
  if (typeof ResizeObserver !== 'undefined') {
    try { new ResizeObserver(() => resizeWaveform()).observe(dom.waveWrap); } catch (_) { /* ignore */ }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (engine.initialized) engine.resume().catch(() => {});
      if (state.activeView === 'spotify' && spotify?.isAuthenticated()) spotify.startPolling();
      relayout();
      syncIosNowPlaying(true);
    } else {
      // Send the exact position before iOS backgrounds the web process; the
      // native Now Playing controller extrapolates from here while playing.
      syncIosNowPlaying(true);
    }
  });
  window.addEventListener('keydown', (e) => {
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button' || tag === 'a' || e.target?.isContentEditable) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redoMixer(); else undoMixer();
      return;
    }
    if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redoMixer();
      return;
    }
    if (e.code === 'Space') { e.preventDefault(); dom.btnPlay.click(); }
    else if (e.key >= '1' && e.key <= '8' && state.activeView === 'remix' && state.activeBank === 'loops') {
      const index = Number(e.key) - 1;
      const btn = dom.padGrid.querySelector(`.pad-btn[data-index="${index}"]`);
      if (btn) btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 999, button: 0 }));
    }
  }, { passive: false });
}

async function launchStudio() {
  if (state.launching) return;
  state.launching = true;
  dom.btnLaunch.disabled = true;
  // Start Web MIDI inside the user gesture so browsers may grant it without a later prompt.
  if (midi && !midi.access) midi.init().catch(() => {});
  showProcessing('LAUNCHING STUDIO', 'Starting the audio engine', 'Unlocking audio, loading worklets and preparing the mixer…', 12, 'Tap once; iOS requires a gesture before sound can start.');
  try {
    await engine.init();
    await engine.ensureRunning();
    ensureMidiSampler();
    capabilities = browserCapabilities();
    updateCapabilityNotice();
    setProcessing({ percent: 60, kicker: 'AUDIO ENGINE', title: 'Audio engine ready', detail: engine.keyLockActive ? 'Independent key lock and bitcrusher worklets loaded.' : 'Running with turntable-linked pitch fallback.', note: engine.keyLockActive ? 'Tempo and pitch now work independently.' : 'AudioWorklet was unavailable in this browser context.' });
    await tick(45);
    dom.startup.classList.add('hidden');
    state.launched = true;
    if (!rafStarted) { rafStarted = true; requestAnimationFrame(frame); }
    hideProcessing();
    refreshBpmUI();
    refreshTransportUI();
    updateSettingsDiagnosticsSoon();
    if (!engine.loaded) {
      try { await loadDemoTrack(); }
      catch (err) { hideProcessing(); toast(err.message || 'Demo could not load. Import a song from Music.', 'error', 5200); }
    }
    if (state.serverUrl) { testServer(true).then((h) => { if (h) loadServerLibrary(); }); }
    if (navigator.audioSession) { try { navigator.audioSession.type = 'playback'; } catch (_) { /* ignore */ } }
    state.launching = false;
    dom.btnLaunch.disabled = false;
  } catch (err) {
    launchError = err.message || String(err);
    hideProcessing();
    dom.startup.classList.remove('hidden');
    dom.btnLaunch.disabled = false;
    dom.btnLaunch.textContent = 'Retry Launch';
    const copy = dom.startup.querySelector('.startup-copy');
    if (copy) copy.textContent = `The audio engine could not start: ${launchError}. Tap Retry. If it still fails, make sure the page is open over HTTPS in Safari.`;
    state.launching = false;
  }
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Service worker registration failed', err));
}

function loadPrefs() {
  try { state.mode = localStorage.getItem(LS.mode) === 'advanced' ? 'advanced' : 'beginner'; } catch (_) { state.mode = 'beginner'; }
  let q = 1;
  try { q = parseFloat(localStorage.getItem(LS.quantize)); } catch (_) { q = 1; }
  state.quantize = [0, 0.25, 0.5, 1].includes(q) ? q : 1;
  try { state.serverUrl = localStorage.getItem(LS.serverUrl) || ''; } catch (_) { state.serverUrl = ''; }
  try { state.splitMode = localStorage.getItem(LS.splitMode) === 'server' ? 'server' : 'instant'; } catch (_) { state.splitMode = 'instant'; }
  state.padConfigs = loadPadConfigs();
  savedFxPresets = loadSavedFxPresets();
  sessions = loadSessions();
  liveProject = loadLiveProject();
  state.activeView = 'remix';
}

async function boot() {
  bindDom();
  loadPrefs();
  engine.setQuantize(state.quantize);
  capabilities = browserCapabilities();
  spotify = new SpotifyController({ onChange: handleSpotifyChange });
  state.spotifySnap = spotify.snapshot();
  midi = new MidiController({
    onAction: handleMidiAction,
    onChange: handleMidiChange,
    onMonitor: handleMidiMonitor,
    onLearn: handleMidiLearn,
    onProfileSwitch: handleMidiProfileSwitch,
    getCurrentValue: getMidiActionValue,
    getActionActive: getMidiActionActive,
    getTransportInfo: getMidiTransportInfo
  });
  midiSnapshot = midi.getSnapshot();
  liveInput = new LiveInputEngine(engine, { onChange: handleLiveInputChange });
  setMode(state.mode, { save: false });
  dom.spotifyRedirectUri.textContent = `${location.origin}${location.pathname}`;
  if (spotify.clientId) dom.spotifyClientId.value = spotify.clientId;
  dom.splitModeSelect.value = state.splitMode;
  dom.settingsSplitMode.value = state.splitMode;
  dom.quantizeSelect.value = String(state.quantize);
  dom.settingsQuantize.value = String(state.quantize);
  dom.serverUrlInput.value = state.serverUrl;
  dom.settingsServerUrl.value = state.serverUrl;

  buildChannelStrips();
  buildFxGrid();
  refreshFxPresetSelect();
  renderPads();
  refreshOfflineLibrary();
  renderServerLibrary([], '');
  renderCacheUI();
  liveSnapshot = liveInput.snapshot();
  renderLiveInputUI();
  refreshLiveSources().catch(() => {});
  updateServerUI();
  renderSessionList();
  renderProjectUI();
  renderLatestTake();
  renderAiQueue();
  renderSpotifyUI(state.spotifySnap);
  renderSpotifyList(spotify.isAuthenticated() ? 'Loading your Spotify library…' : 'Connect Spotify to browse your playlists, liked songs and search.');
  updateSpotifyTabs();
  syncMixerControlsToState();
  refreshTrackUI();
  refreshBpmUI();
  refreshTransportUI();
  updateCapabilityNotice();
  updateLoopUI();
  bindEvents();
  setupIosBridge();
  renderMidiUI(midiSnapshot);
  resizeWaveform();
  registerServiceWorker();
  setupDesktopBridge().catch((err) => console.warn('Desktop bridge setup', err));
  if (isDesktop() || isIosNative()) midi.init().catch(() => {});

  // OAuth redirect return
  try {
    const result = await spotify.handleRedirectCallback();
    if (result?.handled) {
      if (result.error) toast(result.error, 'error', 5200);
      else {
        toast('Spotify connected.', 'ok', 2800);
        if (sessionStorage.getItem('prs_spotify_return')) {
          sessionStorage.removeItem('prs_spotify_return');
          switchView('spotify');
        }
      }
      state.spotifySnap = spotify.snapshot();
      renderSpotifyUI(state.spotifySnap);
    }
  } catch (err) { toast(err.message || 'Spotify login failed.', 'error', 5200); }

  if (state.serverUrl) {
    testServer(true).then((h) => { if (h) loadServerLibrary(); });
  }
  // Refresh server diagnostics even before launch so settings are not blank.
  updateSettingsDiagnosticsSoon();
}

// Read-only convenience hook for diagnostics in Safari Web Inspector and for the
// automated E2E checks. Nothing in the app depends on it, and it exposes no secrets.
if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'pocketRemixStudio', {
    value: Object.freeze({
      engine,
      state,
      saveBlobOffline: saveFileOffline,
      get spotify() { return spotify; },
      get midi() { return midi; },
      get midiSampler() { return midiSampler; },
      get midiSnapshot() { return midiSnapshot; },
      get liveInput() { return liveInput; },
      get project() { return liveProject; },
      refreshServerCache,
      clearAllCachedStems,
      deleteCacheRow,
      cacheRows,
      buildProjectFile,
      applyImportedProject,
      applyProjectMixToCurrentTrack,
      normalizeLiveProject,
      captureCurrentProjectSong,
      captureProjectScene,
      launchProjectScene,
      launchSceneByOffset,
      deleteProjectScene,
      moveProjectScene,
      loadProjectSong,
      switchProjectSongByOffset,
      selectProjectSongByIndex,
      drainPendingProject: maybeApplyPendingProject,
      get wave() { return waveState; }
    }),
    configurable: true
  });
}

boot().catch((err) => {
  console.error('Pocket Remix Studio boot failure', err);
  toast(`Startup error: ${err?.message || err}`, 'error', 7000);
});
