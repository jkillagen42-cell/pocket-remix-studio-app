/**
 * Bridge to the optional Electron desktop shell. In a normal browser/PWA every
 * function degrades cleanly and reports that desktop-only actions need the app.
 */
const api = typeof window !== 'undefined' ? window.prsDesktop : null;

export async function getDesktopInfo() {
  if (api?.getInfo) {
    try { return await api.getInfo(); } catch (_) { /* fall through to static info */ }
  }
  return api?.info || {
    desktop: false,
    platform: (typeof navigator !== 'undefined' ? navigator.platform : 'browser') || 'browser',
    appVersion: '2.0.0',
    versions: {}
  };
}

export function isDesktop() { return Boolean(api?.isDesktop); }

export async function desktopServerStatus() {
  if (api?.getServerStatus) {
    try { return await api.getServerStatus(); } catch (err) { return { running: false, error: err?.message || String(err) }; }
  }
  return { running: false, desktop: false, error: 'Desktop controls are available in the Pocket Remix Studio desktop app.' };
}

export async function desktopStartServer() {
  if (!api?.startServer) return { ok: false, error: 'Start the optional local server from the desktop app, or connect to a Tailscale/Cloudflare server URL on this device.' };
  try { return await api.startServer(); } catch (err) { return { ok: false, error: err?.message || String(err) }; }
}

export async function desktopStopServer() {
  if (!api?.stopServer) return { ok: false, error: 'Desktop controls are available in the desktop app.' };
  try { return await api.stopServer(); } catch (err) { return { ok: false, error: err?.message || String(err) }; }
}

export async function desktopInstallServer() {
  if (!api?.installServer) return { ok: false, error: 'One-click neural server setup is available in the desktop app. On the PWA use server/install_windows.ps1 or install_linux.sh.' };
  try { return await api.installServer(); } catch (err) { return { ok: false, error: err?.message || String(err) }; }
}

export async function desktopOpenServerFolder() {
  if (!api?.openServerFolder) return { ok: false, error: 'Desktop controls are available in the desktop app.' };
  try { return await api.openServerFolder(); } catch (err) { return { ok: false, error: err?.message || String(err) }; }
}

export async function desktopOpenAudioSettings() {
  if (!api?.openAudioSettings) return { ok: false, error: 'Open Windows Sound settings (Voicemeeter routing) or Linux PipeWire/PulseAudio/ALSA settings; the app follows your default audio device.' };
  try { return await api.openAudioSettings(); } catch (err) { return { ok: false, error: err?.message || String(err) }; }
}

export async function desktopOpenExternal(url) {
  if (api?.openExternal) {
    try { return await api.openExternal(url); } catch (err) { return { ok: false, error: err?.message || String(err) }; }
  }
  if (typeof window !== 'undefined') {
    try { window.open(url, '_blank', 'noopener,noreferrer'); return { ok: true }; } catch (err) { return { ok: false, error: err?.message || String(err) }; }
  }
  return { ok: false, error: 'No browser is available.' };
}

export async function desktopToggleFullscreen() {
  if (api?.toggleFullscreen) {
    try { return await api.toggleFullscreen(); } catch (err) { return { ok: false, error: err?.message || String(err) }; }
  }
  if (typeof document !== 'undefined' && document.fullscreenElement) {
    try { await document.exitFullscreen(); return { ok: true, fullscreen: false }; } catch (err) { return { ok: false, error: err?.message || String(err) }; }
  } else if (typeof document !== 'undefined' && document.documentElement.requestFullscreen) {
    try { await document.documentElement.requestFullscreen(); return { ok: true, fullscreen: true }; } catch (err) { return { ok: false, error: err?.message || String(err) }; }
  }
  return { ok: false, error: 'Fullscreen is not available here.' };
}

export function desktopOnServerLog(handler) {
  if (!api?.onServerLog) return () => {};
  try { return api.onServerLog(handler); } catch (_) { return () => {}; }
}

export function desktopOnServerStatus(handler) {
  if (!api?.onServerStatus) return () => {};
  try { return api.onServerStatus(handler); } catch (_) { return () => {}; }
}

export function desktopOnSetupOutput(handler) {
  if (!api?.onSetupOutput) return () => {};
  try { return api.onSetupOutput(handler); } catch (_) { return () => {}; }
}

export async function listAudioOutputs() {
  const outputs = [];
  try {
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.enumerateDevices) {
      const devices = await navigator.mediaDevices.enumerateDevices();
      for (const d of devices) {
        if (d.kind === 'audiooutput') {
          outputs.push({ id: d.deviceId, label: d.label || `Audio output ${outputs.length + 1}`, isDefault: d.deviceId === 'default' });
        }
      }
    }
  } catch (_) { /* permission/API unavailable */ }
  return outputs;
}
