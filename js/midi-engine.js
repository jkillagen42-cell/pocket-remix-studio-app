/**
 * Web MIDI controller for Pocket Remix Studio.
 *
 * Uses the browser's Web MIDI API (also available in the desktop Electron build).
 * Handles hot-plug/reconnection, input monitoring, channel filtering, LX25+
 * controller-preset detection, MIDI Learn overrides, program-change profile
 * switching and stuck-note protection. All routing logic is in midi-profiles.js.
 */
import {
  defaultMidiProfiles, normalizeProfiles, defaultMidiSettings, normalizeMidiSettings,
  activeProfile, MIDI_PROFILE_FORMAT, LOGICAL_BY_ID, MIDI_ACTIONS, HARDWARE_PRESETS,
  messageToSource, resolveMessage, detectControllerPreset, learnAssignment,
  clearAssignment, displaySourceForLogical, sourceForLogical, sourceForVirtualControl,
  formatSourceKey, parseSourceKey, StuckNoteGuard, ContinuousCcProcessor, ENCODER_MODE_IDS,
  LX25_KNOB_CCS, LED_PAD_NOTES, FEEDBACK_TRANSPORT_CC, MIDI_CLOCK_PPQN, MIDI_REALTIME,
  midiClockIntervalMs, midiNoteOn, midiNoteOff, midiCC, midiPitchBend, midiSongPosition,
  formatMidiOut, buildFeedbackMessages
} from './midi-profiles.js';
import { createNativeMidiAccess, hasNativeMidi } from './ios-bridge.js';

const PROFILE_KEY = 'prs_midi_profiles_v1';
const SETTINGS_KEY = 'prs_midi_settings_v1';

function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

export class MidiController {
  constructor(opts = {}) {
    this.onAction = typeof opts.onAction === 'function' ? opts.onAction : () => {};
    this.onChange = typeof opts.onChange === 'function' ? opts.onChange : () => {};
    this.onMonitor = typeof opts.onMonitor === 'function' ? opts.onMonitor : () => {};
    this.onLearn = typeof opts.onLearn === 'function' ? opts.onLearn : () => {};
    this.onProfileSwitch = typeof opts.onProfileSwitch === 'function' ? opts.onProfileSwitch : () => {};
    this.getCurrentValue = typeof opts.getCurrentValue === 'function' ? opts.getCurrentValue : null;
    this.getActionActive = typeof opts.getActionActive === 'function' ? opts.getActionActive : null;
    this.getTransportInfo = typeof opts.getTransportInfo === 'function' ? opts.getTransportInfo : null;

    this.profiles = this._loadProfiles();
    this.settings = this._loadSettings();
    if (!this.profiles.some((p) => p.id === this.settings.activeProfileId)) {
      this.settings.activeProfileId = this.profiles[0].id;
    }

    this.access = null;
    this._initPromise = null;
    this.supported = (typeof navigator !== 'undefined' && typeof navigator.requestMIDIAccess === 'function') || hasNativeMidi();
    this.backend = 'none';
    this.error = '';
    this.connected = false;
    this._inputs = [];
    this._selectedInput = null;
    this._attached = null;
    this.detectedPreset = null;
    this.monitor = [];
    this.messageCount = 0;
    this.lastMessageAt = 0;
    this.outbox = [];
    this.outputCount = 0;
    this._outputs = [];
    this._feedbackCache = new Map();
    this._activeOutNotes = new Map();
    this._clockRunning = false;
    this._clockBpm = 120;
    this._clockTimer = 0;
    this._clockNextAt = 0;
    this._clockTicks = 0;
    this.learnArmed = null;
    this._learnTimer = 0;
    this._stuckTimer = 0;
    this._notifyTimer = 0;
    this._globalsBound = false;
    this.pitchBend = 0;
    this.momentaryActive = new Map();
    this.guard = new StuckNoteGuard({ timeoutMs: 20000, maxActive: 24 });
    this.continuous = new ContinuousCcProcessor({
      getCurrentValue: (action, logical) => {
        try { return this.getCurrentValue ? this.getCurrentValue(action, logical) : null; }
        catch (_) { return null; }
      }
    });
  }

  _storage() {
    try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch (_) { return null; }
  }

