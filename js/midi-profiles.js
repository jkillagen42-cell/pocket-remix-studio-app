/**
 * Pocket Remix Studio — MIDI profiles, default LX25+ mapping and pure routing logic.
 *
 * Official Nektar Impact LX25+ User Guide facts used here:
 *  - Pad Map 1 sends MIDI notes 36–43.
 *  - User Preset 1 (GM Instrument): pots CC 74, 71, 5, 84, 78, 76, 77, 10; fader CC 7.
 *  - User Preset 4 (Learn Friendly 1): pots CC 89, 90, 96, 97, 116, 117, 118, 119; fader CC 3.
 *  - User Preset 5 (Learn Friendly 2): pots CC 80–87; fader CC 3.
 *  - User Presets 2/3 (GM Mixer 1–8 / 9–16) share CC 7 and are not auto-distinguishable
 *    without channel context, so they are documented as a manual/Learn case.
 *  - The 25-note keybed is treated as the C3–C5 chromatic zone (MIDI 48–72) for sample playback.
 * Transport CC 102–107 follow the Ardour LX community map on channel 16; they are Learnable if
 * your unit's preset sends different messages.
 */

export const MIDI_PROFILE_FORMAT = 2;
export const DEFAULT_KEYBOARD_ZONE = Object.freeze({ low: 48, high: 72 });

export const HARDWARE_PRESETS = Object.freeze([
  { id: 'auto', label: 'Auto-detect LX25+ preset' },
  { id: '1', label: 'Preset 1 · GM Instrument' },
  { id: '4', label: 'Preset 4 · Learn Friendly 1' },
  { id: '5', label: 'Preset 5 · Learn Friendly 2' }
]);

/**
 * How incoming knob CC values are interpreted. Absolute knobs use the CC value
 * directly; relative modes treat each message as a signed movement for endless
 * encoders. Relative modes only apply to physical knob CCs that drive
 * continuous actions; virtual sliders stay absolute.
 */
export const ENCODER_MODES = Object.freeze([
  {
    id: 'absolute',
    label: 'Absolute (0–127)',
    hint: 'Knob CC 0–127 sets the amount directly.'
  },
  {
    id: 'relative-offset',
    label: 'Relative · centre 64 (65 = +1, 63 = −1)',
    hint: 'Delta = CC value − 64, so 64 is no movement and 65–127/1–63 step up/down.'
  },
  {
    id: 'relative-twos',
    label: 'Relative · two’s complement (1 = +1, 127 = −1)',
    hint: '1–63 = +1…+63; 65–127 = −63…−1; 64/0 = no movement.'
  },
  {
    id: 'relative-sign',
    label: 'Relative · sign bit (1 = +1, 65 = −1)',
    hint: '1–63 = +1…+63; 65–127 = −1…−63; 64/0 = no movement.'
  }
]);
export const ENCODER_MODE_IDS = Object.freeze(ENCODER_MODES.map((m) => m.id));

export function encoderModeLabel(mode) {
  return ENCODER_MODES.find((m) => m.id === mode)?.label || ENCODER_MODES[0].label;
}

/**
 * Decode one relative-encoder CC value into a signed step count.
 * Returns null when the mode is absolute (or unknown).
 */
export function decodeRelativeDelta(mode, rawValue) {
  const raw = Math.max(0, Math.min(127, Math.round(Number(rawValue) || 0)));
  if (mode === 'relative-offset') return raw - 64;
  if (mode === 'relative-twos') {
    if (raw === 0 || raw === 64) return 0;
    return raw < 64 ? raw : raw - 128;
  }
  if (mode === 'relative-sign') {
    if (raw === 0 || raw === 64) return 0;
    return raw < 64 ? raw : -(raw - 64);
  }
  return null;
}

export function isRelativeEncoderMode(mode) {
  return mode === 'relative-offset' || mode === 'relative-twos' || mode === 'relative-sign';
}

/**
 * Stateful CC processor for endless knobs (relative modes) and absolute
 * knobs/faders (soft takeover). Pure logic: no Web MIDI or DOM dependencies,
 * so the routing behavior is unit-tested in Node.
 *
 * - Relative mode accumulates signed deltas into a 0–127 CC-scale value per
 *   profile/logical control and seeds the first accumulator from the current
 *   action value, so the first detent never jumps.
 * - Soft takeover suppresses absolute values until the physical controller
 *   crosses the current action value, then engages without applying a jump.
 * - State is cleared on profile/mapping/preset/device changes and whenever the
 *   app applies external mixer state (undo, preset, session, FX target change).
 */
export class ContinuousCcProcessor {
  constructor({ getCurrentValue = () => null } = {}) {
    this.getCurrentValue = typeof getCurrentValue === 'function' ? getCurrentValue : () => null;
    this.states = new Map();
  }

  _key(profileId, logical) {
    return `${profileId || 'profile'}:${logical}`;
  }

  clearAll() {
    this.states.clear();
  }

  clearProfile(profileId) {
    const prefix = `${profileId || 'profile'}:`;
    for (const key of Array.from(this.states.keys())) {
      if (key.startsWith(prefix)) this.states.delete(key);
    }
  }

  forgetLogical(logical) {
    const suffix = `:${logical}`;
    for (const key of Array.from(this.states.keys())) {
      if (key.endsWith(suffix)) this.states.delete(key);
    }
  }

  _seedValue(action, logical) {
    let value;
    try { value = this.getCurrentValue(action, logical); }
    catch (_) { value = null; }
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null;
  }

