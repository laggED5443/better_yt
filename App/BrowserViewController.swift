import UIKit
import WebKit
import Network

/// Hosts m.youtube.com in a WKWebView, injects the scripts from Scripts/, and
/// owns everything native: orientation, status bar, gestures, navigation policy.
final class BrowserViewController: UIViewController {
    static let home = URL(string: "https://m.youtube.com/")!

    // Real iPhone Safari user agent. Safari on iOS 26+ freezes the OS token at 18_6.
    // Looking like Safari keeps Google sign-in from rejecting the embedded web view.
    static let userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1"

    /// Matches m.youtube's page background (#0f0f0f in dark theme, white in light), so the
    /// status-bar strip and overscroll areas blend with the page. Follows the system theme.
    static let chromeColor = UIColor { traits in
        traits.userInterfaceStyle == .dark ? UIColor(red: 15/255, green: 15/255, blue: 15/255, alpha: 1) : .white
    }

    private var webView: WKWebView!
    private let loader = ScriptLoader()
    private let refresh = UIRefreshControl()
    private var pendingURL: URL?
    private var ready = false

    private var isFullscreen = false
    private var landscapeFullscreen = false
    private var normalConstraints: [NSLayoutConstraint] = []
    private var fullscreenConstraints: [NSLayoutConstraint] = []

    private let pathMonitor = NWPathMonitor()
    private var netInfo = "null" // JS object literal for quality.js, from describeNetwork

    init(initialURL: URL?) {
        pendingURL = initialURL
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    // MARK: - Setup

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.chromeColor

        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsPictureInPictureMediaPlayback = true
        config.websiteDataStore = .default() // persistent cookies -> stay signed in
        config.userContentController.add(WeakScriptHandler(self), contentWorld: .page, name: "byt")

        webView = WKWebView(frame: .zero, configuration: config)
        webView.customUserAgent = Self.userAgent
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        // Transparent until the first page has drawn, so launch shows chromeColor instead of a
        // white flash. didFinish makes it opaque: WebKit colours the scroll indicator only for
        // an opaque web view (a transparent one always gets the black indicator, unreadable on
        // the dark theme); opaque, it picks white over a dark page background.
        webView.isOpaque = false
        webView.backgroundColor = Self.chromeColor
        webView.scrollView.backgroundColor = Self.chromeColor
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.isInspectable = true
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)

        let safe = view.safeAreaLayoutGuide
        // The page runs under the home indicator: the scripts float YouTube's tab bar above it
        // (using the inset passed in as --byt-safe-bottom), so there's no empty strip below the bar.
        normalConstraints = [
            webView.topAnchor.constraint(equalTo: safe.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
        ]
        fullscreenConstraints = [
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ]
        NSLayoutConstraint.activate(normalConstraints)

        refresh.tintColor = .secondaryLabel
        refresh.addTarget(self, action: #selector(pullToRefresh), for: .valueChanged)
        webView.scrollView.refreshControl = refresh

        let debugTap = UITapGestureRecognizer(target: self, action: #selector(showDebug))
        debugTap.numberOfTouchesRequired = 3
        debugTap.cancelsTouchesInView = false
        debugTap.delegate = self
        webView.addGestureRecognizer(debugTap)

        observeScreenLock()
        startNetworkMonitor()
        Task { await start() }
    }

    private func start() async {
        let scripts = await loader.load()
        await installContentRules(scripts.rules)
        install(scripts)
        ready = true
        webView.load(URLRequest(url: pendingURL ?? Self.home))
        pendingURL = nil
    }

    func open(_ url: URL) {
        guard ready else { pendingURL = url; return }
        exitFullscreenFromNative()
        webView.load(URLRequest(url: url))
    }

    /// Layer 1 of ad blocking: network requests to ad endpoints are refused.
    /// The list is hot-reloaded with the scripts; one that doesn't compile falls back to the
    /// bundled copy, so a bad push can't switch this layer off.
    private func installContentRules(_ json: String) async {
        var list = await compileContentRules(json)
        if list == nil {
            DebugLog.shared.add("using bundled content rules")
            list = await compileContentRules(loader.loadBundled().rules)
        }
        guard let list else { return }
        let ucc = webView.configuration.userContentController
        ucc.removeAllContentRuleLists()
        ucc.add(list)
        DebugLog.shared.add("content rules installed")
    }

    private func compileContentRules(_ json: String) async -> WKContentRuleList? {
        await withCheckedContinuation { cont in
            WKContentRuleListStore.default().compileContentRuleList(
                forIdentifier: "byt-rules", encodedContentRuleList: json
            ) { list, error in
                if let error { DebugLog.shared.add("content rules failed: \(error.localizedDescription)") }
                cont.resume(returning: list)
            }
        }
    }

    private func install(_ scripts: LoadedScripts) {
        let ucc = webView.configuration.userContentController
        ucc.removeAllUserScripts()
        let label = "\(scripts.version) (\(scripts.source))"
        let header = "window.__BYT_VERSION = \(jsLiteral(label));\n"
            + "window.__BYT_SAFE_BOTTOM = \(safeBottom);\n"
            + "window.__BYT_NET = \(netInfo);\n"
        let sources = [header + scripts.bridge, scripts.adblock, scripts.fullscreen, scripts.background, scripts.quality]
        for source in sources where !source.isEmpty {
            ucc.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart,
                                           forMainFrameOnly: true, in: .page))
        }
        DebugLog.shared.add("scripts installed: version \(label)")
    }

