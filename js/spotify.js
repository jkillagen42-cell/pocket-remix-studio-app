/**
 * Official Spotify integration:
 *  - Authorization Code + PKCE, entirely client-side (no secret, no backend).
 *  - Web API browsing and remote playback control.
 *  - Optional Web Playback SDK in-browser player (Premium + supported browser).
 *
 * Spotify audio is DRM-protected and its Developer Policy prohibits altering
 * content, so this controller never sends Spotify audio through the remix engine.
 */
const AUTH_KEY = 'prs_spotify_auth_v1';
const CLIENT_KEY = 'prs_spotify_client_id_v1';
const PKCE_KEY = 'prs_spotify_pkce_v1';
const SCOPES = [
  'streaming',
  'user-read-email',
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-library-read'
].join(' ');

const b64url = (bytes) => {
  let str = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) str += String.fromCharCode(arr[i]);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

function randomString(length = 64) {
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const arr = new Uint8Array(length);
  crypto.getRandomValues(arr);
  let out = '';
  for (let i = 0; i < length; i++) out += possible[arr[i] % possible.length];
  return out;
}

function cleanUrl() {
  try { history.replaceState(null, '', location.origin + location.pathname); } catch (_) { /* ignore */ }
}

function imageOf(item) {
  const imgs = item?.images || item?.album?.images || [];
  return imgs.length ? imgs[Math.min(imgs.length - 1, 1)].url || imgs[0].url : '';
}

function mapTrack(t) {
  if (!t || !t.uri) return null;
  if (t.type === 'episode') {
    return {
      id: t.id, uri: t.uri, name: t.name || 'Podcast episode',
      artists: t.show?.publisher || 'Podcast', artistNames: [t.show?.publisher || 'Podcast'],
      album: t.show?.name || '', image: imageOf(t), duration_ms: t.duration_ms || 0,
      kind: 'episode', explicit: Boolean(t.explicit)
    };
  }
  const artistNames = (t.artists || []).map((a) => a.name).filter(Boolean);
  return {
    id: t.id, uri: t.uri, name: t.name || 'Untitled track',
    artists: artistNames.join(', ') || 'Unknown artist', artistNames,
    album: t.album?.name || '', image: imageOf(t), duration_ms: t.duration_ms || 0,
    kind: 'track', explicit: Boolean(t.explicit)
  };
}

function mapPlaylist(p) {
  if (!p || !p.id) return null;
  return {
    id: p.id, uri: p.uri || `spotify:playlist:${p.id}`, name: p.name || 'Playlist',
    owner: p.owner?.display_name || p.owner?.id || 'Spotify',
    image: imageOf(p), trackCount: p.tracks?.total ?? 0,
    description: p.description || '', kind: 'playlist'
  };
}

function authError(message) {
  const e = new Error(message);
  e.name = 'SpotifyError';
  return e;
}

export class SpotifyController {
  constructor(opts = {}) {
    this.onChange = typeof opts.onChange === 'function' ? opts.onChange : () => {};
    this.clientId = localStorage.getItem(CLIENT_KEY) || '';
    this.tokens = this._readTokens();
    this.player = null;
    this.playerState = null;
    this.sdkReady = false;
    this.sdkError = '';
    this.deviceId = '';
    this.targetDeviceId = null;
    this.usingLocalPlayer = false;
    this.localActive = false;
    this.playback = null;
    this.playbackError = '';
    this.devices = [];
    this._pollTimer = 0;
    this._readyWaiters = [];
    this._sdkPromise = null;
    this._initializingPlayer = null;
    this._notifyScheduled = false;
  }

  _readTokens() {
    try {
      const raw = localStorage.getItem(AUTH_KEY);
      const t = raw ? JSON.parse(raw) : null;
      return t && t.access_token ? t : null;
    } catch (_) { return null; }
  }

  _writeTokens(tokens) {
    this.tokens = tokens;
    if (tokens) localStorage.setItem(AUTH_KEY, JSON.stringify(tokens));
    else localStorage.removeItem(AUTH_KEY);
  }

  getRedirectUri() {
    return `${location.origin}${location.pathname}`;
  }