  process({
    profileId = '',
    logical,
    action,
    rawValue,
    encoderMode = 'absolute',
    relative = false,
    softTakeover = false
  } = {}) {
    const raw = Math.max(0, Math.min(127, Math.round(Number(rawValue) || 0)));
    const modeKey = relative ? encoderMode : (softTakeover ? 'absolute-takeover' : 'absolute');
    const key = this._key(profileId, logical);
    let state = this.states.get(key);
    if (!state || state.action !== action || state.mode !== modeKey) {
      state = {
        action, mode: modeKey,
        engaged: !relative && !softTakeover,
        prevRaw: null, accumulator: null
      };
      this.states.set(key, state);
    }

    if (relative) {
      const delta = decodeRelativeDelta(encoderMode, raw) ?? 0;
      let seeded = false;
      if (state.accumulator == null) {
        const seed = this._seedValue(action, logical);
        state.accumulator = seed == null ? 64 : Math.round(seed * 127);
        seeded = true;
      }
      const prev = state.accumulator;
      const next = Math.max(0, Math.min(127, prev + delta));
      state.accumulator = next;
      const changed = next !== prev;
      let phase = delta > 0 ? 'up' : delta < 0 ? 'down' : 'idle';
      if (!changed && delta !== 0) phase = 'limit';
      return {
        relative: true, encoderMode, delta, rawValue: raw, value01: next / 127,
        dispatch: changed, changed, phase, seeded,
        pickup: false, engaged: true, takenOver: false,
        targetValue: null, targetRaw: null
      };
    }

    if (softTakeover) {
      const targetSeed = this._seedValue(action, logical);
      if (targetSeed == null) {
        // Unknown target value: do not block the control; apply directly.
        state.engaged = true;
        state.prevRaw = raw;
        return {
          relative: false, encoderMode, delta: 0, rawValue: raw, value01: raw / 127,
          dispatch: true, changed: true, phase: 'move', seeded: false,
          pickup: false, engaged: true, takenOver: false,
          targetValue: null, targetRaw: null
        };
      }
      const targetRaw = Math.max(0, Math.min(127, Math.round(targetSeed * 127)));
      const base = {
        relative: false, encoderMode, delta: 0, rawValue: raw,
        targetValue: targetSeed, targetRaw
      };
      if (state.engaged) {
        state.prevRaw = raw;
        return {
          ...base, value01: raw / 127, dispatch: true, changed: true, phase: 'move',
          seeded: false, pickup: false, engaged: true, takenOver: true
        };
      }
      const prevRaw = state.prevRaw;
      state.prevRaw = raw;
      const equal = raw === targetRaw;
      const crossed = prevRaw != null && (
        (prevRaw < targetRaw && raw >= targetRaw) ||
        (prevRaw > targetRaw && raw <= targetRaw)
      );
      if (equal || crossed) {
        state.engaged = true;
        // Pickup applies the current action value (no jump); the next message moves from there.
        return {
          ...base, value01: targetSeed, dispatch: false, changed: false, phase: 'pickup',
          seeded: false, pickup: true, engaged: true, takenOver: true
        };
      }
      return {
        ...base, value01: targetSeed, dispatch: false, changed: false, phase: 'waiting',
        seeded: false, pickup: false, engaged: false, takenOver: false
      };
    }

    state.engaged = true;
    state.prevRaw = raw;
    return {
      relative: false, encoderMode, delta: 0, rawValue: raw, value01: raw / 127,
      dispatch: true, changed: true, phase: 'move', seeded: false,
      pickup: false, engaged: true, takenOver: false,
      targetValue: null, targetRaw: null
    };
  }
}

export const LX25_KNOB_CCS = Object.freeze({
  '1': Object.freeze([74, 71, 5, 84, 78, 76, 77, 10]),
  '4': Object.freeze([89, 90, 96, 97, 116, 117, 118, 119]),
  '5': Object.freeze([80, 81, 82, 83, 84, 85, 86, 87])
});
export const LX25_FADER_CC = Object.freeze({ '1': 7, '4': 3, '5': 3 });

export const TRANSPORT_CC = Object.freeze({
  transportLoop: 102,
  transportRewind: 103,
  transportForward: 104,
  transportStop: 105,
  transportPlay: 106,
  transportRecord: 107
});

export const ACTION_GROUPS = Object.freeze([
  'Stems', 'Samples', 'Loops', 'Effects', 'Master', 'Transport', 'Sampler', 'Profile', 'Edit', 'Project'
]);

