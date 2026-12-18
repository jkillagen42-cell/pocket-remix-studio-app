# Pocket Remix Studio — public PWA

This repository contains **only the static Progressive Web App** for Pocket Remix Studio. It is hosted for free with GitHub Pages and works independently of any development workspace or temporary preview.

## Install on iPhone 11 — free

**Permanent HTTPS link:** <https://jkillagen42-cell.github.io/pocket-remix-studio-app/>

1. Open the link in **Safari** on the iPhone.
2. Tap **Share → Add to Home Screen → Add**.
3. Launch **Pocket Remix** from the Home Screen and tap **Launch Studio** once.
4. The original synthesized demo loads. Import your own audio from **Music**, or record and export WAV in **Sessions**.

After the first load, the `pocket-remix-v11` service worker caches the whole app shell. The Home Screen app then works offline for the demo, Instant stem split, mixing, FX, loops, recording, WAV export, Offline Library and saved sessions.

No account, subscription, paid API, cloud processing or Apple Developer Program membership is needed. Spotify playback is optional and uses your own free Client ID (Premium for streaming). Neural stems are optional and use the open-source Demucs server on your own PC, not in the cloud.

## Hosting

GitHub Pages serves this repository straight from `main` (branch deployment, folder `/`, static build via `.nojekyll`); there is no build step or server. This repository is updated from a private development repository, which copies only the files needed for the PWA here.

## What is here

`index.html`, `css/app.css`, `js/` client modules, `icons/`, `manifest.webmanifest` and `sw.js`. No credentials, private docs, tests, server code or personal information are included.

Privacy: audio you import stays in your browser (IndexedDB/localStorage). The optional PC server receives audio only when you connect it yourself. Spotify tokens stay in your browser.
