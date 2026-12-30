# TikTok LIVE konekcija — podešavanje i rešavanje problema

Igra koristi `tiktok-live-connector` **na serveru** (Node.js proces). Browser samo
prikazuje arenu, pa **server mora da ima slobodan pristup internetu** ka:

- `https://www.tiktok.com/` (pronalaženje Room ID iz username-a)
- `https://webcast.tiktok.com/` (LIVE soba, poruke, lajkovi, pokloni)
- `https://eulerstream.com/` / `https://api.eulerstream.com/` — opcionalno,
  ako konektor ili operatorov nalog zahteva potpisivanje

Ako server ne može da dopre do ova tri domena, u igri se prikazuje:
**„Server ne može da priđe TikTok servisima (firewall/VPN/internet).“**

⚠️ **Arena LIVE preview (sandbox) ima ograničen izlazni internet.** Pokušaj
konekcije 2026-12-30 prekineo se tokom TLS handshake-a (`ECONNRESET` klase
greške) pri dobijanju Room ID-a. To nije dokaz da je TikTok LIVE konekcija
radna; za stvarnu proveru pokreni server na hostu sa nesmetanim izlazom.

## Profilne slike gledalaca

Server preuzima samo HTTPS slike sa proverenih TikTok/ByteDance CDN domena.
Ne postoji proizvoljni server-side URL proxy: browser ne šalje arbitrarni URL
serveru, a originalni CDN link se ne preuzima drugi put u Phaser-u. Slika se
asinkrono smanjuje na **128×128 WebP**, čuva u `data/avatars/` i servira preko
isti-origin `/avatars/` putanje. Isti URL se deli u browseru, a istovremeno
server-side preuzimanje je ograničeno na četiri; neuspeli/spori linkovi koriste initials i
timski okvir dok se pokušaj ponavlja.

Za stvarnu proveru na operatorovom hostu otvori igru na telefonu i proveri da
svaki različiti LIVE gledalac ima sopstveno ime i stvarnu fotografiju u areni,
leaderboardu, informacijama igrača, KO i gift obaveštenjima. Proveri i promenu
tima, respawn, reconnect i fallback za neispravnu ili isteklu sliku. Mocked CDN
testovi i SIM igrači ne dokazuju tu stvarnu TikTok proveru.

---

## Opcija 1 — Render.com (proveri aktuelne uslove i cenu)

1. Pushuj ovaj repozitorijum na svoj GitHub (već je na `hakybrateu-web/Clasharena`).
2. Otvori <https://dashboard.render.com/> → **New + → Web Service** → poveži repo.
   `render.yaml` u korenu već podešava sve (`npm ci`, `npm start`, port), a u repou
   postoji i `Dockerfile` ako Render u dashboardu izabere **Docker** kao environment
   (tada sam koristi `Dockerfile` i `PORT` promenljivu koju Render dodeljuje).
3. Po želji dodaj env promenljive:
   - `ADMIN_PIN` — PIN za `/admin/` (podrazumevano `1234`)
   - `TIKTOK_USERNAME` — tvoj TikTok username (bez `@`), auto-konekcija pri startu
   - `API_KEY` — opcionalan ključ sa <https://www.eulerstream.com>; proveri
     aktuelne uslove i cenu pre korišćenja
4. Sačekaj da se servis pokrene (2–3 min), otvori `https://tvoj-servis.onrender.com/`.
5. Ukucaj TikTok username u polje **KONEKCIJA** (bez `@`).
6. Pokreni LIVE na TikTok-u i prati status; ako kanal nije LIVE, server proverava
   ponovo svakih 15 sekundi.

> Sleep/persistent-disk behavior depends on the selected Render plan and region.
> Verify that `data/` is persistent if progression must survive redeploys.

## Opcija 2 — sopstveni PC / laptop (najbolji latency za strim)

```bash
npm ci
npm start
```

Otvori `http://localhost:3000/` na telefonu/PC-ju koji koristiš za strim i ukucaj
username. Ako si na istom Wi-Fi-ju, telefon može otvoriti `http://<IP-tvog-PC-a>:3000/`.

## Opcija 3 — sopstveni VPS

```bash
npm ci
npm start
```

ili pod pm2: `pm2 start server/index.js --name clasharena`.

---

## Dijagnostika

U igri klikni **🎯 ADMIN** → **🩺 DIJAGNOSTIKA**, ili direktno:

```bash
node -e "import('./server/tiktok.js').then(async ({TikTokManager})=>console.log(await new TikTokManager().diagnose()))"
```

Ispod statusa, kartica **TOK DOGAĐAJA** pokazuje raw WebSocket poruke,
dekodirane poruke, viewer/join događaje, kreirane igrače, duplikate,
ignorisane događaje, realne timove i Browser Socket.IO status. Ako piše
`connected` ali su raw/decoded brojači nula, veza nije dokaz da gledaoci
dolaze; proveri TLS/room-ID grešku. `roomUser` contributor zapisi nisu
automatski snapshot postojećih gledaoca.

| Rezultat | Uzrok / rešenje |
|---|---|
| `tiktok.com` ❌ `ECONNRESET` | Server/hosting blokira TikTok (Arena sandbox, firewall, VPN) — prebaci server na Render/PC/VPS |
| `eulerstream.com` ❌ | Optional signing endpoint is unreachable; check the network and whether your connector configuration requires a key |
| Sve ✅, ali piše „kanal nije LIVE“ | Kanal zaista nije LIVE ili pogrešan username; server proverava svakih 15s |
| Sve ✅, `SignError` / `403` | Proveri aktuelne uslove Euler Stream-a i, ako je potrebno, dodaj `API_KEY=` u `.env` i restartuj |

## Provera da li je mreža uopšte PROBLEM

`diagnose()` proverava samo HTTP reachability. Zeleni rezultat **ne garantuje**
uspešnu TikTok WebSocket konekciju, ispravne payload-e ni stvarne događaje.
Za završnu proveru pokreni MANUAL LIVE test iz `docs/TESTING.md` na operatorovom
hostu; mocked tests i simulator nisu zamena za taj test.