    /// Height of the home-indicator area, which the page now extends under.
    private var safeBottom: Int {
        Int((view.window?.safeAreaInsets.bottom ?? view.safeAreaInsets.bottom).rounded())
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        pushSafeBottom()
    }

    private func pushSafeBottom() {
        guard webView != nil else { return }
        webView.evaluateJavaScript("window.__bytSetSafeBottom && window.__bytSetSafeBottom(\(safeBottom))",
                                   completionHandler: nil)
    }

    private func reloadScripts() {
        Task {
            let scripts = await loader.load()
            await installContentRules(scripts.rules)
            install(scripts)
            webView.reload()
        }
    }

    private func jsLiteral(_ s: String) -> String {
        guard let data = try? JSONEncoder().encode(s), let str = String(data: data, encoding: .utf8) else { return "\"\"" }
        return str
    }

    // MARK: - Network (quality.js picks the video quality from it)

    private func startNetworkMonitor() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let info = describeNetwork(path)
            DispatchQueue.main.async { self?.networkChanged(info) }
        }
        pathMonitor.start(queue: DispatchQueue(label: "byt.network"))
    }

    private func networkChanged(_ info: String) {
        guard info != netInfo else { return }
        netInfo = info
        DebugLog.shared.add("network: \(info)")
        pushNetwork()
    }

    private func pushNetwork() {
        guard ready, webView != nil else { return }
        webView.evaluateJavaScript("window.__bytNet && window.__bytNet(\(netInfo))", completionHandler: nil)
    }

    // MARK: - Background playback

    /// Tells background.js where the app is: "resign", "background", "lock" or "active".
    func appStateChanged(_ state: String) {
        guard ready, webView != nil else { return }
        DebugLog.shared.add("app state: \(state)")
        webView.evaluateJavaScript("window.__bytApp && window.__bytApp(\(jsLiteral(state)))", completionHandler: nil)
    }

    /// iOS sends no public "screen locked" event; SpringBoard's Darwin notification is the
    /// usual stand-in. If it stops arriving, background.js still has "background".
    private func observeScreenLock() {
        let observer = Unmanaged.passUnretained(self).toOpaque()
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDarwinNotifyCenter(), observer,
            { _, observer, _, _, _ in
                guard let observer else { return }
                let vc = Unmanaged<BrowserViewController>.fromOpaque(observer).takeUnretainedValue()
                DispatchQueue.main.async { vc.appStateChanged("lock") }
            },
            "com.apple.springboard.lockcomplete" as CFString, nil, .deliverImmediately)
    }

    // MARK: - Fullscreen & orientation

    private func setFullscreen(_ on: Bool, landscape: Bool) {
        let wantLandscape = on && landscape
        guard on != isFullscreen || wantLandscape != landscapeFullscreen else { return }
        isFullscreen = on
        landscapeFullscreen = wantLandscape

        NSLayoutConstraint.deactivate(on ? normalConstraints : fullscreenConstraints)
        NSLayoutConstraint.activate(on ? fullscreenConstraints : normalConstraints)
        webView.scrollView.refreshControl = on ? nil : refresh
        webView.allowsBackForwardNavigationGestures = !on
        view.backgroundColor = on ? .black : Self.chromeColor

        setNeedsStatusBarAppearanceUpdate()
        setNeedsUpdateOfHomeIndicatorAutoHidden()
        setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
        applyOrientation()
        DebugLog.shared.add("fullscreen=\(on) landscape=\(wantLandscape)")
    }

    /// Programmatic rotation works even with the system rotation lock on.
    private func applyOrientation() {
        setNeedsUpdateOfSupportedInterfaceOrientations()
        guard let scene = view.window?.windowScene else { return }
        let mask: UIInterfaceOrientationMask = landscapeFullscreen ? .landscapeRight : .portrait
        scene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) { error in
            DebugLog.shared.add("rotation request failed: \(error.localizedDescription)")
        }
    }

    private func exitFullscreenFromNative() {
        guard isFullscreen else { return }
        webView.evaluateJavaScript("window.__bytExitFullscreen && window.__bytExitFullscreen()",
                                   in: nil, in: .page, completionHandler: nil)
        setFullscreen(false, landscape: false)
    }

    override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
        landscapeFullscreen ? .landscape : .portrait
    }
    override var prefersStatusBarHidden: Bool { isFullscreen }
    override var prefersHomeIndicatorAutoHidden: Bool { isFullscreen }
    // Only the bottom edge (keeps the seek bar clear of the home gesture). Deferring the top
    // made a swipe from the top corners reach the page, which exited fullscreen instead of
    // opening Notification Center / Control Center.
    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { isFullscreen ? .bottom : [] }
    override var preferredStatusBarStyle: UIStatusBarStyle { .default } // dark text in light mode, light in dark

    // MARK: - Actions

    @objc private func pullToRefresh() {
        webView.reload()
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            self?.refresh.endRefreshing()
        }
    }

    @objc private func showDebug() {
        guard presentedViewController == nil else { return }
        let overlay = DebugOverlayViewController()
        overlay.onReload = { [weak self] in self?.reloadScripts() }
        present(UINavigationController(rootViewController: overlay), animated: true)
    }
}