const A = (id, label, group, extra = {}) => Object.freeze({ id, label, group, ...extra });
export const MIDI_ACTIONS = Object.freeze({
  // Stems
  'stem.toggleMute:vocals': A('stem.toggleMute:vocals', 'Toggle Vocals stem', 'Stems'),
  'stem.toggleMute:drums': A('stem.toggleMute:drums', 'Toggle Drums stem', 'Stems'),
  'stem.toggleMute:bass': A('stem.toggleMute:bass', 'Toggle Bass stem', 'Stems'),
  'stem.toggleMute:other': A('stem.toggleMute:other', 'Toggle Other stem', 'Stems'),
  'stem.volume:vocals': A('stem.volume:vocals', 'Vocals volume', 'Stems', { continuous: true }),
  'stem.volume:drums': A('stem.volume:drums', 'Drums volume', 'Stems', { continuous: true }),
  'stem.volume:bass': A('stem.volume:bass', 'Bass volume', 'Stems', { continuous: true }),
  'stem.volume:other': A('stem.volume:other', 'Other volume', 'Stems', { continuous: true }),
  'vocal.iso': A('vocal.iso', 'Vocal Isolate toggle', 'Stems'),
  'instrumental': A('instrumental', 'Instrumental toggle', 'Stems'),
  'reverse.toggle': A('reverse.toggle', 'Reverse playback toggle', 'Stems'),
  'brake.hold': A('brake.hold', 'Vinyl Brake (momentary)', 'Stems', { momentary: true }),

  // Samples
  'sample.capture': A('sample.capture', 'Arm 1-beat sample capture', 'Samples'),
  'sample.capture:0': A('sample.capture:0', 'Capture 1 beat to Sample 1', 'Samples'),
  'sample.capture:1': A('sample.capture:1', 'Capture 1 beat to Sample 2', 'Samples'),
  'sample.capture:2': A('sample.capture:2', 'Capture 1 beat to Sample 3', 'Samples'),
  'sample.capture:3': A('sample.capture:3', 'Capture 1 beat to Sample 4', 'Samples'),
  'sample.trigger:0': A('sample.trigger:0', 'Trigger Sample 1', 'Samples'),
  'sample.trigger:1': A('sample.trigger:1', 'Trigger Sample 2', 'Samples'),
  'sample.trigger:2': A('sample.trigger:2', 'Trigger Sample 3', 'Samples'),
  'sample.trigger:3': A('sample.trigger:3', 'Trigger Sample 4', 'Samples'),
  'sample.trigger:4': A('sample.trigger:4', 'Trigger Sample 5', 'Samples'),
  'sample.trigger:5': A('sample.trigger:5', 'Trigger Sample 6', 'Samples'),
  'sample.trigger:6': A('sample.trigger:6', 'Trigger Sample 7', 'Samples'),
  'sample.trigger:7': A('sample.trigger:7', 'Trigger Sample 8', 'Samples'),

  // Loops
  'loop.toggle:0.25': A('loop.toggle:0.25', 'Loop 1/4 beat', 'Loops'),
  'loop.toggle:0.5': A('loop.toggle:0.5', 'Loop 1/2 beat', 'Loops'),
  'loop.toggle:1': A('loop.toggle:1', 'Loop 1 beat', 'Loops'),
  'loop.toggle:2': A('loop.toggle:2', 'Loop 2 beats', 'Loops'),
  'loop.toggle:4': A('loop.toggle:4', 'Loop 4 beats', 'Loops'),
  'loop.toggle:8': A('loop.toggle:8', 'Loop 8 beats', 'Loops'),
  'loop.toggle:16': A('loop.toggle:16', 'Loop 16 beats', 'Loops'),
  'loop.toggle:custom': A('loop.toggle:custom', 'Loop chosen length', 'Loops'),
  'loop.length': A('loop.length', 'Loop length knob (1/4–16 beats)', 'Loops', { continuous: true }),

  // Effects
  'fx.lowpass': A('fx.lowpass', 'Low-pass amount', 'Effects', { continuous: true }),
  'fx.highpass': A('fx.highpass', 'High-pass amount', 'Effects', { continuous: true }),
  'fx.intensity': A('fx.intensity', 'Effects intensity (rack macro)', 'Effects', { continuous: true }),
  'fx.modulation': A('fx.modulation', 'Effect modulation (flanger + echo)', 'Effects', { continuous: true }),
  'fx.reverb': A('fx.reverb', 'Reverb amount', 'Effects', { continuous: true }),
  'fx.echo': A('fx.echo', 'Echo amount', 'Effects', { continuous: true }),
  'fx.delay': A('fx.delay', 'Delay amount', 'Effects', { continuous: true }),
  'fx.distortion': A('fx.distortion', 'Distortion amount', 'Effects', { continuous: true }),
  'fx.bassboost': A('fx.bassboost', 'Bass Boost amount', 'Effects', { continuous: true }),
  'fx.flanger': A('fx.flanger', 'Flanger amount', 'Effects', { continuous: true }),
  'fx.bitcrusher': A('fx.bitcrusher', 'Bitcrusher amount', 'Effects', { continuous: true }),
  'fx.vinyl': A('fx.vinyl', 'Vinyl amount', 'Effects', { continuous: true }),

  // Master
  'master.volume': A('master.volume', 'Master volume', 'Master', { continuous: true }),
  'master.eq:low': A('master.eq:low', 'Master EQ · Low', 'Master', { continuous: true }),
  'master.eq:mid': A('master.eq:mid', 'Master EQ · Mid', 'Master', { continuous: true }),
  'master.eq:high': A('master.eq:high', 'Master EQ · High', 'Master', { continuous: true }),
  'tempo.set': A('tempo.set', 'Tempo (75–125%)', 'Master', { continuous: true }),
  'pitch.set': A('pitch.set', 'Pitch (±12 semitones)', 'Master', { continuous: true }),

  // Transport
  'transport.togglePlay': A('transport.togglePlay', 'Play / Pause', 'Transport'),
  'transport.stop': A('transport.stop', 'Stop and return to start', 'Transport'),
  'transport.restart': A('transport.restart', 'Restart from beginning', 'Transport'),
  'transport.toggleRecord': A('transport.toggleRecord', 'Record live remix', 'Transport'),
  'transport.toggleLoop': A('transport.toggleLoop', 'Loop toggle', 'Transport'),
  'transport.seekBack': A('transport.seekBack', 'Rewind / seek back 4 beats', 'Transport'),
  'transport.seekForward': A('transport.seekForward', 'Forward / seek ahead 4 beats', 'Transport'),
  'transport.prevCue': A('transport.prevCue', 'Previous cue / navigation', 'Transport'),
  'transport.nextCue': A('transport.nextCue', 'Next cue / navigation', 'Transport'),
  'transport.panic': A('transport.panic', 'Panic · release all MIDI notes', 'Transport'),
  'transport.undo': A('transport.undo', 'Undo last mixer change', 'Transport'),
  'transport.redo': A('transport.redo', 'Redo mixer change', 'Transport'),
  'edit.undo': A('edit.undo', 'Undo', 'Edit'),
  'edit.redo': A('edit.redo', 'Redo', 'Edit'),

  // Sampler
  'synth.play': A('synth.play', 'Chromatic sample playback (keyboard zone)', 'Sampler'),
  'synth.vibrato': A('synth.vibrato', 'Keyboard vibrato depth', 'Sampler', { continuous: true }),
  'pitch.bend': A('pitch.bend', 'Pitch bend (active keys)', 'Sampler', { pitch: true }),

  // Profiles
  'profile.next': A('profile.next', 'Next performance profile', 'Profile'),
  'profile.prev': A('profile.prev', 'Previous performance profile', 'Profile'),

  // Project songs + scene chain
  'project.nextSong': A('project.nextSong', 'Next project song', 'Project'),
  'project.prevSong': A('project.prevSong', 'Previous project song', 'Project'),
  'project.song:0': A('project.song:0', 'Load project song 1', 'Project'),
  'project.song:1': A('project.song:1', 'Load project song 2', 'Project'),
  'project.song:2': A('project.song:2', 'Load project song 3', 'Project'),
  'project.song:3': A('project.song:3', 'Load project song 4', 'Project'),
  'project.song:4': A('project.song:4', 'Load project song 5', 'Project'),
  'project.song:5': A('project.song:5', 'Load project song 6', 'Project'),
  'project.song:6': A('project.song:6', 'Load project song 7', 'Project'),
  'project.song:7': A('project.song:7', 'Load project song 8', 'Project'),
  'scene.next': A('scene.next', 'Launch next scene', 'Project'),
  'scene.prev': A('scene.prev', 'Launch previous scene', 'Project'),
  'scene.launch:0': A('scene.launch:0', 'Launch scene 1', 'Project'),
  'scene.launch:1': A('scene.launch:1', 'Launch scene 2', 'Project'),
  'scene.launch:2': A('scene.launch:2', 'Launch scene 3', 'Project'),
  'scene.launch:3': A('scene.launch:3', 'Launch scene 4', 'Project'),
  'scene.launch:4': A('scene.launch:4', 'Launch scene 5', 'Project'),
  'scene.launch:5': A('scene.launch:5', 'Launch scene 6', 'Project'),
  'scene.launch:6': A('scene.launch:6', 'Launch scene 7', 'Project'),
  'scene.launch:7': A('scene.launch:7', 'Launch scene 8', 'Project')
});

