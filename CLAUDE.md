# CLAUDE.md

BetterYT is a personal, sideloaded iOS app that wraps m.youtube.com in a WKWebView. It has three jobs: block ads; keep YouTube's own player and controls in fullscreen (instead of WKWebView handing the video to AVPlayerViewController); force landscape in fullscreen even with rotation lock on. It is not for the App Store, so don't add App Store compliance work.

## Hard constraints
- **There is no Mac.** The user is on Windows + WSL. Swift is compiled **only by GitHub Actions** (`.github/workflows/build.yml`), so Swift changes can't be verified locally. Write Swift conservatively and say plainly that it hasn't been compiled. If a build fails, ask the user for the Actions log.
- **Signing:** CI builds unsigned; CI publishes each build as a GitHub Release with a SideStore source (`tools/make_source.py`), and the user updates from SideStore or, as a fallback, installs with Sideloadly, on a **free Apple ID** (7-day expiry, at most 3 apps, 10 app IDs per week). Avoid extra targets (extensions, widgets): each costs an app ID.
- **Target:** iPhone only, deployment target iOS 17; the user's phone runs iOS 27.
- **Generated files:** `project.yml` is the XcodeGen spec; the `.xcodeproj` and the app icon (`tools/make_icon.py`) are generated in CI. New Swift files go under `App/`.
- **Privacy:** never write the user's email address into any file, commit, or command. The user sets git `user.email` themselves.

## Layout
- `App/BrowserViewController.swift`: WKWebView host (Safari UA for Google sign-in, navigation policy, fullscreen/orientation, theme, debug-overlay gesture, `byt` message handler).
- `App/ScriptLoader.swift`: looks up main's latest commit SHA via the GitHub API and loads `Scripts/` from `raw.githubusercontent.com/laggED5443/better_yt/<sha>/Scripts/` (a fresh URL, so no raw CDN lag); falls back to `/main/` (cached up to 5 min), then the cached copy, then the bundled one.
- `App/DebugOverlay.swift` (log, Reload scripts, Bundled toggle, Send to PC via `App/LogSender.swift` to `tools/log_receiver.py`), `App/AppDelegate.swift` (includes `betteryt://` deep links).
- `README.md`: user-facing install steps and where to look when YouTube changes. Keep it in step with behavior changes.
- `Scripts/`, injected at document start into the main frame, in this order:
  - `bridge.js`: console → native logging (`__bytLog`, `__bytSend`), a `byt-navigate` window event on `pushState`/`replaceState` (the other scripts listen for it plus `popstate`), and system theme sync via the `PREF` cookie plus a reload.
  - `adblock.js`: layer 2 prunes ad data from YouTube's JSON; layer 3 mutes and fast-forwards ads that still play. Also fakes success for ad/tracking requests, shows the wait badge, and runs the watchdog.
  - `background.js`: background playback. Hides page visibility changes from YouTube (our scripts use `__bytHidden()` and the `byt-visibility` window event), adds a PiP button next to the player's settings gear (`.player-settings-icon`, `/watch` only; a PiP started there stays open inside the app but returns to the player once the app comes back from the background), resumes a video paused within 4 s of leaving the foreground. Leaving the app doesn't start PiP by itself (see Pitfalls).
  - `fullscreen.js`: CSS fake fullscreen that keeps YouTube's controls, swipe gestures, Shorts first-frame cover, Home and Subscriptions feed cache and scroll restore.
  - `quality.js`: on a `/watch` or fullscreen video start, picks 1440p/1080p/720p via `setPlaybackQualityRange` from the connection (native `window.__bytNet({type, expensive, constrained})` from `NWPathMonitor`, preset as `__BYT_NET`) and the speed: YouTube's own estimate (`yt-player-bandwidth`, one for all connections), filed per connection type in localStorage `bytSpeed` only when it changes or is newer than the switch to that connection. Resource Timing can't measure it: WebKit hides googlevideo's response sizes. Steps down after two rebuffers of 1 s or more, not below 720p. Skips Shorts.
  - `ContentRules.json`: ad blocking layer 1, the network blocklist. Hot-reloaded with the scripts; if it doesn't compile, the app uses its bundled copy.
  - `version.txt`: shown in the debug overlay.

