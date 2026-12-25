import Foundation

struct LoadedScripts {
    let bridge: String
    let adblock: String
    let fullscreen: String
    let background: String
    let quality: String
    let rules: String // ContentRules.json, the network blocklist
    let version: String
    let source: String // "remote", "cached" or "bundled"
}

/// Resolves the injected scripts: live from GitHub -> last cached copy -> copy bundled in the app.
/// Fixing a script = edit Scripts/*.js, bump Scripts/version.txt, push, relaunch the app.
///
/// raw.githubusercontent.com caches each path for ~5 minutes (query strings don't bust it), so
/// `/main/Scripts/...` lags behind a push. We ask the GitHub API for main's current commit SHA and
/// fetch `/<sha>/Scripts/...` instead: a URL nobody has requested yet, so it is never stale.
/// If the API call fails (offline, rate limit of 60/hour), we fall back to `/main/`.
final class ScriptLoader {
    private static let rawRoot = "https://raw.githubusercontent.com/laggED5443/better_yt/"
    private static let latestCommitURL = URL(string: "https://api.github.com/repos/laggED5443/better_yt/commits/main")!
    private static let files = ["bridge.js", "adblock.js", "fullscreen.js", "background.js", "quality.js", "ContentRules.json", "version.txt"]
    private static let bundledKey = "useBundledScripts"

    static var useBundled: Bool {
        get { UserDefaults.standard.bool(forKey: bundledKey) }
        set { UserDefaults.standard.set(newValue, forKey: bundledKey) }
    }

    private let cacheDir: URL = {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Scripts", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    private let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 3
        config.timeoutIntervalForResource = 5
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: config)
    }()

    func load() async -> LoadedScripts {
        if Self.useBundled {
            DebugLog.shared.add("using bundled scripts (toggle is on)")
            return loadBundled()
        }
        if let remote = await fetchRemote() {
            save(remote)
            return make(remote, source: "remote")
        }
        if let cached = readAll({ try? String(contentsOf: self.cacheDir.appendingPathComponent($0), encoding: .utf8) }) {
            return make(cached, source: "cached")
        }
        return loadBundled()
    }

    func loadBundled() -> LoadedScripts {
        let files = readAll { name in
            let url = (name as NSString)
            guard let path = Bundle.main.url(forResource: url.deletingPathExtension, withExtension: url.pathExtension) else { return nil }
            return try? String(contentsOf: path, encoding: .utf8)
        }
        if files == nil { DebugLog.shared.add("bundled scripts missing!") }
        return make(files ?? [:], source: "bundled")
    }

    private func readAll(_ read: (String) -> String?) -> [String: String]? {
        var out: [String: String] = [:]
        for name in Self.files {
            guard let text = read(name) else { return nil }
            out[name] = text
        }
        return out
    }

    /// main's current commit SHA, or nil if the API can't be reached or answers oddly.
    private func latestSHA() async -> String? {
        var request = URLRequest(url: Self.latestCommitURL)
        request.setValue("application/vnd.github.sha", forHTTPHeaderField: "Accept")
        request.setValue("BetterYT", forHTTPHeaderField: "User-Agent")
        do {
            let (data, response) = try await session.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? -1
            guard status == 200, let text = String(data: data, encoding: .utf8) else {
                DebugLog.shared.add("commit SHA lookup failed: HTTP \(status)")
                return nil
            }
            let sha = text.trimmingCharacters(in: .whitespacesAndNewlines)
            let isHex = sha.count == 40 && sha.allSatisfy { $0.isHexDigit }
            if !isHex { DebugLog.shared.add("commit SHA lookup returned unexpected text") }
            return isHex ? sha : nil
        } catch {
            DebugLog.shared.add("commit SHA lookup failed: \(error.localizedDescription)")
            return nil
        }
    }

    private func fetchRemote() async -> [String: String]? {
        let session = self.session
        let sha = await latestSHA()
        let ref = sha ?? "main"
        let refLabel = sha.map { String($0.prefix(7)) } ?? "main (may be up to 5 min stale)"
        DebugLog.shared.add("fetching scripts at \(refLabel)")
        let base = URL(string: Self.rawRoot + ref + "/Scripts/")!
        do {
            return try await withThrowingTaskGroup(of: (String, String).self) { group in
                for name in Self.files {
                    group.addTask {
                        let (data, response) = try await session.data(from: base.appendingPathComponent(name))
                        guard (response as? HTTPURLResponse)?.statusCode == 200,
                              let text = String(data: data, encoding: .utf8) else {
                            throw URLError(.badServerResponse)
                        }
                        return (name, text)
                    }
                }
                var out: [String: String] = [:]
                for try await (name, text) in group { out[name] = text }
                return out
            }
        } catch {
            DebugLog.shared.add("remote scripts unavailable: \(error.localizedDescription)")
            return nil
        }
    }

    private func save(_ files: [String: String]) {
        for (name, text) in files {
            try? text.write(to: cacheDir.appendingPathComponent(name), atomically: true, encoding: .utf8)
        }
    }

    private func make(_ f: [String: String], source: String) -> LoadedScripts {
        LoadedScripts(bridge: f["bridge.js"] ?? "",
                      adblock: f["adblock.js"] ?? "",
                      fullscreen: f["fullscreen.js"] ?? "",
                      background: f["background.js"] ?? "",
                      quality: f["quality.js"] ?? "",
                      rules: f["ContentRules.json"] ?? "",
                      version: (f["version.txt"] ?? "?").trimmingCharacters(in: .whitespacesAndNewlines),
                      source: source)
    }
}