  _loadProfiles() {
    try {
      const raw = this._storage()?.getItem(PROFILE_KEY);
      if (raw) return normalizeProfiles(JSON.parse(raw));
    } catch (_) { /* fall through to defaults */ }
    // Normalize into fresh mutable copies (built-in defaults are frozen).
    return normalizeProfiles(defaultMidiProfiles());
  }
  _loadSettings() {
    try {
      const raw = this._storage()?.getItem(SETTINGS_KEY);
      if (raw) return normalizeMidiSettings(JSON.parse(raw));
    } catch (_) { /* fall through */ }
    return defaultMidiSettings();
  }
  saveProfiles() {
    try { this._storage()?.setItem(PROFILE_KEY, JSON.stringify(this.profiles)); }
    catch (_) { this.error = 'Could not save MIDI profiles: browser storage is full.'; }
  }
  saveSettings() {
    try { this._storage()?.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); }
    catch (_) { this.error = 'Could not save MIDI settings: browser storage is full.'; }
  }

  activeProfile() {
    return this.profiles.find((p) => p.id === this.settings.activeProfileId) || this.profiles[0];
  }

  _notify(immediate = false) {
    if (immediate) {
      clearTimeout(this._notifyTimer);
      this._notifyTimer = 0;
      this.onChange(this.getSnapshot());
      return;
    }
    if (this._notifyTimer) return;
    this._notifyTimer = setTimeout(() => {
      this._notifyTimer = 0;
      this.onChange(this.getSnapshot());
    }, 45);
  }

  getSnapshot() {
    const profile = this.activeProfile();
    return {
      supported: this.supported,
      initialized: Boolean(this.access),
      backend: this.backend,
      nativeBackend: this.backend === 'coremidi',
      connected: this.connected,
      error: this.error,
      inputs: this._inputs.slice(),
      selectedInputId: this._selectedInput?.id || this.settings.inputId || '',
      selectedInputName: this._selectedInput?.name || '',
      profiles: this.profiles.map((p) => ({
        id: p.id, name: p.name, kind: p.kind, builtin: p.builtin,
        controllerPreset: p.controllerPreset, keyboardZone: p.keyboardZone,
        logicalActions: p.logicalActions, overrides: p.overrides,
        programChangeSwitch: p.programChangeSwitch,
        encoderMode: p.encoderMode || 'absolute', softTakeover: Boolean(p.softTakeover)
      })),
      activeProfileId: this.activeProfileId(),
      activeProfileName: profile?.name || '',
      detectedPreset: this.detectedPreset,
      settings: { ...this.settings },
      learn: this.learnArmed ? {
        logical: this.learnArmed.logical,
        remainingMs: Math.max(0, this.learnArmed.until - Date.now())
      } : null,
      monitor: this.monitor.slice(-100),
      outbox: this.outbox.slice(-100),
      outputCount: this.outputCount,
      outputs: this._outputs.slice(),
      selectedOutputId: this.settings.outputId || '',
      selectedOutputName: this.selectedOutputName(),
      clockRunning: this._clockRunning,
      clockBpm: this._clockBpm,
      clockTicks: this._clockTicks,
      activeOutNotes: this._activeOutNotes.size,
      messageCount: this.messageCount,
      lastMessageAt: this.lastMessageAt,
      activeNotes: this.guard.size,
      activeNoteList: Array.from(this.guard.active.values()).map((n) => ({
        note: n.note, channel: n.channel, action: n.action || 'synth.play', logical: n.logical || 'keyboard'
      })),
      pitchBend: this.pitchBend,
      lx25Detected: this._inputs.some((i) => i.isLx25),
      hardwarePresets: HARDWARE_PRESETS
    };
  }

  activeProfileId() { return this.settings.activeProfileId; }

  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._init();
    try { return await this._initPromise; }
    finally { this._initPromise = null; }
  }

  async _init() {
    if (this.access) {
      if (typeof this.access.refresh === 'function') {
        try { await this.access.refresh(); } catch (_) { /* keep the existing port list */ }
      }
      this._refreshInputs();
      return this.getSnapshot();
    }
    this.error = '';
    const webAvailable = typeof navigator !== 'undefined' && typeof navigator.requestMIDIAccess === 'function';
    const nativeAvailable = hasNativeMidi();
    this.supported = webAvailable || nativeAvailable;
    if (!webAvailable && !nativeAvailable) {
      this.backend = 'none';
      this.error = 'Web MIDI is not available in this browser. Use Chrome, Edge or Safari, or run the desktop or iOS app.';
      this._notify(true);
      return this.getSnapshot();
    }
    let access = null;
    let webError = null;
    if (webAvailable) {
      try {
        try { access = await navigator.requestMIDIAccess({ sysex: false }); }
        catch (err) {
          if (err?.name === 'TypeError' || err?.name === 'NotSupportedError') access = await navigator.requestMIDIAccess();
          else throw err;
        }
        this.backend = 'web';
      } catch (err) {
        webError = err;
        access = null;
      }
    }
    if (access && nativeAvailable) {
      // A WKWebView can expose Web MIDI yet list no ports. Native Core MIDI is
      // used when Web MIDI is empty and Core MIDI actually sees devices.
      try {
        let webPorts = 0;
        try { webPorts += access.inputs ? access.inputs.size : 0; } catch (_) { /* ignore */ }
        try { webPorts += access.outputs ? access.outputs.size : 0; } catch (_) { /* ignore */ }
        if (webPorts === 0) {
          const nativeAccess = await createNativeMidiAccess();
          if (nativeAccess.inputs.size + nativeAccess.outputs.size > 0) {
            access = nativeAccess;
            this.backend = 'coremidi';
          }
        }
      } catch (_) { /* keep Web MIDI */ }
    } else if (!access && nativeAvailable) {
      try {
        access = await createNativeMidiAccess();
        this.backend = 'coremidi';
        webError = null;
      } catch (err) {
        this.backend = 'none';
        this.error = `Native Core MIDI could not start: ${err?.message || err}`;
      }
    }
    if (!access) {
      this.backend = 'none';
      if (!this.error) {
        this.error = webError?.name === 'NotAllowedError' || webError?.name === 'SecurityError'
          ? 'MIDI access was not granted. Tap Enable MIDI and allow MIDI in the browser/OS.'
          : `Web MIDI could not start: ${webError?.message || webError}`;
      }
      this._notify(true);
      return this.getSnapshot();
    }
    this.error = '';
    this.access = access;
    this.access.onstatechange = () => this._refreshInputs();
    this._refreshInputs();
    if (!this._stuckTimer) this._stuckTimer = setInterval(() => this._checkStuck(), 1000);
    this._bindGlobalPanic();
    this._notify(true);
    return this.getSnapshot();
  }

  _bindGlobalPanic() {
    if (this._globalsBound || typeof window === 'undefined') return;
    this._globalsBound = true;
    const panic = (reason) => this.panic(reason);
    window.addEventListener('blur', () => panic('window blur'));
    window.addEventListener('pagehide', () => panic('page hide'));
    window.addEventListener('beforeunload', () => panic('page unload'));
    document.addEventListener('visibilitychange', () => { if (document.hidden) panic('page hidden'); });
  }

  _isLx25Input(input) {
    const name = `${input.name || ''} ${input.manufacturer || ''}`.toLowerCase();
    return /impact\s*lx\s*25|lx\s*25/.test(name) || (/nektar/.test(name) && /lx/.test(name));
  }

  _refreshInputs() {
    if (!this.access) return;
    const previousSelectedId = this._selectedInput?.id || this.settings.inputId;
    const ports = Array.from(this.access.inputs.values());
    this._inputs = ports.map((input) => ({
      id: input.id,
      name: input.name || 'MIDI input',
      manufacturer: input.manufacturer || '',
      state: input.state || 'connected',
      connection: input.connection || 'closed',
      isLx25: this._isLx25Input(input),
      selected: input.id === previousSelectedId
    }));

    let selected = ports.find((input) => input.id === previousSelectedId) || null;
    if (!selected && this.settings.autoConnect && ports.length) {
      selected = ports.find((input) => this._isLx25Input(input) && input.state === 'connected')
        || ports.find((input) => input.state === 'connected')
        || ports[0];
    }
    if (selected && selected.id !== this.settings.inputId) {
      this.settings.inputId = selected.id;
      this.saveSettings();
    }
    if (this._selectedInput && (!selected || this._selectedInput.id !== selected.id)) {
      this._detachInput(this._selectedInput);
      this._selectedInput = null;
      this.connected = false;
    }
    if (selected) {
      if (this._selectedInput !== selected) this._attachInput(selected);
      this._selectedInput = selected;
      this.connected = selected.state !== 'disconnected' && selected.connection === 'open';
      if (selected.state === 'connected' && selected.connection !== 'open') this.connected = true;
    } else {
      this.connected = false;
      if (previousSelectedId) this.settings.inputId = '';
    }
    this._inputs.forEach((i) => { i.selected = i.id === this._selectedInput?.id; });
    this._refreshOutputs();
    if (this.settings.outputId) this.refreshFeedback(true);
    this._notify();
  }

  _attachInput(input) {
    this.continuous.clearAll();
    input.onmidimessage = (event) => this._handleMidiData(event.data, input.id);
    input.onstatechange = () => {
      this.continuous.clearAll();
      if (this._selectedInput?.id === input.id) {
        const closed = input.connection === 'closed' || input.state === 'disconnected';
        if (closed) {
          this.connected = false;
          this.panic('MIDI input disconnected');
        } else {
          this.connected = true;
        }
      }
      this._refreshInputs();
    };
    this.connected = input.state === 'connected' || input.connection === 'open';
    this.error = '';
  }

  _detachInput(input) {
    try { input.onmidimessage = null; } catch (_) { /* ignore */ }
    try { input.onstatechange = null; } catch (_) { /* ignore */ }
    if (this._selectedInput?.id === input.id) {
      this.continuous.clearAll();
      this.panic('MIDI input changed');
      this.connected = false;
    }
  }

  async reconnect() {
    if (!this.access) return this.init();
    this.error = '';
    this.continuous.clearAll();
    if (this._selectedInput && (this._selectedInput.state === 'disconnected' || this._selectedInput.connection === 'closed')) {
      this._detachInput(this._selectedInput);
      this._selectedInput = null;
      this.settings.inputId = '';
    }
    if (typeof this.access.refresh === 'function') {
      try { await this.access.refresh(); }
      catch (err) { this.error = `MIDI refresh failed: ${err?.message || err}`; }
    }
    this._refreshInputs();
    this._notify(true);
    return this.getSnapshot();
  }

  async selectInput(id) {
    if (!this.access) await this.init();
    if (!this.access) return this.getSnapshot();
    if (typeof this.access.refresh === 'function') {
      try { await this.access.refresh(); } catch (_) { /* use the existing port list */ }
    }
    if (this._selectedInput) this._detachInput(this._selectedInput);
    this.continuous.clearAll();
    const next = Array.from(this.access.inputs.values()).find((input) => input.id === id) || null;
    this._selectedInput = null;
    this.settings.inputId = next?.id || '';
    this.detectedPreset = null;
    this.saveSettings();
    if (next) this._attachInput(next);
    this._refreshInputs();
    this._notify(true);
    return this.getSnapshot();
  }

  disconnect() {
    if (this._selectedInput) this._detachInput(this._selectedInput);
    this._selectedInput = null;
    this.connected = false;
    this._notify(true);
  }

  setChannel(channel) {
    const value = channel === 'omni' ? 'omni' : clamp(Math.round(Number(channel) || 1), 1, 16);
    this.settings.channel = value;
    this.saveSettings();
    this._notify(true);
  }

  setAutoConnect(flag) {
    this.settings.autoConnect = Boolean(flag);
    this.saveSettings();
    this._refreshInputs();
  }

  setInputMonitor(flag) {
    this.settings.inputMonitor = Boolean(flag);
    this.saveSettings();
    this._notify(true);
  }

  _refreshOutputs() {
    let ports = [];
    try { ports = this.access?.outputs ? Array.from(this.access.outputs.values()) : []; }
    catch (_) { ports = []; }
    this._outputs = ports.map((o) => ({
      id: o.id,
      name: o.name || 'MIDI output',
      manufacturer: o.manufacturer || '',
      state: o.state || 'connected',
      connection: o.connection || 'closed',
      isLx25: this._isLx25Input(o),
      selected: o.id === this.settings.outputId
    }));
  }

  selectedOutputName() {
    const id = this.settings.outputId || '';
    if (!id) return 'Off';
    if (id === 'simulated') return 'Simulated (record only)';
    const out = this._outputs.find((o) => o.id === id);
    return out ? out.name : 'Unavailable output';
  }

  _outputPort(id) {
    if (!id || id === 'simulated' || !this.access?.outputs) return null;
    try {
      return this.access.outputs.get(id)
        || Array.from(this.access.outputs.values()).find((o) => o.id === id)
        || null;
    } catch (_) { return null; }
  }

  _nowMs() {
    try { return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now(); }
    catch (_) { return Date.now(); }
  }

  _sendOutput(bytes, label = '', opts = {}) {
    const arr = Array.from(bytes || []).map((b) => Number(b) & 0xFF);
    if (!arr.length) return false;
    const id = this.settings.outputId || '';
    if (!id) return false;
    const simulated = id === 'simulated';
    let delivered = simulated;
    if (!simulated) {
      const port = this._outputPort(id);
      if (port && port.state !== 'disconnected' && port.connection !== 'closed') {
        try { port.send(arr); delivered = true; }
        catch (err) {
          this.error = `MIDI output failed: ${err?.message || err}`;
          delivered = false;
        }
      }
    }
    const entry = {
      time: Date.now(), outputId: id, simulated, delivered, bytes: arr,
      text: formatMidiOut(arr), label: label || ''
    };
    this.outbox.push(entry);
    if (this.outbox.length > 200) this.outbox.shift();
    this.outputCount++;
    // Track output notes so panic can always release them.
    const status = arr[0];
    const kind = status & 0xF0;
    const ch = (status & 0x0F) + 1;
    if (kind === 0x90 && arr[1] != null) {
      const key = `${ch}:${arr[1]}`;
      if ((arr[2] || 0) > 0) this._activeOutNotes.set(key, { note: arr[1], channel: ch });
      else this._activeOutNotes.delete(key);
    } else if (kind === 0x80 && arr[1] != null) {
      this._activeOutNotes.delete(`${ch}:${arr[1]}`);
    }
    if (!opts.silent) this._notify();
    return delivered;
  }

  /** Send a message through the simulated output path (recorded only, never hardware). */
  simulateOutput(bytes, label = 'Simulated output') {
    return this._sendOutput(bytes, label);
  }

  clearOutbox() {
    this.outbox.length = 0;
    this._notify(true);
  }

  setOutput(id) {
    const next = typeof id === 'string' ? id : '';
    const old = this.settings.outputId || '';
    if (next === old) return true;
    if (old && this._clockRunning) this._stopClock(true);
    this.settings.outputId = next;
    this.saveSettings();
    this._feedbackCache.clear();
    this._notify(true);
    if (next) {
      this.refreshFeedback(true);
      this.syncTransport(this._transportInfo());
    }
    return true;
  }

  setOutputChannel(channel) {
    const next = Math.max(1, Math.min(16, Math.round(Number(channel) || 1)));
    if (next === this.settings.outputChannel) return;
    this.settings.outputChannel = next;
    this.saveSettings();
    this._feedbackCache.clear();
    this._notify(true);
    if (this.settings.outputId) this.refreshFeedback(true);
  }

  setLedFeedback(flag) {
    const next = Boolean(flag);
    if (next === this.settings.ledFeedback) return;
    if (!next && this.settings.outputId) this._turnOffFeedback();
    this.settings.ledFeedback = next;
    this.saveSettings();
    this._notify(true);
    if (next && this.settings.outputId) this.refreshFeedback(true);
  }

  setClockOut(flag) {
    const next = Boolean(flag);
    if (next === this.settings.clockOut) return;
    this.settings.clockOut = next;
    if (!next) this._stopClock(true);
    this.saveSettings();
    this._notify(true);
    if (next && this.settings.outputId) this.syncTransport(this._transportInfo());
  }

  _transportInfo() {
    if (!this.getTransportInfo) return { playing: false, bpm: 120, position: 0 };
    try { return this.getTransportInfo() || { playing: false, bpm: 120, position: 0 }; }
    catch (_) { return { playing: false, bpm: 120, position: 0 }; }
  }

  _isActionActive(action) {
    if (!action || !this.getActionActive) return false;
    try { return Boolean(this.getActionActive(action)); }
    catch (_) { return false; }
  }

  _feedbackCcForLogical(profile, logical) {
    const m = /^knob([1-8])$/.exec(logical || '');
    if (!m) return null;
    const override = profile?.overrides?.[logical];
    if (override) {
      const parsed = parseSourceKey(override);
      if (parsed?.type === 'cc') return parsed.number;
    }
    if (profile?.kind !== 'lx25') return null;
    const preset = profile.controllerPreset === 'auto' ? this.detectedPreset : profile.controllerPreset;
    const cc = preset ? LX25_KNOB_CCS[preset]?.[Number(m[1]) - 1] : null;
    return cc != null ? cc : null;
  }

  /**
   * Send LED feedback for the active profile to the selected output. Values are
   * diffed against a cache, so only changed pad notes, knob CCs and the
   * transport play indicator are transmitted.
   */
  refreshFeedback(force = false) {
    const profile = this.activeProfile();
    const outputId = this.settings.outputId || '';
    if (!profile || !outputId) { this._feedbackCache.clear(); return false; }
    if (!this.settings.ledFeedback) return false;
    const channel = Math.max(1, Math.min(16, Math.round(Number(this.settings.outputChannel) || 1)));
    const pads = LED_PAD_NOTES.map((_, i) => this._isActionActive(profile.logicalActions[`pad${i + 1}`]));
    const knobs = [];
    for (let i = 1; i <= 8; i++) {
      const logical = `knob${i}`;
      const action = profile.logicalActions[logical];
      const meta = MIDI_ACTIONS[action];
      if (!meta?.continuous) { knobs.push(null); continue; }
      const cc = this._feedbackCcForLogical(profile, logical);
      let value = null;
      if (this.getCurrentValue) {
        try {
          const v = this.getCurrentValue(action, logical);
          if (v !== null && v !== undefined && v !== '') value = clamp(Number(v), 0, 1);
        } catch (_) { value = null; }
      }
      knobs.push(cc != null && value != null && Number.isFinite(value) ? { cc, value } : null);
    }
    const transportPlaying = Boolean(this._transportInfo().playing);
    const messages = buildFeedbackMessages({
      pads, knobs, transportPlaying, channel,
      padNotes: LED_PAD_NOTES, transportCc: FEEDBACK_TRANSPORT_CC
    });
    const nextCache = new Map();
    let sent = 0;
    for (const msg of messages) {
      const token = msg.bytes.join(',');
      nextCache.set(msg.key, token);
      if (force || this._feedbackCache.get(msg.key) !== token) {
        this._sendOutput(msg.bytes, msg.label);
        sent++;
      }
    }
    this._feedbackCache = nextCache;
    return sent > 0;
  }

  _turnOffFeedback() {
    if (!this.settings.outputId) { this._feedbackCache.clear(); return; }
    const channel = Math.max(1, Math.min(16, Math.round(Number(this.settings.outputChannel) || 1)));
    for (const note of LED_PAD_NOTES) {
      this._sendOutput(midiNoteOn(channel, note, 0), 'Pad LED off', { silent: true });
    }
    this._sendOutput(midiCC(channel, FEEDBACK_TRANSPORT_CC, 0), 'Transport play LED off', { silent: true });
    this._feedbackCache.clear();
    this._notify(true);
  }

  /**
   * Sync optional MIDI clock + transport messages to the selected output.
   * Called from app transport events and the frame poll; safe to call often.
   */
  syncTransport(info = {}) {
    const outputId = this.settings.outputId || '';
    const playing = Boolean(info.playing);
    const bpm = clamp(Number(info.bpm) || 120, 20, 300);
    const position = Math.max(0, Number(info.position) || 0);
    const want = Boolean(playing && outputId && this.settings.clockOut);
    if (!want) {
      if (this._clockRunning) this._stopClock(true);
      return { active: false, bpm: this._clockBpm };
    }
    if (!this._clockRunning) {
      this._clockRunning = true;
      this._clockBpm = bpm;
      this._clockTicks = 0;
      if (position <= 0.06) {
        this._sendOutput([MIDI_REALTIME.start], 'MIDI Start');
      } else {
        const sixteenths = Math.min(16383, Math.round(position * (bpm / 60) * 4));
        this._sendOutput(midiSongPosition(sixteenths), `MIDI SPP ${sixteenths}`, { silent: true });
        this._sendOutput([MIDI_REALTIME.continue], 'MIDI Continue');
      }
      this._clockNextAt = this._nowMs() + midiClockIntervalMs(bpm);
      this._scheduleClockTick();
      this._notify();
      return { active: true, bpm };
    }
    if (Math.abs(bpm - this._clockBpm) > 0.01) {
      this._clockBpm = bpm;
      if (this._clockTimer) { clearTimeout(this._clockTimer); this._clockTimer = 0; }
      this._clockNextAt = this._nowMs() + midiClockIntervalMs(bpm);
      this._scheduleClockTick();
    }
    return { active: true, bpm: this._clockBpm };
  }

  _scheduleClockTick() {
    if (!this._clockRunning) return;
    if (this._clockTimer) { clearTimeout(this._clockTimer); this._clockTimer = 0; }
    const interval = midiClockIntervalMs(this._clockBpm);
    const now = this._nowMs();
    if (!Number.isFinite(this._clockNextAt) || this._clockNextAt < now - interval * 3) {
      this._clockNextAt = now + interval;
    }
    const delay = Math.max(1, this._clockNextAt - now);
    this._clockTimer = setTimeout(() => {
      this._clockTimer = 0;
      if (!this._clockRunning) return;
      this._clockNextAt += interval;
      this._clockTicks++;
      this._sendOutput([MIDI_REALTIME.clock], 'MIDI Clock', { silent: (this._clockTicks % 12) !== 0 });
      this._scheduleClockTick();
    }, delay);
  }

  _stopClock(sendStop = true) {
    if (this._clockRunning && sendStop) this._sendOutput([MIDI_REALTIME.stop], 'MIDI Stop');
    this._clockRunning = false;
    if (this._clockTimer) { clearTimeout(this._clockTimer); this._clockTimer = 0; }
    if (sendStop) this._notify();
  }

  _panicOutput() {
    if (!this.settings.outputId) {
      this._activeOutNotes.clear();
      if (this._clockRunning) this._stopClock(false);
      return;
    }
    const channel = Math.max(1, Math.min(16, Math.round(Number(this.settings.outputChannel) || 1)));
    const notes = Array.from(this._activeOutNotes.values());
    for (const n of notes) {
      this._sendOutput(midiNoteOff(n.channel || channel, n.note, 0), 'Panic note off', { silent: true });
    }
    this._sendOutput(midiCC(channel, 123, 0), 'Panic All Notes Off', { silent: true });
    this._sendOutput(midiCC(channel, 120, 0), 'Panic All Sound Off', { silent: true });
    this._sendOutput(midiCC(channel, 64, 0), 'Panic sustain off', { silent: true });
    this._sendOutput(midiPitchBend(channel, 8192), 'Panic pitch bend centre', { silent: true });
    this._activeOutNotes.clear();
    if (this._clockRunning) this._stopClock(true);
    this._feedbackCache.clear();
  }

  selectProfile(id) {
    const next = this.profiles.find((p) => p.id === id);
    if (!next) return false;
    this.panic('profile switch');
    this.continuous.clearAll();
    this.settings.activeProfileId = next.id;
    this.detectedPreset = null;
    this.saveSettings();
    this.onProfileSwitch(next, -1, 'manual');
    this._notify(true);
    return true;
  }

  selectProfileByProgram(value) {
    if (!this.profiles.length) return null;
    const index = ((Number(value) || 0) % this.profiles.length + this.profiles.length) % this.profiles.length;
    const next = this.profiles[index];
    this.panic('program change profile switch');
    this.continuous.clearAll();
    this.settings.activeProfileId = next.id;
    this.detectedPreset = null;
    this.saveSettings();
    this.onProfileSwitch(next, index, 'program');
    this._notify(true);
    return next;
  }

  stepProfile(delta) {
    if (!this.profiles.length) return null;
    const i = Math.max(0, this.profiles.findIndex((p) => p.id === this.activeProfileId()));
    const next = this.profiles[(i + delta + this.profiles.length) % this.profiles.length];
    return this.selectProfile(next.id) ? next : null;
  }

  setHardwarePreset(preset) {
    const profile = this.activeProfile();
    if (!profile) return;
    const p = ['auto', '1', '4', '5'].includes(String(preset)) ? String(preset) : 'auto';
    profile.controllerPreset = p;
    if (p === 'auto') this.detectedPreset = null;
    this.continuous.clearAll();
    this.saveProfiles();
    this._notify(true);
  }

  setEncoderMode(mode) {
    const profile = this.activeProfile();
    if (!profile) return false;
    const next = ENCODER_MODE_IDS.includes(mode) ? mode : 'absolute';
    profile.encoderMode = next;
    this.continuous.clearAll();
    this.saveProfiles();
    this._notify(true);
    return true;
  }

  setSoftTakeover(flag) {
    const profile = this.activeProfile();
    if (!profile) return false;
    profile.softTakeover = Boolean(flag);
    this.continuous.clearAll();
    this.saveProfiles();
    this._notify(true);
    return true;
  }

  /** Re-arm relative accumulators and soft-takeover pickup after external state changes. */
  resetContinuous() {
    this.continuous.clearAll();
  }

  setAction(logical, actionId) {
    if (!LOGICAL_BY_ID[logical] || !MIDI_ACTIONS[actionId]) return false;
    const profile = this.activeProfile();
    if (!profile) return false;
    profile.logicalActions[logical] = actionId;
    this.continuous.clearAll();
    this.saveProfiles();
    this._notify(true);
    return true;
  }

  resetProfileMappings() {
    const current = this.activeProfile();
    if (!current) return;
    const defaults = defaultMidiProfiles().find((p) => p.id === current.id);
    current.logicalActions = { ...(defaults ? defaults.logicalActions : defaultMidiProfiles()[0].logicalActions) };
    current.overrides = {};
    current.keyboardZone = { ...(defaults ? defaults.keyboardZone : { low: 48, high: 72 }) };
    current.controllerPreset = current.kind === 'lx25' ? 'auto' : '1';
    this.detectedPreset = null;
    this.continuous.clearAll();
    this.panic('mappings reset');
    this.saveProfiles();
    this._notify(true);
  }

  createProfile(name) {
    const clean = String(name || '').trim().slice(0, 40);
    if (!clean) return { ok: false, error: 'Enter a profile name.' };
    const current = this.activeProfile();
    const copy = normalizeProfiles([{
      ...current,
      id: uid('midi-profile'),
      name: clean,
      builtin: false,
      overrides: { ...current.overrides },
      logicalActions: { ...current.logicalActions },
      keyboardZone: { ...current.keyboardZone }
    }])[0];
    if (!copy) return { ok: false, error: 'Could not create the profile.' };
    this.profiles.push(copy);
    this.saveProfiles();
    this.selectProfile(copy.id);
    return { ok: true, profile: copy };
  }

  deleteProfile(id) {
    const profile = this.profiles.find((p) => p.id === id);
    if (!profile) return { ok: false, error: 'Profile not found.' };
    if (profile.builtin) return { ok: false, error: 'Built-in profiles cannot be deleted. Create a new profile from one instead.' };
    if (this.profiles.length <= 1) return { ok: false, error: 'Keep at least one profile.' };
    this.profiles = this.profiles.filter((p) => p.id !== id);
    this.continuous.clearProfile(id);
    if (this.settings.activeProfileId === id) {
      this.settings.activeProfileId = this.profiles[0].id;
      this.detectedPreset = null;
    }
    this.saveProfiles();
    this.saveSettings();
    this.panic('profile deleted');
    this.onProfileSwitch(this.activeProfile(), -1, 'delete');
    this._notify(true);
    return { ok: true };
  }

  armLearn(logical) {
    if (!LOGICAL_BY_ID[logical]) return false;
    this.cancelLearn();
    this.learnArmed = { logical, until: Date.now() + 12000 };
    this._learnTimer = setTimeout(() => {
      if (this.learnArmed?.logical === logical) {
        this.learnArmed = null;
        this.onLearn({ ok: false, timeout: true, message: 'MIDI Learn timed out. Tap Learn and move a control within 12 seconds.' });
        this._notify();
      }
    }, 12000);
    this._notify(true);
    return true;
  }

  cancelLearn() {
    if (this._learnTimer) clearTimeout(this._learnTimer);
    this._learnTimer = 0;
    this.learnArmed = null;
  }

  _finishLearn(result, message) {
    if (this._learnTimer) clearTimeout(this._learnTimer);
    this._learnTimer = 0;
    const logical = this.learnArmed?.logical || null;
    this.learnArmed = null;
    if (result?.ok) {
      const i = this.profiles.findIndex((p) => p.id === this.activeProfileId());
      if (i >= 0) this.profiles[i] = result.profile;
      this.saveProfiles();
      this.onLearn({ ok: true, logical, message: result.message, source: result.source });
    } else {
      this.onLearn({ ok: false, logical, message: result?.error || 'MIDI Learn failed.' });
    }
    this._notify(true);
  }

  clearMapping(logical) {
    if (!LOGICAL_BY_ID[logical]) return false;
    const profile = this.activeProfile();
    if (!profile) return false;
    const next = clearAssignment(profile, logical);
    const i = this.profiles.findIndex((p) => p.id === profile.id);
    if (i >= 0) this.profiles[i] = next;
    this.continuous.forgetLogical(logical);
    this.saveProfiles();
    this._notify(true);
    return true;
  }

  exportConfig() {
    return {
      version: MIDI_PROFILE_FORMAT,
      activeProfileId: this.activeProfileId(),
      profiles: normalizeProfiles(this.profiles),
      settings: normalizeMidiSettings(this.settings)
    };
  }

  importConfig(config) {
    if (!config || typeof config !== 'object') return false;
    this.panic('MIDI config import');
    this.continuous.clearAll();
    this.profiles = normalizeProfiles(config.profiles);
    this.settings = normalizeMidiSettings({ ...this.settings, ...config.settings, activeProfileId: config.activeProfileId || config.settings?.activeProfileId || this.settings.activeProfileId });
    if (!this.profiles.some((p) => p.id === this.settings.activeProfileId)) this.settings.activeProfileId = this.profiles[0].id;
    this.detectedPreset = null;
    this.saveProfiles();
    this.saveSettings();
    this._feedbackCache.clear();
    if (this.settings.outputId) {
      this.refreshFeedback(true);
      this.syncTransport(this._transportInfo());
    }
    this._notify(true);
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Incoming MIDI processing                                            */
  /* ------------------------------------------------------------------ */
  _handleMidiData(data, inputId = '') {
    if (!data || data.length < 2) return;
    const status = data[0];
    if (!(status & 0x80)) return;
    if (status >= 0xF0) {
      this._addSystemMonitor('SYSTEM', `0x${status.toString(16)}`, inputId);
      return;
    }
    const kind = status & 0xF0;
    const channel = (status & 0x0F) + 1;
    const d1 = data[1] || 0;
    const d2 = data[2] || 0;
    let message = null;
    if (kind === 0x90) message = { type: d2 > 0 ? 'noteon' : 'noteoff', channel, note: d1, velocity: d2 };
    else if (kind === 0x80) message = { type: 'noteoff', channel, note: d1, velocity: d2 };
    else if (kind === 0xB0) message = { type: 'cc', channel, cc: d1, value: d2 };
    else if (kind === 0xE0) {
      const raw = (d2 << 7) | d1;
      message = { type: 'pitchbend', channel, value: clamp((raw - 8192) / 8192, -1, 1) };
    } else if (kind === 0xC0) message = { type: 'program', channel, value: d1 };
    else if (kind === 0xD0) message = { type: 'pressure', channel, value: d1 };
    else if (kind === 0xA0) message = { type: 'pressure', channel, value: d2, note: d1, poly: true };
    else return;
    this._handleParsedMessage(message, inputId, false);
  }

  _entryForMessage(message, info = {}) {
    const src = messageToSource(message);
    const base = {
      time: Date.now(),
      direction: 'IN',
      inputId: info.inputId || 'virtual',
      simulated: Boolean(info.simulated),
      type: message.type,
      channel: message.channel,
      cc: src?.cc ?? null,
      note: src?.note ?? message.note ?? null,
      rawValue: message.type === 'pitchbend' ? Math.round((message.value || 0) * 127)
        : (message.type === 'noteon' || message.type === 'noteoff') ? (message.velocity || 0)
          : (message.value ?? 0),
      value01: message.type === 'pitchbend' ? (message.value + 1) / 2 : (src?.value01 ?? 0),
      sourceKey: src?.key || null,
      formatSource: src?.key ? formatSourceKey(src.key) : message.type,
      filtered: false,
      learn: false,
      matched: false,
      logical: null,
      action: null,
      presetUsed: null,
      via: '',
      phase: null,
      continuous: null,
      text: ''
    };
    return base;
  }

  _recordMonitor(entry, fields = {}) {
    Object.assign(entry, fields);
    const prefix = entry.simulated ? 'VIRTUAL ' : '';
    const base = `${prefix}${entry.type === 'cc' ? `CC ${entry.cc}` : entry.type === 'noteon' || entry.type === 'noteoff' ? `Note ${entry.note} vel ${entry.rawValue}` : entry.type === 'pitchbend' ? `Pitch bend ${entry.rawValue}` : entry.type === 'program' ? `Program ${entry.rawValue}` : entry.type === 'pressure' ? `Pressure ${entry.rawValue}` : entry.type} · ch ${entry.channel}`;
    let tail = '';
    if (entry.filtered) tail = ' · filtered by channel';
    else if (entry.learn) tail = ` · LEARN → ${entry.logical || '…'}`;
    else if (entry.matched) {
      tail = ` → ${entry.logical}${entry.action ? ` · ${entry.action}` : ''}`;
      if (entry.continuous) {
        if (entry.continuous.relative) {
          tail += ` · relative ${entry.continuous.delta > 0 ? '+' : ''}${entry.continuous.delta}`;
        } else if (entry.continuous.phase === 'waiting') {
          tail += ' · waiting to pick up';
        } else if (entry.continuous.phase === 'pickup') {
          tail += ' · picked up';
        } else if (entry.continuous.phase === 'limit') {
          tail += ' · at limit';
        }
      }
    }
    else if (entry.sourceKey) tail = ' · unmapped';
    entry.text = base + tail;
    this.monitor.push(entry);
    if (this.monitor.length > 100) this.monitor.shift();
    if (this.settings.inputMonitor) {
      try { this.onMonitor(entry); } catch (err) { console.warn('MIDI monitor callback', err); }
    }
    this._notify();
  }

  _handleParsedMessage(message, inputId, simulated = false) {
    if (!message || !Number.isInteger(message.channel)) return;
    const now = Date.now();
    this.lastMessageAt = now;
    this.messageCount++;
    const profile = this.activeProfile();
    if (!profile) return;
    const entry = this._entryForMessage(message, { inputId, simulated });

    // Channel filter.
    if (this.settings.channel !== 'omni' && message.channel !== this.settings.channel) {
      this._recordMonitor(entry, { filtered: true });
      return;
    }

    // Learn captures the next useful message before normal action dispatch.
    if (this.learnArmed) {
      const logical = this.learnArmed.logical;
      if (logical === 'keyboard') {
        if (message.type !== 'noteon' || !(message.velocity > 0)) {
          this._recordMonitor(entry, { learn: true, logical });
          return;
        }
      } else if (message.type === 'noteoff') {
        this._recordMonitor(entry, { learn: true, logical });
        return;
      }
      const result = learnAssignment(profile, logical, message);
      entry.learn = true;
      entry.logical = logical;
      this._recordMonitor(entry, { matched: Boolean(result?.ok), action: result?.ok ? profile.logicalActions[logical] : null, sourceKey: result?.ok ? messageToSource(message)?.key || entry.sourceKey : entry.sourceKey, formatSource: result?.ok ? result.source : entry.formatSource });
      this._finishLearn(result, message);
      return;
    }

    // System CC handling: All Notes Off / All Sound Off / Reset All Controllers.
    if (message.type === 'cc' && (message.cc === 120 || message.cc === 123)) {
      this.panic(`MIDI CC ${message.cc}`);
      this._recordMonitor(entry, { matched: true, logical: 'transport.panic', action: 'transport.panic' });
      return;
    }
    if (message.type === 'cc' && message.cc === 121) {
      this.panic('MIDI reset all controllers');
      this._recordMonitor(entry, { matched: true, logical: 'transport.panic', action: 'transport.panic' });
      return;
    }

    // LX25+ controller preset auto-detection from CCs.
    if (profile.kind === 'lx25' && profile.controllerPreset === 'auto' && message.type === 'cc') {
      const detected = detectControllerPreset(profile, message, this.detectedPreset);
      if (detected && detected !== this.detectedPreset) {
        this.detectedPreset = detected;
        this.settings.lastControllerPreset = detected;
        this.saveSettings();
      }
    }

    // Program change can be learned to a control first; otherwise it switches profiles.
    if (message.type === 'program') {
      const learnedResolved = resolveMessage(profile, message, this.detectedPreset);
      if (learnedResolved?.action && learnedResolved.via === 'override') {
        this._dispatch(learnedResolved, message, 'on', { simulated });
        this._recordMonitor(entry, { matched: true, logical: learnedResolved.logical, action: learnedResolved.action, sourceKey: learnedResolved.key, presetUsed: learnedResolved.presetUsed });
        return;
      }
      if (profile.programChangeSwitch && this.profiles.length > 1) {
        const next = this.selectProfileByProgram(message.value);
        this._recordMonitor(entry, { matched: true, logical: 'program', action: next ? `profile.switch:${message.value}` : null, phase: 'on' });
      } else {
        this._recordMonitor(entry, {});
      }
      return;
    }

    const resolved = resolveMessage(profile, message, this.detectedPreset);
    if (!resolved?.logical || !resolved?.action) {
      this._recordMonitor(entry, { presetUsed: resolved?.presetUsed || null });
      return;
    }
    const actionMeta = MIDI_ACTIONS[resolved.action] || null;

    if (message.type === 'noteon' || message.type === 'noteoff') {
      const isOn = message.type === 'noteon' && (message.velocity || 0) > 0;
      if (isOn) {
        const stolen = this.guard.noteOn(message.note, message.channel, now, {
          action: resolved.action, logical: resolved.logical, profileId: profile.id
        });
        for (const old of stolen) this._releaseEntry(old, 'voice steal');
        if (actionMeta?.momentary || resolved.action === 'synth.play') {
          this._dispatch(resolved, message, 'on', { simulated });
          entry.phase = 'on';
        } else {
          this._dispatch(resolved, message, 'on', { simulated });
          entry.phase = 'on';
        }
        this._recordMonitor(entry, { matched: true, logical: resolved.logical, action: resolved.action, sourceKey: resolved.key, presetUsed: resolved.presetUsed, via: resolved.via, phase: 'on' });
      } else {
        this.guard.noteOff(message.note, message.channel);
        if (actionMeta?.momentary || resolved.action === 'synth.play') {
          this._dispatch(resolved, message, 'off', { simulated });
          entry.phase = 'off';
        }
        this._recordMonitor(entry, { matched: true, logical: resolved.logical, action: resolved.action, sourceKey: resolved.key, presetUsed: resolved.presetUsed, via: resolved.via, phase: entry.phase });
      }
      return;
    }

    if (message.type === 'pitchbend') {
      if (resolved.action === 'pitch.bend' || actionMeta?.continuous) {
        this._dispatch(resolved, message, null, { simulated });
        entry.phase = 'move';
      }
      this._recordMonitor(entry, { matched: true, logical: resolved.logical, action: resolved.action, sourceKey: resolved.key, presetUsed: resolved.presetUsed, via: resolved.via, phase: entry.phase });
      return;
    }

    if (message.type === 'cc' || message.type === 'pressure') {
      const raw = message.value ?? 0;
      let processed = null;
      if (message.type === 'cc' && !simulated && actionMeta?.continuous) {
        const isKnob = /^knob[1-8]$/.test(resolved.logical || '');
        const isFader = resolved.logical === 'fader1';
        if (isKnob || isFader) {
          const relative = isKnob && profile.encoderMode && profile.encoderMode !== 'absolute';
          const softTakeover = !relative && Boolean(profile.softTakeover);
          if (relative || softTakeover) {
            processed = this.continuous.process({
              profileId: profile.id,
              logical: resolved.logical,
              action: resolved.action,
              rawValue: raw,
              encoderMode: profile.encoderMode || 'absolute',
              relative,
              softTakeover
            });
          }
        }
      }
      if (actionMeta?.continuous) {
        if (processed && !processed.dispatch) {
          // Waiting for soft-takeover pickup, a zero relative step, or at the accumulator limit:
          // keep the monitor entry, but do not touch the parameter yet.
          entry.phase = processed.phase;
        } else {
          this._dispatch(resolved, message, null, { simulated, continuous: processed }, processed ? processed.value01 : undefined);
          entry.phase = processed ? processed.phase : 'move';
        }
      } else if (actionMeta?.momentary) {
        const key = `${resolved.key}@${profile.id}`;
        if (raw > 0) {
          if (!this.momentaryActive.has(key)) {
            this.momentaryActive.set(key, {
              logical: resolved.logical, action: resolved.action, channel: message.channel,
              profileId: profile.id, via: resolved.via, presetUsed: resolved.presetUsed,
              sourceKey: resolved.key
            });
            this._dispatch(resolved, message, 'on', { simulated });
            entry.phase = 'on';
          }
        } else if (this.momentaryActive.delete(key)) {
          this._dispatch(resolved, message, 'off', { simulated });
          entry.phase = 'off';
        }
      } else if (raw > 0) {
        // Button-style CC: 127 is press; release 0 is ignored. Encoders mapped to
        // step actions dispatch on every non-zero step.
        this._dispatch(resolved, message, 'on', { simulated });
        entry.phase = 'on';
      }
      this._recordMonitor(entry, {
        matched: true, logical: resolved.logical, action: resolved.action,
        sourceKey: resolved.key, presetUsed: resolved.presetUsed, via: resolved.via,
        phase: entry.phase, continuous: processed
      });
      return;
    }

    this._recordMonitor(entry, {});
  }

  _dispatch(resolved, message, phase, extra = {}, explicitValue = undefined) {
    if (!resolved?.action || !MIDI_ACTIONS[resolved.action]) return;
    const meta = MIDI_ACTIONS[resolved.action];
    const src = messageToSource(message);
    const hasExplicit = explicitValue !== undefined && explicitValue !== null && Number.isFinite(Number(explicitValue));
    let value;
    if (hasExplicit) {
      value = Number(explicitValue);
    } else if (meta.pitch || message.type === 'pitchbend') {
      value = message.type === 'pitchbend' ? clamp(message.value, -1, 1) : (src?.value01 ?? 0) * 2 - 1;
    } else {
      value = message.type === 'pitchbend' ? (message.value + 1) / 2 : (src?.value01 ?? 0);
    }
    const effective01 = hasExplicit ? clamp(value, 0, 1) : (src?.value01 ?? 0);
    const payload = {
      logical: resolved.logical,
      action: resolved.action,
      value,
      rawValue: message.type === 'pitchbend' ? Math.round((message.value || 0) * 127)
        : (message.type === 'noteon' || message.type === 'noteoff') ? (message.velocity || 0) : (message.value ?? 0),
      value01: effective01,
      phase: phase || null,
      channel: message.channel,
      cc: src?.cc ?? null,
      note: src?.note ?? null,
      velocity: src?.velocity ?? 0,
      type: message.type,
      sourceKey: src?.key || null,
      via: resolved.via || 'default',
      presetUsed: resolved.presetUsed ?? null,
      profileId: this.activeProfileId(),
      simulated: Boolean(extra.simulated),
      actionMeta: meta,
      timestamp: Date.now()
    };
    if (extra.continuous) {
      payload.continuous = extra.continuous;
      payload.relative = Boolean(extra.continuous.relative);
      payload.encoderMode = extra.continuous.encoderMode || null;
      payload.delta = extra.continuous.delta ?? 0;
      payload.pickup = Boolean(extra.continuous.pickup);
      payload.engaged = Boolean(extra.continuous.engaged);
      payload.takenOver = Boolean(extra.continuous.takenOver);
    }
    try { this.onAction(resolved.action, value, payload); }
    catch (err) {
      this.error = `MIDI action error (${resolved.action}): ${err?.message || err}`;
      console.error(err);
    }
  }

  _releaseEntry(entry, reason = 'release') {
    if (!entry) return;
    const action = entry.action || 'synth.play';
    const meta = MIDI_ACTIONS[action] || null;
    const payload = {
      logical: entry.logical || 'keyboard', action, value: 0, rawValue: 0, value01: 0,
      phase: 'off', channel: entry.channel, note: entry.note, velocity: 0, type: 'noteoff',
      sourceKey: `note:${entry.note}@${entry.channel}`, via: 'stuck-release',
      presetUsed: null, profileId: entry.profileId || this.activeProfileId(), simulated: false,
      actionMeta: meta, reason, stuck: true, timestamp: Date.now()
    };
    // Toggle/trigger actions fire on note-on only; a stuck-release must not
    // toggle a stem or retrigger a sample when the page loses focus or panics.
    if (action === 'synth.play' || meta?.momentary) {
      try { this.onAction(action, 0, payload); } catch (err) { console.warn('MIDI release', err); }
    }
    if (action !== 'synth.play') {
      try {
        this.onAction('synth.play', 0, { ...payload, action: 'synth.play', phase: 'off', all: false, note: entry.note, channel: entry.channel });
      } catch (_) { /* ignore */ }
    }
    this._addSystemMonitor('RELEASE', `${entry.note ? `Note ${entry.note}` : 'Voice'} · ${reason}`);
  }

  _checkStuck() {
    const expired = this.guard.expired(Date.now());
    if (!expired.length) return;
    for (const entry of expired) this._releaseEntry(entry, 'no note-off (20 s timeout)');
    this._notify();
  }

  panic(reason = 'manual') {
    const entries = this.guard.panic();
    for (const entry of entries) this._releaseEntry(entry, reason);
    // Release momentary controls (for example Vinyl Brake) so they cannot stay engaged.
    const held = Array.from(this.momentaryActive.values());
    this.momentaryActive.clear();
    for (const m of held) {
      try {
        this.onAction(m.action, 0, {
          logical: m.logical, action: m.action, value: 0, rawValue: 0, value01: 0,
          phase: 'off', all: true, channel: m.channel, sourceKey: m.sourceKey,
          via: m.via, presetUsed: m.presetUsed, profileId: m.profileId,
          simulated: false, actionMeta: MIDI_ACTIONS[m.action] || null,
          reason, stuck: true, timestamp: Date.now()
        });
      } catch (err) { console.warn('MIDI panic momentary release', err); }
    }
    this.pitchBend = 0;
    const payload = {
      phase: 'off', all: true, note: null, channel: null, reason, stuck: true,
      profileId: this.activeProfileId(), simulated: false, timestamp: Date.now()
    };
    try { this.onAction('synth.play', 0, { ...payload, action: 'synth.play', logical: 'keyboard', actionMeta: MIDI_ACTIONS['synth.play'] }); } catch (_) { /* ignore */ }
    try { this.onAction('pitch.bend', 0, { ...payload, action: 'pitch.bend', logical: 'pitchBend', value: 0, actionMeta: MIDI_ACTIONS['pitch.bend'], phase: 'reset' }); } catch (_) { /* ignore */ }
    this._panicOutput();
    this._addSystemMonitor('PANIC', `${reason} · released ${entries.length} note${entries.length === 1 ? '' : 's'}`);
    this._notify();
  }

  _addSystemMonitor(kind, detail, inputId = '') {
    const entry = {
      time: Date.now(), direction: 'SYSTEM', kind, text: `${kind} · ${detail}`,
      simulated: inputId === 'virtual', matched: kind === 'PANIC'
    };
    this.monitor.push(entry);
    if (this.monitor.length > 100) this.monitor.shift();
    if (this.settings.inputMonitor) {
      try { this.onMonitor(entry); } catch (_) { /* ignore */ }
    }
    this._notify();
  }

  /* ------------------------------------------------------------------ */
  /* Virtual controls and simulated MIDI                                  */
  /* ------------------------------------------------------------------ */
  simulateRawMessage(message) {
    this._handleParsedMessage(message, 'virtual', true);
  }

  simulateNote(note, velocity = 0.8, isOn = true, channel = 1) {
    const ch = clamp(Math.round(Number(channel) || 1), 1, 16);
    this._handleParsedMessage({
      type: isOn ? 'noteon' : 'noteoff',
      channel: ch,
      note: clamp(Math.round(Number(note) || 60), 0, 127),
      velocity: isOn ? clamp(Math.round(Number(velocity) * 127), 1, 127) : 0
    }, 'virtual', true);
  }

  /**
   * Simulate a physical control so MIDI Learn and mapping tests use the same path
   * as a real LX25+. value is 0..1 for knobs/pads/buttons (pads/buttons use 0 or 1),
   * or -1..1 for pitch bend.
   */
  simulateControl(logical, value = 1, opts = {}) {
    const profile = this.activeProfile();
    if (!profile) return false;
    if (logical === 'keyboard') {
      const z = profile.keyboardZone || { low: 48, high: 72 };
      const note = opts.note != null ? opts.note : Math.round((z.low + z.high) / 2);
      this.simulateNote(note, typeof opts.velocity === 'number' ? opts.velocity : (value > 0 ? 0.8 : 0), value > 0, opts.channel || 1);
      return true;
    }
    const source = sourceForVirtualControl(profile, logical, this.detectedPreset);
    if (!source) return false;
    const parsed = parseSourceKey(source);
    if (!parsed) return false;
    const normalized = clamp(Number(value) || 0, logical === 'pitchBend' ? -1 : 0, 1);
    const channel = parsed.channel === '*' ? clamp(Math.round(Number(opts.channel) || 1), 1, 16) : parsed.channel;
    if (parsed.type === 'cc') {
      const raw = opts.raw != null ? clamp(Math.round(opts.raw), 0, 127) : Math.round((normalized < 0 ? 0 : normalized) * 127);
      this._handleParsedMessage({ type: 'cc', channel, cc: parsed.number, value: raw }, 'virtual', true);
    } else if (parsed.type === 'note') {
      const isOn = normalized > 0;
      this._handleParsedMessage({
        type: isOn ? 'noteon' : 'noteoff', channel, note: parsed.number,
        velocity: isOn ? clamp(Math.round((opts.velocity || normalized || 0.8) * 127), 1, 127) : 0
      }, 'virtual', true);
    } else if (parsed.type === 'bend') {
      this._handleParsedMessage({ type: 'pitchbend', channel, value: clamp(normalized, -1, 1) }, 'virtual', true);
    } else if (parsed.type === 'pressure') {
      this._handleParsedMessage({ type: 'pressure', channel, value: clamp(Math.round(normalized * 127), 0, 127) }, 'virtual', true);
    } else if (parsed.type === 'program') {
      this._handleParsedMessage({ type: 'program', channel, value: parsed.number }, 'virtual', true);
    }
    return true;
  }

  dispose() {
    clearTimeout(this._notifyTimer);
    clearTimeout(this._clockTimer);
    clearInterval(this._stuckTimer);
    this._clockTimer = 0;
    this._clockRunning = false;
    this.cancelLearn();
    this.panic('dispose');
    if (this._selectedInput) this._detachInput(this._selectedInput);
  }
}

export { PROFILE_KEY as MIDI_PROFILE_STORAGE_KEY, SETTINGS_KEY as MIDI_SETTINGS_STORAGE_KEY };
