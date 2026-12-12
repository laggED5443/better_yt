# BetterYT

A personal iOS app that plays YouTube (m.youtube.com) without ads.

- **No ads**: requests to ad servers are blocked, ad data is removed from YouTube's responses, and any ad that slips through is skipped.
- **YouTube's own player in fullscreen**: caption language, quality, speed and chapters all keep working, instead of Apple's stripped-down native player taking over.
- **Forced landscape** in fullscreen, even with rotation lock on. Vertical videos stay in portrait.
- Swipe up on the player to go fullscreen, swipe down to exit.

This app is for personal use only and is sideloaded. It is not on the App Store.

## How it's built

There is no Mac involved. GitHub Actions builds an unsigned `.ipa` on a macOS runner, then [Sideloadly](https://sideloadly.io) on Windows signs it with a free Apple ID and installs it on the phone.

```
App/                 Swift: web view shell, rotation, script loader, debug overlay
App/ContentRules.json   network blocklist (ad blocking layer 1)
Scripts/             JavaScript injected into YouTube. Hot-reloaded from GitHub at launch.
  bridge.js          sends console output to the debug overlay
  adblock.js         ad blocking layers 2 + 3
  fullscreen.js      fake fullscreen that keeps YouTube's controls, plus swipe gestures
  version.txt        bump this whenever you change a script
project.yml          XcodeGen spec (the .xcodeproj is generated in CI)
```

## Installing

One-time setup on Windows:
1. Install **iTunes** and **iCloud**, using the versions downloaded from apple.com, not the Microsoft Store versions. Sideloadly needs them.
2. Install **Sideloadly**.

Each install:
1. On GitHub, open **Actions → Build IPA → the latest successful run** and download the **BetterYT-ipa** artifact. Unzip it to get `BetterYT.ipa`.
2. Plug in the iPhone and open Sideloadly. Drop in the `.ipa`, enter your Apple ID and press **Start**.
3. First time only:
   - iPhone **Settings → Privacy & Security → Developer Mode → On** (the phone restarts).
   - **Settings → General → VPN & Device Management →** your Apple ID **→ Trust**.

**Re-sign every 7 days.** Apps signed with a free Apple ID expire after 7 days. Run the same Sideloadly install again; your login and data are kept.

## Debug overlay

**Tap with three fingers** anywhere to open it. It shows:
- logs from the scripts, including which version is loaded and where it came from (`remote` / `cached` / `bundled`)
- **Reload scripts**: fetches the scripts from GitHub again and reloads the page
- **Bundled**: a toggle that ignores GitHub and uses the copy built into the app (use it if a pushed script breaks things)
- **Copy**: copies the log so you can paste it somewhere

## Fixing the ad blocker when YouTube changes

The scripts load from `https://raw.githubusercontent.com/laggED5443/better_yt/main/Scripts/` every time the app launches, so **script fixes don't need a rebuild or reinstall**:

1. Edit `Scripts/adblock.js` (or `fullscreen.js`).
2. Bump the number in `Scripts/version.txt`.
3. Commit and push to `main`.
4. Wait about 5 minutes (GitHub caches raw files), then force-quit and reopen the app. The overlay should show the new version.

Where to look in `adblock.js`:
- **Ads play before or during videos**: YouTube renamed or moved the ad fields. Add the new key names to `AD_KEYS`. The overlay logs `removed N ad entries` whenever pruning works. If you see `ad showing -> fast-forwarding (layer 3)`, layer 2 missed the ad.
- **Ads show in the feed or search results**: add the new `...Renderer` name to `AD_RENDERERS`, and the matching `ytm-...` tag to the CSS list at the bottom.
- **A "turn off your ad blocker" warning**: YouTube detected something. The usual cause is a new hook in the page. Search uBlock Origin's `quick-fixes` / `ubo-quick-fixes` filters for current YouTube workarounds.

Where to look in `fullscreen.js`:
- **Fullscreen opens Apple's player again**: YouTube started calling some other fullscreen method. The overlay logs `[fullscreen] enter ...` when the fake fullscreen takes over. If that line is missing, YouTube used a different method.
- **The video doesn't fill the screen, or the controls look wrong**: adjust the CSS block at the top of the file.

## Opening YouTube links from other apps

Shared youtube.com links open the real YouTube app, which BetterYT can't intercept. Instead, create an iOS **Shortcut**:
- *Receive* URLs from the Share Sheet
- *URL Encode* the Shortcut Input
- *Open URL* `betteryt://open?url=` followed by the encoded text

After that, **Share → (your shortcut)** opens the video in BetterYT. These link formats also work: `betteryt://watch?v=VIDEO_ID` and `betteryt://https://youtu.be/VIDEO_ID`.