export const LOGICAL_CONTROLS = Object.freeze([
  // Pads (LX25+ Pad Map 1 notes 36–43)
  { id: 'pad1', label: 'Pad 1', group: 'Pads', defaultAction: 'stem.toggleMute:vocals' },
  { id: 'pad2', label: 'Pad 2', group: 'Pads', defaultAction: 'stem.toggleMute:drums' },
  { id: 'pad3', label: 'Pad 3', group: 'Pads', defaultAction: 'stem.toggleMute:bass' },
  { id: 'pad4', label: 'Pad 4', group: 'Pads', defaultAction: 'stem.toggleMute:other' },
  { id: 'pad5', label: 'Pad 5', group: 'Pads', defaultAction: 'sample.trigger:0' },
  { id: 'pad6', label: 'Pad 6', group: 'Pads', defaultAction: 'sample.trigger:1' },
  { id: 'pad7', label: 'Pad 7', group: 'Pads', defaultAction: 'loop.toggle:4' },
  { id: 'pad8', label: 'Pad 8', group: 'Pads', defaultAction: 'loop.toggle:8' },
  // Knobs
  { id: 'knob1', label: 'Knob 1', group: 'Knobs', defaultAction: 'stem.volume:vocals', continuous: true },
  { id: 'knob2', label: 'Knob 2', group: 'Knobs', defaultAction: 'stem.volume:drums', continuous: true },
  { id: 'knob3', label: 'Knob 3', group: 'Knobs', defaultAction: 'stem.volume:bass', continuous: true },
  { id: 'knob4', label: 'Knob 4', group: 'Knobs', defaultAction: 'stem.volume:other', continuous: true },
  { id: 'knob5', label: 'Knob 5', group: 'Knobs', defaultAction: 'fx.lowpass', continuous: true },
  { id: 'knob6', label: 'Knob 6', group: 'Knobs', defaultAction: 'fx.highpass', continuous: true },
  { id: 'knob7', label: 'Knob 7', group: 'Knobs', defaultAction: 'fx.intensity', continuous: true },
  { id: 'knob8', label: 'Knob 8', group: 'Knobs', defaultAction: 'loop.length', continuous: true },
  { id: 'fader1', label: 'Fader', group: 'Fader', defaultAction: 'master.volume', continuous: true },
  // Transport
  { id: 'transportLoop', label: 'Transport · Loop', group: 'Transport', defaultAction: 'transport.toggleLoop' },
  { id: 'transportRewind', label: 'Transport · Rewind', group: 'Transport', defaultAction: 'transport.seekBack' },
  { id: 'transportForward', label: 'Transport · Forward', group: 'Transport', defaultAction: 'transport.seekForward' },
  { id: 'transportStop', label: 'Transport · Stop', group: 'Transport', defaultAction: 'transport.stop' },
  { id: 'transportPlay', label: 'Transport · Play', group: 'Transport', defaultAction: 'transport.togglePlay' },
  { id: 'transportRecord', label: 'Transport · Record', group: 'Transport', defaultAction: 'transport.toggleRecord' },
  // Wheels + footswitch
  { id: 'pitchBend', label: 'Pitch Bend', group: 'Wheels', defaultAction: 'pitch.bend', continuous: true },
  { id: 'modWheel', label: 'Modulation Wheel', group: 'Wheels', defaultAction: 'fx.modulation', continuous: true },
  { id: 'footswitch', label: 'Footswitch', group: 'Footswitch', defaultAction: 'transport.togglePlay' },
  // Keyboard zone
  { id: 'keyboard', label: 'Keyboard Zone', group: 'Keyboard', defaultAction: 'synth.play' },
  // Profile navigation (learnable)
  { id: 'profilePrev', label: 'Previous Profile', group: 'Profile', defaultAction: 'profile.prev' },
  { id: 'profileNext', label: 'Next Profile', group: 'Profile', defaultAction: 'profile.next' }
]);

export const LOGICAL_BY_ID = Object.freeze(Object.fromEntries(LOGICAL_CONTROLS.map((c) => [c.id, c])));
export const CONTROL_GROUPS = Object.freeze(['Pads', 'Knobs', 'Fader', 'Transport', 'Wheels', 'Footswitch', 'Keyboard', 'Profile']);

export function defaultLogicalActions() {
  const actions = {};
  for (const c of LOGICAL_CONTROLS) actions[c.id] = c.defaultAction;
  return actions;
}

export function sanitizeActionId(action) {
  return MIDI_ACTIONS[action] ? action : null;
}

function sanitizeOverrideSource(source) {
  if (typeof source !== 'string') return null;
  const s = source.trim();
  if (/^(cc:\d{1,3}@(\*|\d{1,2})|note:\d{1,3}@(\*|\d{1,2})|bend@(\*|\d{1,2})|pressure@(\*|\d{1,2})|program:\d{1,3}@(\*|\d{1,2}))$/.test(s)) {
    // Clamp channel; 0 means any channel in wildcard form only.
    return s;
  }
  return null;
}

export function normalizeKeyboardZone(zone) {
  const low = Number.isFinite(Number(zone?.low)) ? Math.round(Number(zone.low)) : DEFAULT_KEYBOARD_ZONE.low;
  const l = Math.max(0, Math.min(103, low));
  return { low: l, high: l + 24 };
}

export function normalizeProfile(input, index = 0) {
  const base = defaultLogicalActions();
  const actions = { ...base };
  if (input?.logicalActions && typeof input.logicalActions === 'object') {
    for (const c of LOGICAL_CONTROLS) {
      const a = sanitizeActionId(input.logicalActions[c.id]);
      if (a) actions[c.id] = a;
    }
  }
  const overrides = {};
  if (input?.overrides && typeof input.overrides === 'object') {
    for (const c of LOGICAL_CONTROLS) {
      const source = sanitizeOverrideSource(input.overrides[c.id]);
      if (source) overrides[c.id] = source;
    }
  }
  const kind = input?.kind === 'universal' ? 'universal' : 'lx25';
  const preset = ['auto', '1', '4', '5'].includes(String(input?.controllerPreset)) ? String(input.controllerPreset) : 'auto';
  return {
    id: typeof input?.id === 'string' && input.id ? input.id : `profile-${index + 1}`,
    name: typeof input?.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 40) : `Profile ${index + 1}`,
    kind,
    builtin: Boolean(input?.builtin),
    controllerPreset: kind === 'universal' ? '1' : preset,
    logicalActions: actions,
    overrides,
    keyboardZone: normalizeKeyboardZone(input?.keyboardZone),
    programChangeSwitch: input?.programChangeSwitch !== false,
    softTakeover: Boolean(input?.softTakeover),
    encoderMode: ENCODER_MODE_IDS.includes(input?.encoderMode) ? input.encoderMode : 'absolute',
    enabled: input?.enabled !== false
  };
}