  setClientId(value) {
    const id = String(value || '').trim();
    if (!id) throw authError('Enter your Spotify Client ID first.');
    if (!/^[A-Za-z0-9]{16,64}$/.test(id)) throw authError('That does not look like a Spotify Client ID. Copy the full value from your app settings.');
    this.clientId = id;
    try { localStorage.setItem(CLIENT_KEY, id); } catch (_) { /* ignore */ }
    this._notify();
  }

  isAuthenticated() { return Boolean(this.tokens?.access_token); }

  snapshot() {
    return {
      authenticated: this.isAuthenticated(),
      clientId: this.clientId,
      redirectUri: this.getRedirectUri(),
      sdkReady: this.sdkReady,
      sdkError: this.sdkError,
      deviceId: this.deviceId,
      targetDeviceId: this.targetDeviceId,
      usingLocalPlayer: this.usingLocalPlayer,
      localActive: this.localActive,
      playback: this.playback,
      playbackError: this.playbackError,
      devices: this.devices,
      polledAt: Date.now()
    };
  }

  _notify() {
    if (this._notifyScheduled) return;
    this._notifyScheduled = true;
    queueMicrotask(() => {
      this._notifyScheduled = false;
      try { this.onChange(this.snapshot()); } catch (err) { console.error(err); }
    });
  }

