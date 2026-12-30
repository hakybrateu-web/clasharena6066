# Deployment

The whole stack is one Node.js process (HTTP + Socket.IO + TikTok connector).
It needs ~100 MB RAM and no database.

## Option A — your own PC / laptop (recommended for streaming)

Best latency and zero cost. The streamer's phone and the PC must reach the server.

1. Install Node.js 22 (the tested runtime).
2. Copy the project ZIP, unzip, then:

```bash
npm ci
npm start
```

The server creates `data/` automatically; no existing state database is needed.

3. Find your PC's LAN IP (e.g. `192.168.1.42`).
4. On the phone (same Wi-Fi): open `http://192.168.1.42:3000/` for the game,
   `http://192.168.1.42:3000/admin/` for the admin panel.

Keep the terminal open while streaming. `Ctrl+C` stops everything cleanly.

### Keep it running (optional)

- Windows: `npx pm2 start server/index.js --name saicic-vucic && npx pm2 save`
- Linux/macOS: `npm i -g pm2 && pm2 start server/index.js && pm2 save`

## Option B — Render or another WebSocket-capable host

Any host that runs `npm start` and supports **WebSocket** works. This repository
includes a `render.yaml` blueprint; availability, sleep behavior, disks, and
pricing vary by region and account. Example for Render:

1. Push this repo to GitHub.
2. Create a *Web Service* → build `npm ci`, start `npm start`.
3. Set env vars: `ADMIN_PIN`, optionally `API_KEY`, `TIKTOK_USERNAME`.
4. Render supports WebSockets and provides a HTTPS URL. Open
   `https://your-app.onrender.com/` on the phone.

Notes:
- Sleep behavior depends on the provider and plan. Reconnect with backoff is
  built in, but verify the wake/reconnect behavior on the actual host.
- `DATA_DIR` must be on persistent storage. A redeploy or ephemeral filesystem
  can erase progression; mount an appropriate volume/disk and set
  `DATA_DIR=/path/to/disk`. Verify the provider's current terms before release.

## Option C — Oracle Cloud / Google Cloud VPS

1. Create a VM (Ubuntu).
2. Install Node.js 22 (`sudo apt install nodejs npm` may be too old; use
   NodeSource or another Node 22 package source).
3. Copy the project, `npm ci`, then run under pm2:

```bash
sudo npm i -g pm2
pm2 start server/index.js --name saicic-vucic
pm2 startup && pm2 save
```

4. Open TCP port 3000 in the cloud firewall/security list.
5. Optional: put nginx with a Let's Encrypt certificate in front and proxy to
   `localhost:3000` **with WebSocket upgrade headers**:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
}
```

## The TikTok signing service

`TikTok-Live-Connector` may support an optional Euler Stream signing API key.
The app does not bundle or guarantee a free signing endpoint. If the connector
requires one, register at <https://www.eulerstream.com>, review its current
pricing/terms, and put the key in `.env`:

```
API_KEY=your-api-key
```

The key is only used server-side and is never sent to browsers.

## Port / firewall summary

| Port | Purpose |
|---|---|
| TCP 3000 (default, `PORT` env) | game page, admin panel, avatars, Socket.IO (websocket + polling) |

One process, one port — nothing else to expose.

## Streaming the game into TikTok LIVE

1. Open the game page on the streaming phone (fullscreen via ⛶).
2. In TikTok's LIVE camera, choose **Mobile gaming / Screen share** and select
   the browser window showing the game.
3. Connect the admin panel (second device or a pop-up browser) so the match
   runs while you stream.

Keep the phone on a charger and enable *Stay awake* in developer options for
long streams.

## Stream view vs admin view

The game page is operator-friendly by default. For clean LIVE capture, append
`?stream=1` to the game URL; this hides DEMO/ADMIN/TIKTOK, NET, and the other
operator controls. The full control panel is always at `/admin/`.

On a successful real TikTok connection, any running demo bots are removed
automatically (an announcement says so). The server also blocks starting demo
and simulator modes while a real connection or active real viewers are present.
This is a simulated-viewer/real-viewer isolation rule, not proof of a live
TikTok connection.

## Android usage (device validation still required)

1. Open the game URL in Chrome, tap ⛶ for fullscreen, then tap once anywhere
   to unlock audio (TAP ZA ZVUK).
2. Keep the phone plugged in; Chrome tab must stay in the foreground.
3. On the same phone (or another device) open `/admin/` to connect TikTok,
   start/pause matches, edit gift mapping, replace portraits and set quality.
4. Stream the screen to TikTok LIVE as usual. The game labels every simulated
   entity `[SIM]` — never claim real viewer activity from the simulator.

The browser tests use headless Chromium and simulated viewers. They do **not**
verify a physical Android device, its touch/thermal behavior, actual TikTok
screen capture, or speaker/headphone output. Test those on the exact phone and
browser before a stream.