const profile = (value) => Object.freeze(value);
function liveActions() {
  return {
    ...defaultLogicalActions(),
    pad1: 'loop.toggle:0.25', pad2: 'loop.toggle:0.5', pad3: 'loop.toggle:1', pad4: 'loop.toggle:2',
    pad5: 'stem.toggleMute:vocals', pad6: 'stem.toggleMute:drums', pad7: 'stem.toggleMute:bass', pad8: 'stem.toggleMute:other',
    knob1: 'fx.reverb', knob2: 'fx.echo', knob3: 'fx.delay', knob4: 'fx.intensity',
    footswitch: 'reverse.toggle'
  };
}
function samplerActions() {
  return {
    ...defaultLogicalActions(),
    pad1: 'sample.trigger:0', pad2: 'sample.trigger:1', pad3: 'sample.trigger:2', pad4: 'sample.trigger:3',
    pad5: 'sample.trigger:4', pad6: 'sample.trigger:5', pad7: 'sample.trigger:6', pad8: 'sample.trigger:7',
    knob1: 'fx.lowpass', knob2: 'fx.highpass', knob3: 'fx.reverb', knob4: 'fx.echo',
    knob5: 'fx.delay', knob6: 'fx.distortion', knob7: 'fx.flanger', knob8: 'fx.vinyl',
    footswitch: 'sample.capture'
  };
}

/** Built-in switchable performance profiles. These are starting points, editable and duplicable. */
export function defaultMidiProfiles() {
  return [
    profile({
      id: 'lx25-studio', name: 'LX25+ Studio', kind: 'lx25', builtin: true,
      controllerPreset: 'auto', logicalActions: defaultLogicalActions(), overrides: {},
      keyboardZone: { ...DEFAULT_KEYBOARD_ZONE }, programChangeSwitch: true, softTakeover: false,
      encoderMode: 'absolute', enabled: true
    }),
    profile({
      id: 'lx25-live', name: 'LX25+ Live Remix', kind: 'lx25', builtin: true,
      controllerPreset: 'auto', logicalActions: liveActions(), overrides: {},
      keyboardZone: { ...DEFAULT_KEYBOARD_ZONE }, programChangeSwitch: true, softTakeover: false,
      encoderMode: 'absolute', enabled: true
    }),
    profile({
      id: 'lx25-sampler', name: 'LX25+ Sampler', kind: 'lx25', builtin: true,
      controllerPreset: 'auto', logicalActions: samplerActions(), overrides: {},
      keyboardZone: { ...DEFAULT_KEYBOARD_ZONE }, programChangeSwitch: true, softTakeover: false,
      encoderMode: 'absolute', enabled: true
    }),
    profile({
      id: 'universal', name: 'Universal MIDI', kind: 'universal', builtin: true,
      controllerPreset: '1', logicalActions: defaultLogicalActions(), overrides: {},
      keyboardZone: { ...DEFAULT_KEYBOARD_ZONE }, programChangeSwitch: true, softTakeover: false,
      encoderMode: 'absolute', enabled: true
    })
  ];
}

export function defaultMidiSettings() {
  return {
    version: MIDI_PROFILE_FORMAT,
    activeProfileId: 'lx25-studio',
    inputId: '',
    outputId: '',
    outputChannel: 1,
    channel: 'omni',
    autoConnect: true,
    inputMonitor: true,
    ledFeedback: true,
    clockOut: false,
    lastControllerPreset: 'auto'
  };
}

export function normalizeMidiSettings(input) {
  const d = defaultMidiSettings();
  if (!input || typeof input !== 'object') return d;
  const ch = input.channel;
  const outCh = Number(input.outputChannel);
  return {
    version: MIDI_PROFILE_FORMAT,
    activeProfileId: typeof input.activeProfileId === 'string' && input.activeProfileId ? input.activeProfileId : d.activeProfileId,
    inputId: typeof input.inputId === 'string' ? input.inputId : '',
    outputId: typeof input.outputId === 'string' ? input.outputId : '',
    outputChannel: Number.isInteger(outCh) && outCh >= 1 && outCh <= 16 ? outCh : 1,
    channel: ch === 'omni' || (Number.isInteger(Number(ch)) && Number(ch) >= 1 && Number(ch) <= 16) ? (ch === 'omni' ? 'omni' : Number(ch)) : 'omni',
    autoConnect: input.autoConnect !== false,
    inputMonitor: input.inputMonitor !== false,
    ledFeedback: input.ledFeedback !== false,
    clockOut: Boolean(input.clockOut),
    lastControllerPreset: ['auto', '1', '4', '5'].includes(String(input.lastControllerPreset)) ? String(input.lastControllerPreset) : 'auto'
  };
}

export function normalizeProfiles(input) {
  if (!Array.isArray(input) || !input.length) return defaultMidiProfiles();
  const out = input.slice(0, 24).map((p, i) => normalizeProfile(p, i));
  const ids = new Set();
  for (const p of out) {
    let id = p.id;
    let n = 2;
    while (ids.has(id)) id = `${p.id}-${n++}`;
    p.id = id;
    ids.add(id);
  }
  // Always guarantee a useful default profile exists if the user deleted everything.
  if (!out.length) return defaultMidiProfiles();
  return out;
}

export function activeProfile(profiles, settings) {
  return profiles.find((p) => p.id === settings.activeProfileId) || profiles[0];
}

export function messageToSource(message) {
  if (!message || !Number.isInteger(message.channel) || message.channel < 1 || message.channel > 16) return null;
  const ch = message.channel;
  switch (message.type) {
    case 'cc': {
      if (!Number.isInteger(message.cc) || message.cc < 0 || message.cc > 127) return null;
      const value = Math.max(0, Math.min(127, Number(message.value) || 0));
      return {
        type: 'cc', channel: ch, cc: message.cc,
        value, value01: value / 127, key: `cc:${message.cc}@${ch}`
      };
    }
    case 'noteon':
    case 'noteoff': {
      if (!Number.isInteger(message.note) || message.note < 0 || message.note > 127) return null;
      const velocity = Math.max(0, Math.min(127, Number(message.velocity) || 0));
      const isOn = message.type === 'noteon' && velocity > 0;
      return {
        type: isOn ? 'noteon' : 'noteoff', channel: ch, note: message.note,
        velocity, value: velocity / 127, value01: velocity / 127, key: `note:${message.note}@${ch}`
      };
    }
    case 'pitchbend': {
      const value = Math.max(-1, Math.min(1, Number(message.value) || 0));
      return { type: 'pitchbend', channel: ch, value, value01: (value + 1) / 2, key: `bend@${ch}` };
    }
    case 'program':
      if (!Number.isInteger(message.value) || message.value < 0 || message.value > 127) return null;
      return { type: 'program', channel: ch, value: message.value, value01: message.value / 127, key: `program:${message.value}@${ch}` };
    case 'pressure': {
      const value = Math.max(0, Math.min(127, Number(message.value) || 0));
      return { type: 'pressure', channel: ch, value, value01: value / 127, key: `pressure@${ch}` };
    }
    default:
      return null;
  }
}