  /** Call at app startup. Handles ?code=&state= after Spotify redirects back. */
  async handleRedirectCallback() {
    const params = new URLSearchParams(location.search);
    const error = params.get('error');
    const code = params.get('code');
    const state = params.get('state');
    if (!error && !code) return { handled: false };
    const savedRaw = sessionStorage.getItem(PKCE_KEY);
    let saved = null;
    try { saved = savedRaw ? JSON.parse(savedRaw) : null; } catch (_) { saved = null; }
    cleanUrl();
    if (error) {
      sessionStorage.removeItem(PKCE_KEY);
      const msg = error === 'access_denied' ? 'Spotify access was declined.' : `Spotify authorization failed (${error}).`;
      this._notify();
      return { handled: true, error: msg };
    }
    if (!saved || saved.state !== state) {
      const msg = 'Spotify login state did not match. Tap Connect with Spotify again.';
      this._notify();
      return { handled: true, error: msg };
    }
    const clientId = this.clientId || saved.clientId || '';
    if (!clientId) {
      sessionStorage.removeItem(PKCE_KEY);
      return { handled: true, error: 'Missing Spotify Client ID. Enter it and connect again.' };
    }
    this.clientId = clientId;
    try { localStorage.setItem(CLIENT_KEY, clientId); } catch (_) { /* ignore */ }
    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: saved.redirectUri || this.getRedirectUri(),
        client_id: clientId,
        code_verifier: saved.verifier
      });
      const res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.access_token) {
        throw authError(data?.error_description || data?.error || `Spotify token exchange failed (${res.status}).`);
      }
      const tokens = {
        access_token: data.access_token,
        refresh_token: data.refresh_token || saved.refresh_token || '',
        token_type: data.token_type || 'Bearer',
        scope: data.scope || SCOPES,
        expires_at: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 45000
      };
      this._writeTokens(tokens);
      sessionStorage.removeItem(PKCE_KEY);
      this._notify();
      // Connecting the optional SDK is safe even for free accounts; account_error
      // only disables in-browser playback, not Web API browsing/control.
      this.initializePlayer().catch((err) => {
        this.sdkError = err.message || String(err);
        this._notify();
      });
      return { handled: true };
    } catch (err) {
      sessionStorage.removeItem(PKCE_KEY);
      this._notify();
      return { handled: true, error: err.message || 'Spotify login failed.' };
    }
  }

  async beginLogin(clientIdInput) {
    if (clientIdInput !== undefined) this.setClientId(clientIdInput);
    if (!this.clientId) throw authError('Enter your Spotify Client ID first.');
    const verifier = randomString(96);
    let challenge = verifier;
    let method = 'plain';
    if (globalThis.crypto?.subtle) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
      challenge = b64url(digest);
      method = 'S256';
    }
    const state = randomString(24);
    const redirectUri = this.getRedirectUri();
    const saved = {
      state, verifier, redirectUri, clientId: this.clientId,
      createdAt: Date.now(), refresh_token: this.tokens?.refresh_token || ''
    };
    sessionStorage.setItem(PKCE_KEY, JSON.stringify(saved));
    const params = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      code_challenge_method: method,
      code_challenge: challenge,
      state,
      scope: SCOPES
    });
    location.href = `https://accounts.spotify.com/authorize?${params.toString()}`;
  }

  async refreshAccessToken() {
    if (!this.tokens?.refresh_token) throw authError('Spotify session expired. Connect again.');
    if (!this.clientId) throw authError('Missing Spotify Client ID.');
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: this.tokens.refresh_token,
      client_id: this.clientId
    });
    let res, data;
    try {
      res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body
      });
      data = await res.json().catch(() => null);
    } catch (_) {
      throw authError('Could not reach Spotify to refresh the session. Check your connection.');
    }
    if (!res.ok || !data?.access_token) {
      if (data?.error === 'invalid_grant') {
        this._writeTokens(null);
        this.disconnectPlayer();
      }
      throw authError(data?.error_description || data?.error || 'Spotify session refresh failed. Connect again.');
    }
    const tokens = {
      ...this.tokens,
      access_token: data.access_token,
      refresh_token: data.refresh_token || this.tokens.refresh_token,
      token_type: data.token_type || 'Bearer',
      scope: data.scope || this.tokens.scope,
      expires_at: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 45000
    };
    this._writeTokens(tokens);
    this._notify();
    return tokens.access_token;
  }

  async ensureToken() {
    if (!this.tokens?.access_token) throw authError('Connect Spotify first.');
    if (this.tokens.expires_at && Date.now() > this.tokens.expires_at - 5000) {
      return this.refreshAccessToken();
    }
    return this.tokens.access_token;
  }

  async api(path, options = {}) {
    const { method = 'GET', body = null, retry = true } = options;
    const token = await this.ensureToken();
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== null) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch(`https://api.spotify.com/v1${path}`, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined
      });
    } catch (_) {
      throw authError('Could not reach Spotify. Check your connection.');
    }
    if (res.status === 401 && retry) {
      await this.refreshAccessToken();
      return this.api(path, { ...options, retry: false });
    }
    if (res.status === 204) return null;
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!res.ok) {
      let msg = data?.error?.message || data?.error_description || res.statusText || 'Spotify request failed.';
      if (res.status === 403 && /premium/i.test(msg)) {
        msg = 'Spotify Premium is required for playback control. Browsing your library still works.';
      } else if (res.status === 403 && /scope/i.test(msg)) {
        msg = 'Spotify permissions are missing a scope. Disconnect and connect again to grant all playback permissions.';
      } else if (res.status === 404 && /device/i.test(msg)) {
        msg = 'No active Spotify device was found. Open Spotify, or tap Use This Browser.';
      } else if (res.status === 429) {
        const after = res.headers.get('Retry-After');
        msg = `Spotify rate limit reached.${after ? ` Try again in ${after} seconds.` : ' Wait a moment and try again.'}`;
      }
      throw authError(msg);
    }
    return data;
  }

  async getProfile() { return this.api('/me'); }

  async getPlaylists() {
    const data = await this.api('/me/playlists?limit=50');
    return (data?.items || []).map(mapPlaylist).filter(Boolean);
  }

  async getLikedTracks() {
    const data = await this.api('/me/tracks?limit=50');
    return (data?.items || []).map((it) => mapTrack(it?.track)).filter(Boolean);
  }

  async getPlaylistTracks(playlistId) {
    const data = await this.api(`/playlists/${encodeURIComponent(playlistId)}/tracks?limit=100`);
    return (data?.items || []).map((it) => mapTrack(it?.track)).filter(Boolean);
  }

  async searchTracks(query) {
    const q = String(query || '').trim();
    if (!q) return [];
    const data = await this.api(`/search?q=${encodeURIComponent(q)}&type=track&limit=30`);
    return (data?.tracks?.items || []).map(mapTrack).filter(Boolean);
  }

  _deviceQuery() {
    return this.targetDeviceId ? `?device_id=${encodeURIComponent(this.targetDeviceId)}` : '';
  }

  async _startPlayback(body) {
    const query = this._deviceQuery();
    try {
      await this.api(`/me/player/play${query}`, { method: 'PUT', body });
    } catch (err) {
      // A stale browser device id is common after reload; fall back to the active device.
      if (this.targetDeviceId && /device|not found|404/i.test(err.message)) {
        this.targetDeviceId = null;
        this.usingLocalPlayer = false;
        this.localActive = false;
        await this.api('/me/player/play', { method: 'PUT', body });
        this._notify();
      } else {
        throw err;
      }
    }
    this.playbackError = '';
    // Playback state arrives through polling or the SDK event.
    this._notify();
  }

  async playTracks(tracks, startIndex = 0) {
    const uris = (tracks || []).slice(startIndex).map((t) => t.uri).filter(Boolean);
    if (!uris.length) throw authError('No playable track was selected.');
    await this._startPlayback({ uris });
  }

  async playTrack(track) {
    if (!track?.uri) throw authError('No track selected.');
    await this.playTracks([track], 0);
  }

  async playPlaylist(playlistUri) {
    if (!playlistUri) throw authError('No playlist selected.');
    await this._startPlayback({ context_uri: playlistUri });
  }

  async pause() {
    try {
      if (this.localActive && this.player) { await this.player.pause(); return; }
      await this.api(`/me/player/pause${this._deviceQuery()}`, { method: 'PUT' });
      this._notify();
    } catch (err) { throw err; }
  }

  async resume() {
    try {
      if (this.localActive && this.player) { await this.player.resume(); return; }
      await this.api(`/me/player/play${this._deviceQuery()}`, { method: 'PUT' });
      this._notify();
    } catch (err) { throw err; }
  }

  async togglePlay() {
    if (this.localActive && this.player) {
      try { await this.player.togglePlay(); return; } catch (_) { /* fall back to Web API */ }
    }
    const state = await this.getPlaybackState();
    if (!state) throw authError('Nothing is playing. Choose a track in Browse, or start Spotify on a device first.');
    if (state.paused) await this.resume();
    else await this.pause();
  }

  async next() {
    if (this.localActive && this.player) { await this.player.nextTrack(); return; }
    await this.api(`/me/player/next${this._deviceQuery()}`, { method: 'POST' });
    this._notify();
  }

  async previous() {
    if (this.localActive && this.player) { await this.player.previousTrack(); return; }
    await this.api(`/me/player/previous${this._deviceQuery()}`, { method: 'POST' });
    this._notify();
  }

  async seek(positionMs) {
    const ms = Math.max(0, Math.round(Number(positionMs) || 0));
    if (this.localActive && this.player) { await this.player.seek(ms); return; }
    await this.api(`/me/player/seek?position_ms=${ms}${this.targetDeviceId ? `&device_id=${encodeURIComponent(this.targetDeviceId)}` : ''}`, { method: 'PUT' });
    if (this.playback) {
      this.playback = { ...this.playback, position: ms, updatedAt: Date.now() };
      this._notify();
    }
  }

  async getPlaybackState() {
    let data;
    try { data = await this.api('/me/player'); }
    catch (err) {
      // 204 returns null in api(); 403/404 with no active device can also be reported.
      if (/No active Spotify device|Device not found/i.test(err.message) || /Player command failed: No active device/.test(err.message)) {
        data = null;
      } else { throw err; }
    }
    if (!data || !data.item) {
      this.playback = null;
      this.playbackError = '';
      this._notify();
      return null;
    }
    const track = mapTrack(data.item);
    if (!track) { this.playback = null; this._notify(); return null; }
    this.playback = {
      track,
      paused: !data.is_playing,
      position: data.progress_ms || 0,
      duration: track.duration_ms || data.item.duration_ms || 0,
      deviceId: data.device?.id || '',
      deviceName: data.device?.name || 'Spotify device',
      volume: data.device?.volume_percent ?? null,
      contextUri: data.context?.uri || '',
      updatedAt: Date.now()
    };
    this.playbackError = '';
    if (this.deviceId && data.device?.id === this.deviceId) {
      this.localActive = true;
    }
    this._notify();
    return this.playback;
  }

  getLivePosition() {
    if (!this.playback) return 0;
    const p = this.playback;
    if (p.paused) return p.position;
    const elapsed = Math.max(0, Date.now() - (p.updatedAt || Date.now()));
    return Math.min(p.duration || p.track?.duration_ms || 0, p.position + elapsed);
  }

  async listDevices() {
    const data = await this.api('/me/player/devices');
    const list = (data?.devices || []).map((d) => ({
      id: d.id, name: d.name || 'Spotify device', type: d.type || '', active: Boolean(d.is_active),
      volume: d.volume_percent ?? null, restricted: Boolean(d.is_restricted), privateSession: Boolean(d.is_private_session)
    }));
    this.devices = list;
    this._notify();
    return list;
  }

  setTargetDevice(deviceId) {
    if (!deviceId || deviceId === 'active') {
      this.targetDeviceId = null;
      this.usingLocalPlayer = false;
      this.localActive = false;
    } else if (deviceId === this.deviceId) {
      this.targetDeviceId = this.deviceId;
      this.usingLocalPlayer = true;
      this.localActive = Boolean(this.playerState);
    } else {
      this.targetDeviceId = deviceId;
      this.usingLocalPlayer = false;
      this.localActive = false;
    }
    this._notify();
  }

  _setSdkError(message) {
    this.sdkError = message || '';
    this.sdkReady = false;
    this._notify();
  }

  async _loadSdkScript() {
    if (window.Spotify?.Player) return;
    if (this._sdkPromise) return this._sdkPromise;
    this._sdkPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(authError('The Spotify Web Playback SDK did not load. Check your connection or content blockers.')), 15000);
      const done = () => {
        clearTimeout(timeout);
        if (window.Spotify?.Player) resolve();
        else reject(authError('The Spotify Web Playback SDK loaded, but no Player is available.'));
      };
      window.onSpotifyWebPlaybackSDKReady = done;
      const existing = document.querySelector('script[data-spotify-sdk]');
      if (existing) {
        if (window.Spotify?.Player) done();
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://sdk.scdn.co/spotify-player.js';
      script.async = true;
      script.dataset.spotifySdk = '1';
      script.onerror = () => {
        clearTimeout(timeout);
        reject(authError('Could not load the Spotify Web Playback SDK (network error or content blocker).'));
      };
      document.head.appendChild(script);
    }).catch((err) => {
      this._sdkPromise = null;
      this.sdkError = err.message || String(err);
      this._notify();
      throw err;
    });
    return this._sdkPromise;
  }

  async initializePlayer() {
    if (this.player) return this.player;
    if (!this.isAuthenticated()) throw authError('Connect Spotify first.');
    if (this._initializingPlayer) return this._initializingPlayer;
    this._initializingPlayer = (async () => {
      await this._loadSdkScript();
      await this.ensureToken();
      const Ctor = window.Spotify.Player;
      const player = new Ctor({
        name: 'Pocket Remix Studio',
        volume: 0.85,
        getOAuthToken: (cb) => {
          this.ensureToken().then((token) => cb(token)).catch((err) => {
            this._setSdkError(err.message || String(err));
          });
        }
      });
      this.player = player;
      const readyPromise = new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err); else resolve();
        };
        const timer = setTimeout(() => finish(authError('Spotify player did not become ready. This can happen in a restricted web view; tap Use active Spotify app instead.')), 18000);
        this._readyWaiters.push({ resolve: () => finish(), reject: finish });
        const settleReady = () => finish();
        this._settleReady = settleReady;
      });
      player.addListener('ready', ({ device_id }) => {
        this.deviceId = device_id || '';
        this.sdkReady = true;
        this.sdkError = '';
        this._settleReady?.();
        this._notify();
      });
      player.addListener('not_ready', () => {
        this.sdkReady = false;
        this.localActive = false;
        this._notify();
      });
      player.addListener('player_state_changed', (state) => {
        this.playerState = state || null;
        if (!state) {
          this.localActive = false;
          this._notify();
          return;
        }
        this.localActive = true;
        const tr = state.track_window?.current_track;
        const track = tr ? mapTrack(tr) : null;
        if (track) {
          this.playback = {
            track,
            paused: Boolean(state.paused),
            position: state.position || 0,
            duration: state.duration || track.duration_ms || 0,
            deviceId: this.deviceId,
            deviceName: 'This browser',
            volume: null,
            contextUri: '',
            updatedAt: Date.now()
          };
        }
        this._notify();
      });
      player.addListener('initialization_error', ({ message }) => {
        const msg = message || 'Spotify player could not initialize in this browser.';
        this.sdkError = msg;
        this._readyWaiters.forEach((w) => w.reject(authError(msg)));
        this._notify();
      });
      player.addListener('authentication_error', ({ message }) => {
        const msg = message || 'Spotify authentication failed for the in-browser player. Connect again.';
        this.sdkError = msg;
        this._readyWaiters.forEach((w) => w.reject(authError(msg)));
        this._notify();
      });
      player.addListener('account_error', ({ message }) => {
        const msg = message || 'Spotify Premium is required for in-browser playback. You can still control the Spotify app remotely.';
        this.sdkError = msg;
        this._readyWaiters.forEach((w) => w.reject(authError(msg)));
        this._notify();
      });
      player.addListener('playback_error', ({ message }) => {
        this.playbackError = message || 'Spotify playback error.';
        this._notify();
      });
      try {
        const connected = player.connect();
        if (connected && typeof connected.then === 'function') {
          connected.then((ok) => { if (ok === false) throw authError('Spotify player could not connect.'); }).catch((err) => {
            this.sdkError = err.message || String(err);
            this._readyWaiters.forEach((w) => w.reject(err));
            this._notify();
          });
        }
      } catch (err) {
        this.sdkError = err.message || String(err);
        readyPromise.catch(() => {});
      }
      await readyPromise;
      return player;
    })().catch((err) => {
      this._initializingPlayer = null;
      this.player = null;
      this.sdkError = err.message || String(err);
      this._notify();
      throw err;
    });
    return this._initializingPlayer;
  }

  disconnectPlayer() {
    const wasLocalTarget = Boolean(this.targetDeviceId && this.deviceId && this.targetDeviceId === this.deviceId);
    try { this.player?.disconnect(); } catch (_) { /* ignore */ }
    this.player = null;
    this.playerState = null;
    this.sdkReady = false;
    this.deviceId = '';
    this.usingLocalPlayer = false;
    this.localActive = false;
    this._initializingPlayer = null;
    this._readyWaiters.forEach((w) => w.reject(authError('Spotify player disconnected.')));
    this._readyWaiters = [];
    if (wasLocalTarget) this.targetDeviceId = null;
  }

  async useBrowserPlayer() {
    if (!this.isAuthenticated()) throw authError('Connect Spotify first.');
    await this.initializePlayer();
    if (!this.deviceId) throw authError('Spotify player is not ready yet.');
    try {
      await this.api('/me/player', { method: 'PUT', body: { device_ids: [this.deviceId], play: false } });
    } catch (err) {
      throw err;
    }
    this.targetDeviceId = this.deviceId;
    this.usingLocalPlayer = true;
    this.localActive = Boolean(this.playerState);
    this._notify();
    return this.deviceId;
  }

  useActiveDevice() {
    this.targetDeviceId = null;
    this.usingLocalPlayer = false;
    this.localActive = false;
    this._notify();
  }

  startPolling(intervalMs = 3200) {
    if (!this.isAuthenticated()) return;
    this.stopPolling();
    const tick = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        await this.getPlaybackState();
      } catch (err) {
        this.playbackError = err.message || String(err);
        this._notify();
      }
    };
    this._pollTimer = setInterval(tick, intervalMs);
    tick();
  }

  stopPolling() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    this._pollTimer = 0;
  }

  logout() {
    this.stopPolling();
    this.disconnectPlayer();
    this._writeTokens(null);
    this.playback = null;
    this.devices = [];
    this.playbackError = '';
    this.sdkError = '';
    try { localStorage.removeItem(AUTH_KEY); } catch (_) { /* ignore */ }
    this._notify();
  }
}
