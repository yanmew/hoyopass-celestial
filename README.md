# HoYoPass Celestial

Community fork of [HoYoPass](https://chromewebstore.google.com/) by **zyanpoyo** (MIT), a Chromium extension that runs daily check-ins and redeems codes for Genshin Impact, Honkai: Star Rail, Zenless Zone Zero, Petit Planet and Arknights: Endfield. The original extension was removed from the Chrome Web Store; this fork keeps it alive.

## Changes from upstream 1.3.8

- Telemetry (Google Analytics) permanently disabled.
- Web Store review prompt removed.
- Store `key`/`update_url` removed so it loads as an independent unpacked extension.
- **Petit Planet**: HoYoLAB daily check-in (`act_id e202611201450041`, `x-rpc-signgame: hyg`).
- **Arknights: Endfield**: SKPORT daily check-in using your Gryphline web login (OAuth grant → cred → signed attendance).
- **Petit Planet codes**: redeemed automatically through the official web redemption API (`hyg-sdk-os.hoyoverse.com/common/apicdkey/api/webExchangeCdkey`, `game_biz=hyg_global`, same as planet.hoyoverse.com/redeem); the code list merges hoyo-codes, Crimson Witch and Pocket Tactics.
- **Endfield codes** (in-game only): there is no web redemption, so the extension polls a public code list every 15 minutes, notifies you about new codes, and shows them in the popup — click a code to copy it and mark it as used.
- Login errors retry hourly instead of every 24 h; catch-up also runs on every background wake.
- Reloads itself once if the browser keeps an outdated background worker after an update.
- **Code checker** (1.5.0): paste any text (e.g. an X post) in the popup and the extension highlights the codes it already knows (redeemed, marked, known-but-untried, expired…); a dashed code means the extension does not have it. A collapsible **Redemption history** lists every redeemed/marked code per game.

## Install

No git needed:

1. Download **`hoyopass-celestial-<version>.zip`** from the [latest release](https://github.com/yanmew/hoyopass-celestial/releases/latest).
2. Unzip it to a folder you will keep (the browser loads the extension from there).
3. Open `chrome://extensions` (Chrome, Helium, Brave, Edge…), turn on **Developer mode**.
4. Click **Load unpacked** and pick the unzipped folder.
5. Log in to [HoYoLAB](https://www.hoyolab.com/), the game's redeem page (e.g. [Genshin](https://genshin.hoyoverse.com/en/gift)) and, for Endfield, [SKPORT](https://game.skport.com/endfield/sign-in) in the same browser.

**Updating:** download the new zip, replace the folder contents, then press the reload ↻ button on the extension card (or restart the browser).

## Sources

- Petit Planet check-in values: [torikushiii/hoyolab-auto](https://github.com/torikushiii/hoyolab-auto).
- SKPORT flow: [vermilion10/akef-checkin](https://github.com/vermilion10/akef-checkin), [torikushiii/endfield-auto](https://github.com/torikushiii/endfield-auto).
- Code lists: [hoyo-codes](https://hoyo-codes.seria.moe/), [Crimson Witch](https://www.crimsonwitch.com/codes) and [Pocket Tactics](https://www.pockettactics.com/), merged; any one source failing does not stop the others.

## License

MIT. Original copyright (c) 2026 zyanpoyo is kept in `LICENSE` and `NOTICE`. Unofficial fan tool, not affiliated with HoYoverse / COGNOSPHERE or Hypergryph / Gryphline.
