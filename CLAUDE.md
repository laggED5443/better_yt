# CLAUDE.md

BetterYT is a personal, sideloaded iOS app that wraps m.youtube.com in a WKWebView. It has three jobs:
1. Block ads.
2. Keep YouTube's own player and controls in fullscreen, instead of letting WKWebView hand the video to Apple's AVPlayerViewController.
3. Force landscape in fullscreen even when the system rotation lock is on.

It is not for the App Store. Don't add App Store compliance work.

## Hard constraints
- **There is no Mac.** The user is on Windows + WSL. Xcode, the simulator and Safari Web Inspector are all unavailable. Swift code is compiled **only by GitHub Actions** (`.github/workflows/build.yml`), so Swift changes can't be verified locally. Write Swift conservatively and say plainly that it hasn't been compiled. If a build fails, ask the user for the Actions log.
- **Signing:** CI builds unsigned (`CODE_SIGNING_ALLOWED=NO`). The user signs and installs with Sideloadly using a **free Apple ID**, which means apps expire after 7 days, at most 3 sideloaded apps, and at most 10 app IDs per week. Avoid extra targets like share extensions or widgets, because each one costs an app ID.
- **Target:** iPhone only, deployment target iOS 17. The user's phone runs iOS 27.
- **Generated files:** `project.yml` is the XcodeGen spec, and the `.xcodeproj` is generated in CI and gitignored. Add new Swift files under `App/`; XcodeGen picks them up automatically. The app icon PNG is generated in CI by `tools/make_icon.py`.
- **Privacy:** never write the user's email address into any file, commit, or command. A privacy hook blocks it. The user sets git `user.email` themselves.

