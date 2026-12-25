# BetterYT

A personal iOS app that plays YouTube (m.youtube.com) without ads.

- **No ads**: requests to ad servers are blocked, ad data is removed from YouTube's responses, and any ad that slips through is skipped.
- **YouTube's own player in fullscreen**: caption language, quality, speed and chapters all keep working, instead of Apple's stripped-down native player taking over.
- **Forced landscape** in fullscreen, even with rotation lock on. Vertical videos stay in portrait.
- Swipe up on the player to go fullscreen, swipe down to exit. In fullscreen, a swipe from the top edge opens Notification Center or Control Center (it doesn't exit).
- **Keeps playing when you leave the app**: the sound carries on on the Home Screen and when the phone is locked. For Picture in Picture, tap the PiP button next to the player's settings gear, then leave the app. Leaving the app doesn't start PiP by itself. Video sound also plays with the silent switch on.
- **Picks the video quality** when a video starts: 1440p, 1080p or 720p from the connection and its measured speed. Cellular and Personal Hotspot stop at 1080p, Low Data Mode gets 720p. If it buffers twice (1 s or longer) in the first minute, it steps down one level, but not below 720p. Change it in the player's settings as usual; Shorts are left alone.
- The page runs to the bottom of the screen. YouTube's tab bar floats above the home indicator as a rounded, see-through bar that marks the current page and slides away while you scroll down.
- Home and Subscriptions scroll as one continuous page: the next batch of videos is fetched ahead of time and added before you reach the bottom.

This app is for personal use only and is sideloaded. It is not on the App Store.

## How it's built

There is no Mac involved. GitHub Actions builds an unsigned `.ipa` on a macOS runner and publishes it as a [release](https://github.com/laggED5443/better_yt/releases). [SideStore](https://sidestore.io) on the phone, or [Sideloadly](https://sideloadly.io) on Windows, signs it with a free Apple ID and installs it.

```
App/                    Swift: web view shell, rotation, script loader, debug overlay, deep links
Scripts/                JavaScript injected into YouTube. Hot-reloaded from GitHub at launch.
  bridge.js             sends console output to the debug overlay; keeps the theme in sync with iOS
  adblock.js            ad blocking layers 2 + 3
  fullscreen.js         fake fullscreen that keeps YouTube's controls, swipe gestures, Shorts and feed fixes
  background.js         background playback: audio when away or locked, and the PiP button
  quality.js            picks the video quality from the connection type and speed
  ContentRules.json     network blocklist (ad blocking layer 1)
  version.txt           bump this whenever you change a script
project.yml             XcodeGen spec (the .xcodeproj is generated in CI)
tools/make_icon.py      draws the app icon (run in CI)
tools/make_source.py    writes the SideStore source for each release (run in CI)
tools/log_receiver.py   receives logs from the overlay's Send to PC button (run in WSL)
.github/workflows/      the CI build; script-only and .md changes don't trigger it
```

## Installing with SideStore

SideStore installs updates and renews the 7-day signature on the phone itself. It takes one of the 3 app slots a free Apple ID gets.

1. Install SideStore from the PC with [iloader](https://iloader.app/), following [SideStore's install guide](https://docs.sidestore.io/docs/installation/install). That guide uses LocalDevVPN, which was gone from the App Store in December 2026. If you can't get it, use WireGuard with the config SideStore exports: [steps](https://github.com/SideStore/SideStore/issues/1838#issuecomment-7972938358), which also cover the sign-in settings below. Installing and refreshing need that VPN on, and Wi-Fi.
2. In SideStore, open **Sources**, tap **+** and add:
   ```
   https://github.com/laggED5443/better_yt/releases/latest/download/source.json
   ```
3. Install BetterYT from that source. If a second BetterYT icon appears, SideStore signed it under a different app ID than Sideloadly did: sign in to YouTube in the new one, then delete the old one.

After that, each native change shows up as an update in **My Apps**. Use **Refresh All** there at least once every 7 days.

**Sign-in fails (503, -29004, -45061)**: Apple keeps changing what it accepts from sideloading tools. The same [steps](https://github.com/SideStore/SideStore/issues/1838#issuecomment-7972938358) (from 15 on) worked for others in December 2026, though not for everyone. Sideloadly below doesn't depend on SideStore.

## Installing with Sideloadly

One-time setup on Windows:
1. Install **iTunes** and **iCloud**, using the versions downloaded from apple.com, not the Microsoft Store versions. Sideloadly needs them.
2. Install **Sideloadly**.

Each install:
1. Download [BetterYT.ipa](https://github.com/laggED5443/better_yt/releases/latest/download/BetterYT.ipa) from the latest release.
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
- **Send to PC** (top left): uploads the log over Wi-Fi to `tools/log_receiver.py`, which saves it to `logs/latest.log`. Long-press it to change the PC's address.

### Setting up Send to PC

1. Once, in an **administrator** PowerShell on Windows, let the phone reach port 8765 (WSL uses mirrored networking, so both the Hyper-V firewall and the Windows firewall apply):
   ```powershell
   New-NetFirewallHyperVRule -Name BetterYTLogs -DisplayName "BetterYT log receiver" -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol TCP -LocalPorts 8765
   New-NetFirewallRule -DisplayName "BetterYT log receiver" -Direction Inbound -Protocol TCP -LocalPort 8765 -Action Allow
   ```
2. In WSL, run `python3 tools/log_receiver.py` and leave it running. It prints the address to enter on the phone.
3. To check the phone can reach it, open `http://<that address>:8765/` in Safari. It should say the receiver is running.
4. In the overlay, tap **Send to PC** and enter the address. The first time, iOS asks for local network access: allow it and tap Send again. If the PC's IP changes later, long-press the button to update it.
5. If sending fails with "The Internet connection appears to be offline" even though Local Network access is on, a DNS profile or VPN on the phone is blocking it (an AdGuard DNS profile did). Turn it off while sending.

## Fixing the ad blocker when YouTube changes

The scripts load from GitHub every time the app launches, so **script fixes don't need a rebuild or reinstall**. The app looks up the latest commit on `main` and downloads `Scripts/` at that commit, which skips GitHub's 5-minute cache on raw files.

1. Edit `Scripts/adblock.js` (or `fullscreen.js`).
2. Bump the number in `Scripts/version.txt`.
3. Commit and push to `main`.
4. Force-quit and reopen the app. The overlay should show the new version and `fetching scripts at <commit>`. If it still shows the old version, wait a minute and reopen it again (the commit lookup can be up to a minute behind). If the log says `main (may be up to 5 min stale)`, the commit lookup failed and the app fell back to the cached path.

Where to look in `adblock.js`:
- **Ads play before or during videos**: YouTube renamed or moved the ad fields. Add the new key names to `AD_KEYS`. The overlay logs `removed N ad entries` whenever pruning works. If you see `ad showing -> fast-forwarding (layer 3)`, layer 2 missed the ad.
- **Ads show in the feed or search results**: add the new `...Renderer` name to `AD_RENDERERS`, and the matching `ytm-...` tag to the CSS list at the bottom.
- **A "turn off your ad blocker" warning**: YouTube detected something. The usual cause is a new hook in the page. Search uBlock Origin's `quick-fixes` / `ubo-quick-fixes` filters for current YouTube workarounds.

Where to look in `fullscreen.js`:
- **Fullscreen opens Apple's player again**: YouTube started calling some other fullscreen method. The overlay logs `[fullscreen] enter ...` when the fake fullscreen takes over. If that line is missing, YouTube used a different method.
- **The video doesn't fill the screen, or the controls look wrong**: adjust the CSS block at the top of the file.
- **The tab bar is flat again, a strip shows under it, or no tab is marked**: YouTube renamed `ytm-pivot-bar-renderer` or its items. The overlay logs `tab bar items: ...` once per page load; update the "Floating tab bar" CSS and `TABS` to match.
- **Home or Subscriptions pauses at the bottom to load more again**: the overlay logs `[feed] Home: load more Npx above the bottom, from prefetch` (or `from network`). A small N means the early trigger stopped working: YouTube renamed `ytm-continuation-item-renderer`. `from network` on every page means the prefetch guessed the wrong token: check `nextToken`.
- **The next Short slides in slowly again**: YouTube renamed the carousel `ytShortsCarouselCarouselItems`. Update `CAROUSEL` in the "shorter slide" section.

Where to look in `background.js`:
- **The PiP button is missing**: the overlay logs `PiP button: no settings button to sit next to`, meaning YouTube renamed `.player-settings-icon`. Update `ensurePipButton`.
- **The video stops when you leave the app or lock the phone**: the overlay logs `app state: resign / background / lock / active` from the app and `[background] ...` lines from the script. `paused N ms after ..., resuming` followed by `resume attempt ... refused` means iOS paused it and won't let the page restart it. `no video playing` means no playing video was found when the app left the screen.

Where to look in `quality.js` (thresholds and caps are constants at the top):
- **The quality isn't set**: each video logs `[quality] <id>: 1080p (wanted 1080p: wifi, 24 Mbps (3 min old); offered ...)`, then `playing at 1080p` once it plays. No such line means the player's API (`getAvailableQualityLevels`, `setPlaybackQualityRange`) changed. `player is on 720p, not 1080p` means YouTube ignored the request.
- **It picks too low or too high**: the speed is YouTube's own estimate, filed per connection; `speed on wifi: N Mbps` lines show each new value. `no speed for cellular yet` means YouTube hasn't measured that connection since we got on it (the default is then used). `network: unknown` means the app didn't report the connection (an older build).

## Opening YouTube links from other apps

Shared youtube.com links open the real YouTube app, which BetterYT can't intercept. Instead, create an iOS **Shortcut**:
- *Receive* URLs from the Share Sheet
- *URL Encode* the Shortcut Input
- *Open URL* `betteryt://open?url=` followed by the encoded text

After that, **Share → (your shortcut)** opens the video in BetterYT. These link formats also work: `betteryt://watch?v=VIDEO_ID` and `betteryt://https://youtu.be/VIDEO_ID`.