## Native ↔ JS messages
One handler: `window.webkit.messageHandlers.byt.postMessage({type, ...})` with types `log` {level, msg}, `fullscreen` {fs, landscape}, `orientation` {lock}. Native calls `window.__bytExitFullscreen()` to leave fullscreen, and `window.__bytApp(state)` with `resign`, `background`, `lock` (SpringBoard's `lockcomplete` Darwin notification) or `active` from the scene lifecycle. `window.__bytNet({type, expensive, constrained})` reports the network on every change (`quality.js`). `evaluateJavaScript` runs as a user gesture, which is what allows `webkitSetPresentationMode('picture-in-picture')`.

## Pitfalls already found (details in the code comments)
- A live theme switch isn't possible; it takes a reload.
- Don't add a non-passive `touchmove` listener: every scroll and Shorts swipe then waits on the page's JS.
- Don't skip an ad with one jump to its end: that left the real video stuck.
- Restoring Home scroll past about 34,000 px got the web content process killed (hence the 25,000 px cap).
- Videos with ads start ~4–5 s late whatever we do. If 3–16 s stalls return, set `STRIP_PLAYER_ADS` to false.
- Shorts black flash: on iOS, `requestVideoFrameCallback` fires before the frame is on screen (7–76 ms after `playing` on a revisited Short, with the frame showing ~200–300 ms later). So the cover holds at least `HOLD_MS` = 300 ms after `playing` (normal swipes take 210–330 ms, so 200 risks the flash), and each `<video>` gets its own cover, since two can load at once. Reproduce by swiping back and forth onto the same Short.
- `ytm-bottom-sheet-renderer` is the three-dot menu *button* on every feed card, not a sheet (the sheet is `bottom-sheet-container`). Lifting it above the fullscreen player put the recommended cards' dots over the video.
- Fullscreen "More videos" (swipe up) is a horizontal carousel inside the player, shown when YouTube adds `fullscreen-recs-expanded` to the player background. It lives inside elements our fullscreen CSS hides (the action-bar wrapper `player-fullscreen-controls`, the More videos button wrapper), so those hides are off while `html.byt-more-open` is set. Don't lift the page's own recommended list instead: that's a different, vertical list. Also, the page's list sits in the viewport behind the fullscreen player after scrolling down, so "is the panel open" checks must test what's actually on top (`onTopSomewhere`).
- Watch page top bar: `header.mobile-topbar-header` is transparent at the top of the page and fades in on scroll; its black background (`.mobile-topbar-header-background`) sits behind the page (z-index -1), so content scrolled into the bar showed through it. We keep the bar solid on `/watch` (#0f0f0f dark, white light).
- Shorts swipe timing: YouTube had already fetched the next Short's player data and video, so preloading can't help. It starts the next video only on the carousel's real `transitionend` (it ignores a synthetic one), so the slide is capped at 150 ms via CSS set on `pointerup`. Changing the running slide (Web Animations `playbackRate`) froze it mid-way. The remaining ~200 ms (sometimes ~700 ms) pause after each swipe is YouTube's own main-thread work; our JSON hooks took 0–3 ms of it, and Safari shows the same pause.
- WKWebView never auto-enters PiP from an inline `<video>` (only from Apple's native fullscreen player, which we block), and requesting PiP once the page is hidden is too late. Automatic PiP on `sceneWillResignActive` was tried and removed: it often opened and dropped straight back to inline, leaving PiP on return finished ~1 s late, and YouTube's player leaves fullscreen when PiP starts. By then iOS refuses the rotation back to portrait (`BSActionErrorDomain error 1`), so the app came back with the video mis-sized. Requesting on `background` is worse: WebKit reports PiP but no window appears. Only the PiP button (a real tap in an active app) starts PiP now.
- Rotation requests fail while the app is resigning or in the background, so `fullscreen.js` ignores the page's exit-fullscreen calls while the app is away and re-fires `fullscreenchange` on return.
- Leaving the foreground makes iOS snapshot the app in both appearances, so `prefers-color-scheme` flips for under a second. Theme code must ignore changes while away (`bridge.js` `away()`), or it reloads the page in the background.
- Quality: `setPlaybackQualityRange` on a player that's already playing (a video that starts at once, with no ad hold) only records the choice: the quality menu shows it ticked while the summary line shows the old level still playing. `quality.js` then seeks in place to make it fetch at the new level. Called before the first format loads (during the ~5 s ad hold), it plays at the chosen level from the first frame. There are no stats for nerds on mobile.
- YouTube enforces Trusted Types: assigning a string to `innerHTML` throws. Build elements with `createElement`/`createElementNS`.
- YouTube's `<video>` plays from a `blob:` URL, so a canvas can read its pixels: useful for checking what a video actually drew.

## Workflow rules
- **Commit and push directly to `main`, not to a feature branch.** The app only loads scripts from `main` and CI builds from it, so work on a branch never reaches the phone. No pull requests.
- **Most fixes belong in `Scripts/`.** Script changes are hot-reloaded without a rebuild. **Always bump `Scripts/version.txt` when changing any script.** The user pushes to `main` and relaunches (scripts are fetched by commit SHA, so there's no raw-file cache wait). Native changes trigger a CI build and need an update in SideStore (or a Sideloadly reinstall). CI sets the version to `1.0.<run number>`; SideStore ignores a build whose version isn't higher.
- Keep scripts plain ES2017-ish JS with no build step: an idempotency guard (`window.__bytXxx`), try/catch around risky code, logging through `__bytLog` with a `[name]` prefix.
- Comments explain why, not which version changed what; that history is in git.
- Before every script push, load Node (`. ~/.nvm/nvm.sh`) and run `node --check` on each `.js` file in `Scripts/` (and check that `ContentRules.json` parses); a syntax error silently disables that whole script on the phone.
- Diagnosis happens on the phone: ask the user to open the debug overlay (three-finger tap) and tap **Send to PC**, then read `logs/latest.log` (earlier uploads are `logs/<timestamp>.log`). That needs `tools/log_receiver.py` running in WSL; if `logs/` is missing or stale, ask the user to start it, or fall back to Copy.

## Out of scope for v1 (possible later work)
Automatic captions, SponsorBlock, hiding Shorts, downloads, a share extension.