## Layout
- `App/BrowserViewController.swift`: WKWebView host. Covers:
  - Safari user agent, so Google sign-in works inside the web view
  - persistent data store
  - navigation policy (YouTube/Google hosts stay in the app, everything else goes to Safari, `youtube://` app links are blocked)
  - fullscreen and orientation (`requestGeometryUpdate` + `supportedInterfaceOrientations`), status bar and home indicator hiding
  - light/dark theme: native chrome (`chromeColor`: #0f0f0f dark, white light) and the status bar style follow the system; the page follows it through `prefers-color-scheme`. Fullscreen is always black.
  - pull-to-refresh, three-finger tap for the debug overlay
  - the `byt` script message handler
- `App/ScriptLoader.swift`: loads the scripts from `raw.githubusercontent.com/laggED5443/better_yt/main/Scripts/`, falling back to the cached copy (Application Support), then the bundled copy. There is a "use bundled" toggle in UserDefaults.
- `App/DebugOverlay.swift`: `DebugLog` (a 500-line ring buffer) plus the overlay UI.
- `App/AppDelegate.swift`: app and scene delegates, plus `DeepLink` (turns `betteryt://` URLs into m.youtube.com URLs).
- `App/ContentRules.json`: ad blocking layer 1, network blocking via WKContentRuleList.
- `Scripts/` (injected at document start, main frame, `.page` content world, in this order):
  - `bridge.js`: forwards console output and errors to native (YouTube's console is capped at 20 messages/s, objects summarized shallowly). Provides `window.__bytLog` and `window.__bytSend`.
    - Theme (`[theme]`): m.youtube reads `prefers-color-scheme` only at page load, and the server renders the theme stored in the `PREF` cookie (`f6` bit `0x40000000` = dark), which the page updates only after it loads. On a system theme switch the script sets that bit, then reloads (on Home right away; on `/watch`, `/shorts` or in fullscreen once the video stops). A page that loads in the wrong theme gets one more reload (at most once per 20 s). A live switch isn't possible: toggling the `darker-dark-theme` attribute on `<html>` doesn't restyle the page, and no readable stylesheet holds the theme colors.
  - `adblock.js`:
    - Layer 2 prunes ad keys and renderers from `JSON.parse`, `Response.json` and the `ytInitialPlayerResponse` / `ytInitialData` setters. JSON text with none of the ad key names (`AD_TEXT` regex) skips the walk.
    - `STRIP_PLAYER_ADS` (true since v22): strips `adPlacements`/`playerAds`/`adSlots`/`adBreakHeartbeatParams` from the player response, so no ad plays. Finding from v19–v22 measurements: when YouTube schedules ads for a video, the real video starts ~4–5 s after opening no matter what (ads stripped, or played and skipped at 16×). The player's first media request is answered instantly, then nothing for ~4 s; `playVideo()`, `seekTo()` and reloading after the ad didn't shorten it (reloading brought the ads back). Videos without ads start in under a second. v13 once saw 3–16 s stalls with stripping; if those return, set it to false (layer 3 then handles ads, and the player's own data with `playabilityStatus`/`streamingData` is left unpruned).
    - Layer 3 (backup for ads that still play): mutes the ad (`.ad-showing`) and plays it at 16×, then restores rate and mute. Event-driven (video events, 100 ms timer fallback). Ads over 30 s (`AD_STEP_MIN`) are also stepped through the 25/50/75% marks and the last second; shorter ads aren't, since each jump costs ~0.5 s. A single jump straight to the end once left the real video stuck. A frozen ad (time not moving for 1.5 s) gets a gap jump / seek to end / 1 s ahead, then `loadVideoById` once if still frozen 2.5 s later. The ad is covered by a black "Skipping ad…" `::after` on `#movie_player.ad-showing`.
    - Wait badge: while a `/watch` video hasn't started, a pill on the player says "Ad removed" or "Ad skipped · video starts in a few seconds" (`data-byt-wait` attribute + `::after`). No badge means no ad was involved, so a slow start is network/video. Past 8 s it says "still loading, slower than usual" and logs it. The log line `[watch] video playing N ms after opening <id> (player ads stripped: yes/no, ad played: yes/no)` times every open.
    - Ad/tracking URLs (same patterns as ContentRules.json) get a fake success so they never reach the network blocker: `fetch` gets a 204, `sendBeacon` returns true, XHR is pointed at an empty `data:` URL, and `<img>` src is swapped for a blank GIF. Each is logged as `[adnet]`. Most ad pings are `<img>`.
    - Watchdog: on `/watch`, if the main video has no data 6 s after `loadstart`, it calls `playVideo()`; at 12 s it calls `loadVideoById`.
    - Cosmetic CSS hides leftover ad containers.
  - `fullscreen.js`:
    - Shims the Fullscreen API and `HTMLVideoElement.webkitEnterFullscreen` with a CSS fake fullscreen (`.byt-fs`).
    - Posts `{type:'fullscreen', fs, landscape}` to native.
    - Forwards `screen.orientation.lock`.
    - Stretches the player *container* (`#player-container-id`), because m.youtube's controls are a sibling of `#movie_player`.
    - In fullscreen: hides the like/dislike/share/save bar and the "More videos" button (they blocked the seek bar and the exit button), lifts the controls 30px above the home-bar gesture zone, and handles exit-button taps itself (by position).
    - Gestures (a swipe: under 1 s, at least 60 px, mostly vertical, starting on the player; in fullscreen, ignored swipe downs are logged with the reason):
      - Swipe up on the player enters fullscreen (not on `/shorts`, where swipe up means next short; entering there made each new short flash black).
      - In fullscreen, swipe down exits, except when the swipe closes "More videos" or starts on a menu or sheet. "More videos" counts as open only if the panel was actually seen after a swipe up. For 1 s after a swipe-down exit, entering fullscreen is blocked (YouTube's own handler for the same swipe toggled it back on).
      - On `/watch` in portrait, swipe down goes back (`history.back()`). m.youtube has no mini-player, so the video stops. CSS `touch-action: pan-x` on the player (class `html.byt-watch`) keeps the drag from triggering pull-to-refresh. Don't use a non-passive `touchmove` listener for this: it makes every scroll and Shorts swipe wait on the page's JS.
      - On `/shorts`, YouTube hides its thumbnail at `playing`, but iOS draws the first frame ~200 ms later, so the black player background flashed. From `emptied`/`loadstart` the video container gets a `frame0.jpg` cover (`data-byt-cover` + `::after`), removed once a frame is drawn (`requestVideoFrameCallback` / time moving; 1.5 s after `playing` at most). A `<video poster>` didn't help (v32).
      - On `/shorts` (class `html.byt-shorts`), `overscroll-behavior-y: none` stops a pull on the first short from triggering pull-to-refresh.
    - `popstate` exits fullscreen only if the video or path changed; YouTube's menus push history entries too.
    - Home feed section (`[feed]`, at the end of the file): caches the Home feed responses (first page from `ytInitialData` or a `FEwhat_to_watch` browse fetch, later pages by continuation token). Browse request bodies may be binary or gzip, so they're decoded before reading. For 3 s after a back navigation (`popstate`) to Home, it answers YouTube's feed fetch from that cache, then restores the scroll position saved at your last touch on Home, capped at 25,000 px (`MAX_RESTORE_Y`: restoring about 34,000 px got the web content process killed). If Home is empty 4 s later, it reloads the page.
    - Exposes `window.__bytExitFullscreen` and `window.__bytDiagnose`. The log records why each exit happened and what's on top of the key buttons.
  - `version.txt`: shown in the debug overlay.

## Native ↔ JS messages
Everything goes through the single handler `window.webkit.messageHandlers.byt.postMessage({type, ...})`. The types are:
- `log` {level, msg}
- `fullscreen` {fs: bool, landscape: bool}
- `orientation` {lock: string}

Native calls `window.__bytExitFullscreen()` when it needs to leave fullscreen.

## Workflow rules
- **Most fixes belong in `Scripts/`**, because YouTube changes ad delivery and player internals often. Script changes are hot-reloaded: no rebuild or reinstall. **Always bump `Scripts/version.txt` when changing any script.** The user pushes to `main`, waits about 5 minutes for the raw-file cache, and relaunches the app.
- Changes under `Scripts/**` and `**.md` don't trigger a CI build (`paths-ignore`). Native changes do, and the user then has to reinstall with Sideloadly.
- Keep the scripts plain ES2017-ish JavaScript with no build step. Each script starts with an idempotency guard (`window.__bytXxx`), wraps risky code in try/catch, and logs through `__bytLog` with a `[name]` prefix, so problems show up in the overlay.
- Node is installed via nvm (non-interactive shells must load it first: `. ~/.nvm/nvm.sh`). Before every script push, run `node --check` on each file in `Scripts/`; a syntax error silently disables that whole script on the phone.
- Diagnosis happens on the phone: ask the user to open the debug overlay (three-finger tap) and copy the log.

## Out of scope for v1 (possible later work)
Background audio / PiP (first candidate), automatic default quality and captions, SponsorBlock, hiding Shorts, downloads, a share extension.
