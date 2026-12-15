import UIKit
import AVFoundation

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // .playback (with the "audio" background mode in Info.plist) lets video sound keep going
        // in the background and on the lock screen, and play with the silent switch on.
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        } catch {
            DebugLog.shared.add("audio session setup failed: \(error.localizedDescription)")
        }
        return true
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default", sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var browser: BrowserViewController?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let initial = connectionOptions.urlContexts.first.flatMap { DeepLink.youtubeURL(from: $0.url) }
        let browser = BrowserViewController(initialURL: initial)
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = browser
        window.makeKeyAndVisible()
        self.window = window
        self.browser = browser
    }

    // Background playback: background.js resumes the video if iOS pauses it as the app leaves the screen.
    func sceneWillResignActive(_ scene: UIScene) { browser?.appStateChanged("resign") }
    func sceneDidEnterBackground(_ scene: UIScene) { browser?.appStateChanged("background") }
    func sceneDidBecomeActive(_ scene: UIScene) { browser?.appStateChanged("active") }

    // betteryt://... links opened while the app is already running.
    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        guard let url = URLContexts.first?.url, let target = DeepLink.youtubeURL(from: url) else { return }
        browser?.open(target)
    }
}

/// Turns betteryt:// links into m.youtube.com URLs.
///   betteryt://watch?v=ID
///   betteryt://https://youtu.be/ID
///   betteryt://open?url=<percent-encoded YouTube link>   (handy from Shortcuts)
enum DeepLink {
    static func youtubeURL(from url: URL) -> URL? {
        guard url.scheme?.lowercased() == "betteryt" else { return nil }

        if let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
           let raw = comps.queryItems?.first(where: { $0.name == "url" })?.value,
           let target = URL(string: raw) {
            return normalize(target)
        }

        var rest = String(url.absoluteString.dropFirst("betteryt:".count))
        while rest.hasPrefix("/") { rest.removeFirst() }
        if rest.range(of: #"^(www\.|m\.)?(youtube\.com|youtu\.be)/"#,
                      options: [.regularExpression, .caseInsensitive]) != nil {
            rest = "https://" + rest
        }
        if rest.lowercased().hasPrefix("http"), let target = URL(string: rest) {
            return normalize(target)
        }
        return URL(string: "https://m.youtube.com/" + rest)
    }

    static func normalize(_ url: URL) -> URL? {
        guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let host = comps.host?.lowercased() else { return nil }
        if host == "youtu.be" {
            let id = comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            var items = comps.queryItems ?? []
            items.insert(URLQueryItem(name: "v", value: id), at: 0)
            comps.path = "/watch"
            comps.queryItems = items
        } else if !(host == "youtube.com" || host.hasSuffix(".youtube.com")) {
            return nil
        }
        comps.scheme = "https"
        comps.host = "m.youtube.com"
        return comps.url
    }
}