export function parseSourceKey(key) {
  const m = /^(cc|note|program):(\d{1,3})@(\*|\d{1,2})$/.exec(String(key || ''));
  if (m) return { type: m[1], number: Number(m[2]), channel: m[3] === '*' ? '*' : Number(m[3]) };
  const b = /^(bend|pressure)@(\*|\d{1,2})$/.exec(String(key || ''));
  if (b) return { type: b[1], channel: b[2] === '*' ? '*' : Number(b[2]) };
  return null;
}

export function formatSourceKey(key) {
  const p = parseSourceKey(key);
  if (!p) return 'Not mapped';
  const ch = p.channel === '*' ? 'any channel' : `ch ${p.channel}`;
  if (p.type === 'cc') return `CC ${p.number} · ${ch}`;
  if (p.type === 'note') return `Note ${p.number} · ${ch}`;
  if (p.type === 'program') return `Program ${p.number} · ${ch}`;
  if (p.type === 'bend') return `Pitch Bend · ${ch}`;
  if (p.type === 'pressure') return `Channel Pressure · ${ch}`;
  return 'Not mapped';
}

export function sourceMatches(sourceKey, message) {
  const s = parseSourceKey(sourceKey);
  if (!s || !message) return false;
  const chMatch = s.channel === '*' || s.channel === message.channel;
  if (!chMatch) return false;
  if (s.type === 'cc') return message.type === 'cc' && message.cc === s.number;
  if (s.type === 'note') return (message.type === 'noteon' || message.type === 'noteoff') && message.note === s.number;
  if (s.type === 'bend') return message.type === 'pitchbend';
  if (s.type === 'pressure') return message.type === 'pressure';
  if (s.type === 'program') return message.type === 'program' && message.value === s.number;
  return false;
}

export function detectControllerPreset(profile, message, currentPreset = null) {
  if (!profile || profile.kind !== 'lx25' || profile.controllerPreset !== 'auto') return currentPreset;
  if (!message || message.type !== 'cc') return currentPreset;
  const cc = message.cc;
  if ([89, 90, 96, 97, 116, 117, 118, 119].includes(cc)) return '4';
  if ([80, 81, 82, 83, 85, 86, 87].includes(cc)) return '5';
  if ([74, 71, 5, 78, 76, 77, 10].includes(cc)) return '1';
  if (cc === 84) {
    // CC 84 is Knob 4 in GM Instrument (Preset 1) and Knob 5 in Learn Friendly 2 (Preset 5).
    // Wait for a second CC if this is the very first controller message.
    return currentPreset === '1' || currentPreset === '5' ? currentPreset : null;
  }
  if (cc === 3) return currentPreset === '5' ? '5' : '4';
  if (cc === 7) return currentPreset === '4' || currentPreset === '5' ? currentPreset : '1';
  return currentPreset;
}

function effectivePreset(profile, detectedPreset) {
  if (!profile || profile.kind !== 'lx25') return null;
  if (profile.controllerPreset !== 'auto') return profile.controllerPreset;
  return ['1', '4', '5'].includes(detectedPreset) ? detectedPreset : null;
}

function findOverride(profile, message) {
  if (!profile?.overrides) return null;
  // Prefer exact channel overrides before wildcard overrides.
  let wildcard = null;
  for (const c of LOGICAL_CONTROLS) {
    const source = profile.overrides[c.id];
    if (!source || !sourceMatches(source, message)) continue;
    const parsed = parseSourceKey(source);
    if (parsed?.channel === message.channel) return c.id;
    if (!wildcard) wildcard = c.id;
  }
  return wildcard;
}

/**
 * Pure mapping decision for one MIDI message. The router calls this before Learn
 * capture and before system CC handling. It returns a logical control and action.
 */
export function resolveMessage(profile, message, detectedPreset = null) {
  const src = messageToSource(message);
  if (!src || !profile) return null;
  const presetUsed = effectivePreset(profile, detectedPreset);

  // Learn overrides always win, including for pads, transport and program messages.
  const overrideLogical = findOverride(profile, message);
  if (overrideLogical) {
    return {
      ...src,
      logical: overrideLogical,
      action: profile.logicalActions[overrideLogical] || LOGICAL_BY_ID[overrideLogical]?.defaultAction || null,
      presetUsed,
      via: 'override'
    };
  }

  // Pitch bend is a channel-wide continuous message, not a note.
  if (src.type === 'pitchbend') {
    return { ...src, logical: 'pitchBend', action: profile.logicalActions.pitchBend || null, presetUsed, via: 'default' };
  }
  // Modulation wheel is CC 1 by convention.
  if (src.type === 'cc' && src.cc === 1) {
    return { ...src, logical: 'modWheel', action: profile.logicalActions.modWheel || null, presetUsed, via: 'default' };
  }
  // Sustain/footswitch is CC 64 by convention.
  if (src.type === 'cc' && src.cc === 64) {
    return { ...src, logical: 'footswitch', action: profile.logicalActions.footswitch || null, presetUsed, via: 'default' };
  }
  // Nektar/Ardour LX transport CCs 102–107.
  if (src.type === 'cc') {
    for (const [logical, cc] of Object.entries(TRANSPORT_CC)) {
      if (src.cc === cc) return { ...src, logical, action: profile.logicalActions[logical] || null, presetUsed, via: 'transport' };
    }
  }

  // Pads: Pad Map 1 notes 36–43 (default on LX25+ and generic drum controllers).
  if (src.type === 'noteon' || src.type === 'noteoff') {
    if (src.note >= 36 && src.note <= 43) {
      const logical = `pad${src.note - 35}`;
      return { ...src, logical, action: profile.logicalActions[logical] || null, presetUsed, via: 'pad' };
    }
  }

  // LX25+ knobs and fader depend on the hardware preset.
  if (profile.kind === 'lx25' && presetUsed && src.type === 'cc') {
    const ccs = LX25_KNOB_CCS[presetUsed];
    if (ccs) {
      const idx = ccs.indexOf(src.cc);
      if (idx >= 0) {
        const logical = `knob${idx + 1}`;
        return { ...src, logical, action: profile.logicalActions[logical] || null, presetUsed, via: 'lx25-knob' };
      }
    }
    if (LX25_FADER_CC[presetUsed] === src.cc) {
      return { ...src, logical: 'fader1', action: profile.logicalActions.fader1 || null, presetUsed, via: 'lx25-fader' };
    }
  }

  // The 25-note keybed zone: C3–C5 (MIDI 48–72) by default.
  if (src.type === 'noteon' || src.type === 'noteoff') {
    const z = normalizeKeyboardZone(profile.keyboardZone);
    if (src.note >= z.low && src.note <= z.high) {
      return { ...src, logical: 'keyboard', action: profile.logicalActions.keyboard || 'synth.play', presetUsed, via: 'keyboard-zone' };
    }
  }

  return { ...src, logical: null, action: null, presetUsed, via: 'unmapped' };
}