// MARK: - Messages from the injected scripts

extension BrowserViewController: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "log":
            let level = body["level"] as? String ?? "log"
            DebugLog.shared.add("[\(level)] \(body["msg"] as? String ?? "")")
        case "fullscreen":
            setFullscreen(body["fs"] as? Bool ?? false, landscape: body["landscape"] as? Bool ?? true)
        case "orientation":
            let lock = (body["lock"] as? String ?? "").lowercased()
            DebugLog.shared.add("page requested orientation: \(lock)")
            if isFullscreen, lock.contains("landscape") || lock.contains("portrait") {
                setFullscreen(true, landscape: lock.contains("landscape"))
            }
        default:
            break
        }
    }
}

// MARK: - Navigation

extension BrowserViewController: WKNavigationDelegate, WKUIDelegate {
    private static let allowedHostSuffixes = [
        "youtube.com", "youtu.be", "youtube-nocookie.com", "ytimg.com", "googlevideo.com", "ggpht.com",
        "google.com", "gstatic.com", "googleusercontent.com", "googleapis.com",
    ]

    private static func isAllowed(_ host: String) -> Bool {
        let h = host.lowercased()
        if h.hasPrefix("accounts.google.") { return true }
        return allowedHostSuffixes.contains { h == $0 || h.hasSuffix("." + $0) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else {
            decisionHandler(.allow); return
        }
        if ["about", "blob", "data", "javascript"].contains(scheme) {
            decisionHandler(.allow); return
        }
        // "Open in the YouTube app" links: never leave BetterYT.
        if scheme.hasPrefix("youtube") || scheme.hasPrefix("vnd.youtube") || scheme == "intent" {
            decisionHandler(.cancel); return
        }
        if scheme == "http" || scheme == "https" {
            let topLevel = navigationAction.targetFrame?.isMainFrame ?? true
            if !topLevel || Self.isAllowed(url.host ?? "") {
                decisionHandler(.allow); return
            }
        }
        // External sites, mailto:, other apps -> hand to iOS (Safari etc.).
        UIApplication.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if isFullscreen { setFullscreen(false, landscape: false) }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        refresh.endRefreshing()
        if !webView.isOpaque {
            webView.isOpaque = true
            DebugLog.shared.add("web view opaque (scroll indicator follows page background)")
        }
        // The scripts may have been installed before the view was in a window (inset 0 then).
        pushSafeBottom()
        // ...and before the first network report arrived.
        pushNetwork()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        refresh.endRefreshing()
        DebugLog.shared.add("navigation failed: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        refresh.endRefreshing()
        DebugLog.shared.add("load failed: \(error.localizedDescription)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        DebugLog.shared.add("web content process terminated, reloading")
        setFullscreen(false, landscape: false)
        webView.isOpaque = false // no white flash while the page redraws
        webView.reload()
    }

    // target=_blank / window.open -> load in the same view.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.targetFrame == nil { webView.load(navigationAction.request) }
        return nil
    }
}

extension BrowserViewController: UIGestureRecognizerDelegate {
    func gestureRecognizer(_ g: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}

/// The current network as a JS object literal: type is wifi, cellular, wired, other or none;
/// expensive is true on cellular and on a Personal Hotspot; constrained is Low Data Mode.
/// A free function, so the monitor's background queue can call it.
private func describeNetwork(_ path: NWPath) -> String {
    let type: String
    if path.status != .satisfied { type = "none" }
    else if path.usesInterfaceType(.wifi) { type = "wifi" }
    else if path.usesInterfaceType(.cellular) { type = "cellular" }
    else if path.usesInterfaceType(.wiredEthernet) { type = "wired" }
    else { type = "other" }
    return "{type: \"\(type)\", expensive: \(path.isExpensive), constrained: \(path.isConstrained)}"
}

/// Avoids the retain cycle WKUserContentController creates with its handlers.
final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}