export function displaySourceForLogical(profile, logical, detectedPreset = null) {
  if (!profile) return 'Not mapped';
  const override = profile.overrides?.[logical];
  if (override) return formatSourceKey(override);
  if (logical === 'keyboard') {
    const z = normalizeKeyboardZone(profile.keyboardZone);
    return `Notes ${z.low}–${z.high}`;
  }
  if (LOGICAL_BY_ID[logical]?.group === 'Pads') {
    const idx = Number(logical.slice(3));
    if (idx >= 1 && idx <= 8) return formatSourceKey(`note:${35 + idx}@*`);
  }
  if (logical === 'pitchBend') return 'Pitch Bend · any channel';
  if (logical === 'modWheel') return 'CC 1 · any channel';
  if (logical === 'footswitch') return 'CC 64 · any channel';
  if (TRANSPORT_CC[logical] != null) return `CC ${TRANSPORT_CC[logical]} · any channel`;
  if (profile.kind === 'lx25') {
    const preset = profile.controllerPreset === 'auto' ? detectedPreset : profile.controllerPreset;
    if (!preset) return 'Auto-detect LX25+ preset…';
    if (logical.startsWith('knob')) {
      const idx = Number(logical.slice(4)) - 1;
      const cc = LX25_KNOB_CCS[preset]?.[idx];
      return cc != null ? `CC ${cc} · Preset ${preset}` : `Not mapped in Preset ${preset}`;
    }
    if (logical === 'fader1') {
      return `CC ${LX25_FADER_CC[preset]} · Preset ${preset}`;
    }
  }
  return 'Not mapped';
}

export function sourceForLogical(profile, logical, detectedPreset = null, channel = null) {
  if (!profile) return null;
  const override = profile.overrides?.[logical];
  if (override) return override;
  const ch = channel == null ? '*' : channel;
  if (logical === 'pitchBend') return `bend@${ch}`;
  if (logical === 'modWheel') return `cc:1@${ch}`;
  if (logical === 'footswitch') return `cc:64@${ch}`;
  if (TRANSPORT_CC[logical] != null) return `cc:${TRANSPORT_CC[logical]}@${ch}`;
  if (LOGICAL_BY_ID[logical]?.group === 'Pads') {
    const idx = Number(logical.slice(3));
    if (idx >= 1 && idx <= 8) return `note:${35 + idx}@${ch}`;
  }
  if (profile.kind === 'lx25') {
    const preset = profile.controllerPreset === 'auto' ? detectedPreset : profile.controllerPreset;
    if (preset) {
      if (logical.startsWith('knob')) {
        const idx = Number(logical.slice(4)) - 1;
        const cc = LX25_KNOB_CCS[preset]?.[idx];
        if (cc != null) return `cc:${cc}@${ch}`;
      }
      if (logical === 'fader1') return `cc:${LX25_FADER_CC[preset]}@${ch}`;
    }
  }
  return null;
}

/** Assign a learned source to one logical control. Returns a new profile. */
export function learnAssignment(profile, logical, message) {
  if (!profile || !LOGICAL_BY_ID[logical]) return { profile, ok: false, error: 'Unknown control.' };
  const src = messageToSource(message);
  if (!src) return { profile, ok: false, error: 'That MIDI message cannot be learned.' };
  const next = { ...profile, overrides: { ...profile.overrides }, keyboardZone: { ...profile.keyboardZone } };
  if (logical === 'keyboard') {
    if (src.type !== 'noteon' && src.type !== 'noteoff') {
      return { profile, ok: false, error: 'Press a keyboard note to set the 25-key zone base.' };
    }
    delete next.overrides.keyboard;
    next.keyboardZone = { low: src.note, high: Math.min(127, src.note + 24) };
    return { profile: next, ok: true, message: `Keyboard zone set to notes ${next.keyboardZone.low}–${next.keyboardZone.high}.`, source: displaySourceForLogical(next, logical) };
  }
  // Remove a conflicting override on another logical control.
  for (const [other, source] of Object.entries(next.overrides)) {
    if (other === logical) continue;
    if (source === src.key) delete next.overrides[other];
  }
  // Use the exact channel by default; users can edit the JSON or re-learn on another channel.
  next.overrides[logical] = src.key;
  return { profile: next, ok: true, message: `${LOGICAL_BY_ID[logical].label} learned: ${formatSourceKey(src.key)}.`, source: formatSourceKey(src.key) };
}

export function clearAssignment(profile, logical) {
  if (!profile || !LOGICAL_BY_ID[logical]) return profile;
  const next = { ...profile, overrides: { ...profile.overrides }, keyboardZone: { ...profile.keyboardZone } };
  delete next.overrides[logical];
  if (logical === 'keyboard') next.keyboardZone = { ...DEFAULT_KEYBOARD_ZONE };
  return next;
}

export function sourceForVirtualControl(profile, logical, detectedPreset = null) {
  // A virtual LX25+ control sends the default source for the active hardware preset.
  // If auto-detection has not resolved a preset yet, use Learn Friendly 1 so the
  // virtual knobs/fader remain usable and auto-detection locks onto Preset 4.
  const direct = sourceForLogical(profile, logical, detectedPreset, null);
  if (direct) return direct;
  if (profile?.kind === 'lx25' && (logical.startsWith('knob') || logical === 'fader1')) {
    return sourceForLogical(profile, logical, detectedPreset || '4', null);
  }
  return null;
}

export function actionOptionsHtml(selected) {
  return ACTION_GROUPS.map((group) => {
    const options = Object.values(MIDI_ACTIONS)
      .filter((a) => a.group === group)
      .map((a) => `<option value="${a.id}"${a.id === selected ? ' selected' : ''}>${a.label}</option>`)
      .join('');
    return `<optgroup label="${group}">${options}</optgroup>`;
  }).join('');
}

export function midiChannelLabel(channel) {
  return channel === 'omni' ? 'Omni (all channels)' : `Channel ${channel}`;
}

/** Polling-safe guard for missing Note Off messages. */
export class StuckNoteGuard {
  constructor({ timeoutMs = 20000, maxActive = 24 } = {}) {
    this.timeoutMs = timeoutMs;
    this.maxActive = maxActive;
    this.active = new Map();
  }
  _key(note, channel) { return `${channel}:${note}`; }
  noteOn(note, channel, now = Date.now(), extra = {}) {
    const key = this._key(note, channel);
    this.active.set(key, { note, channel, since: now, ...extra });
    const stolen = [];
    while (this.active.size > this.maxActive) {
      const first = this.active.keys().next().value;
      const entry = this.active.get(first);
      stolen.push(entry);
      this.active.delete(first);
    }
    return stolen;
  }
  noteOff(note, channel) {
    return this.active.delete(this._key(note, channel));
  }
  expired(now = Date.now()) {
    const out = [];
    for (const [key, entry] of this.active) {
      if (now - entry.since > this.timeoutMs) {
        out.push(entry);
        this.active.delete(key);
      }
    }
    return out;
  }
  panic() {
    const out = Array.from(this.active.values());
    this.active.clear();
    return out;
  }
  get size() { return this.active.size; }
}


/* ------------------------------------------------------------------ */
/* MIDI Out feedback, LED and clock helpers                            */
/* ------------------------------------------------------------------ */
export const LED_PAD_NOTES = Object.freeze([36, 37, 38, 39, 40, 41, 42, 43]);
export const FEEDBACK_TRANSPORT_CC = 106;
export const MIDI_CLOCK_PPQN = 24;
export const MIDI_REALTIME = Object.freeze({
  clock: 0xF8, start: 0xFA, continue: 0xFB, stop: 0xFC
});

export function midiClockIntervalMs(bpm) {
  const b = Math.max(20, Math.min(300, Number(bpm) || 120));
  return 60000 / (b * MIDI_CLOCK_PPQN);
}

export function midiNoteOn(channel, note, velocity = 127) {
  const ch = Math.max(0, Math.min(15, Math.round(Number(channel) || 1) - 1));
  return [0x90 | ch, Math.max(0, Math.min(127, Math.round(Number(note) || 0))), Math.max(0, Math.min(127, Math.round(Number(velocity) || 0)))];
}

export function midiNoteOff(channel, note, velocity = 0) {
  const ch = Math.max(0, Math.min(15, Math.round(Number(channel) || 1) - 1));
  return [0x80 | ch, Math.max(0, Math.min(127, Math.round(Number(note) || 0))), Math.max(0, Math.min(127, Math.round(Number(velocity) || 0)))];
}

export function midiCC(channel, controller, value) {
  const ch = Math.max(0, Math.min(15, Math.round(Number(channel) || 1) - 1));
  return [0xB0 | ch, Math.max(0, Math.min(127, Math.round(Number(controller) || 0))), Math.max(0, Math.min(127, Math.round(Number(value) || 0)))];
}

export function midiPitchBend(channel, value14 = 8192) {
  const ch = Math.max(0, Math.min(15, Math.round(Number(channel) || 1) - 1));
  const raw = Math.max(0, Math.min(16383, Math.round(Number(value14) || 0)));
  return [0xE0 | ch, raw & 0x7F, (raw >> 7) & 0x7F];
}

export function midiSongPosition(sixteenths) {
  const raw = Math.max(0, Math.min(16383, Math.round(Number(sixteenths) || 0)));
  return [0xF2, raw & 0x7F, (raw >> 7) & 0x7F];
}

export function formatMidiOut(bytes) {
  const arr = Array.from(bytes || []).map((b) => Number(b) & 0xFF);
  if (!arr.length) return '';
  const status = arr[0];
  if (status === MIDI_REALTIME.clock) return 'MIDI Clock tick';
  if (status === MIDI_REALTIME.start) return 'MIDI Start';
  if (status === MIDI_REALTIME.continue) return 'MIDI Continue';
  if (status === MIDI_REALTIME.stop) return 'MIDI Stop';
  if (status === 0xF2) return `MIDI Song Position ${((arr[2] || 0) << 7) | (arr[1] || 0)}`;
  const kind = status & 0xF0;
  const channel = (status & 0x0F) + 1;
  if (kind === 0x90) {
    return (arr[2] > 0 ? `Note On ${arr[1]} vel ${arr[2]}` : `Note On ${arr[1]} vel 0`) + ` · ch ${channel}`;
  }
  if (kind === 0x80) return `Note Off ${arr[1]} vel ${arr[2] || 0} · ch ${channel}`;
  if (kind === 0xB0) return `CC ${arr[1]} value ${arr[2]} · ch ${channel}`;
  if (kind === 0xE0) {
    const value = ((arr[2] || 0) << 7) | (arr[1] || 0);
    return `Pitch Bend ${value} · ch ${channel}`;
  }
  return `MIDI ${arr.map((b) => b.toString(16).padStart(2, '0')).join(' ')}`;
}

/**
 * Build the complete desired LED feedback set for one MIDI output channel:
 * 8 pad LED note-on values (127 on / 0 off), optional knob CC values, and the
 * transport play indicator CC. Pure function; the MIDI engine diffs this
 * against its cache and sends only changes.
 */
export function buildFeedbackMessages({
  pads = [],
  knobs = [],
  transportPlaying = false,
  channel = 1,
  padNotes = LED_PAD_NOTES,
  transportCc = FEEDBACK_TRANSPORT_CC
} = {}) {
  const ch = Math.max(1, Math.min(16, Math.round(Number(channel) || 1)));
  const out = [];
  for (let i = 0; i < 8; i++) {
    const note = padNotes[i] != null ? padNotes[i] : LED_PAD_NOTES[i];
    const on = Boolean(pads[i]);
    const bytes = midiNoteOn(ch, note, on ? 127 : 0);
    out.push({ key: `pad:${i}`, bytes, value: on ? 127 : 0, label: `Pad ${i + 1} LED ${on ? 'on' : 'off'}` });
  }
  for (let i = 0; i < knobs.length && i < 8; i++) {
    const knob = knobs[i];
    if (!knob || knob.cc == null) continue;
    const value = Math.max(0, Math.min(127, Math.round((Number(knob.value) || 0) * 127)));
    out.push({
      key: `knob:${i}:${knob.cc}`,
      bytes: midiCC(ch, knob.cc, value),
      value,
      label: `Knob ${i + 1} LED`
    });
  }
  out.push({
    key: 'transport:play',
    bytes: midiCC(ch, transportCc, transportPlaying ? 127 : 0),
    value: transportPlaying ? 127 : 0,
    label: `Transport play LED ${transportPlaying ? 'on' : 'off'}`
  });
  return out;
}
