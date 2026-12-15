import Foundation

/// Sends the debug log over Wi-Fi to `tools/log_receiver.py` on the PC, so a log
/// doesn't have to be copied and emailed by hand. Plain HTTP to a LAN address is
/// allowed by `NSAllowsLocalNetworking` in Info.plist; the first send triggers
/// iOS's local network permission prompt (and may fail while it's showing).
enum LogSender {
    static let defaultPort = 8765
    private static let hostKey = "logHost"

    /// What the user typed in the overlay: "host" or "host:port".
    static var host: String? {
        get { UserDefaults.standard.string(forKey: hostKey) }
        set { UserDefaults.standard.set(newValue, forKey: hostKey) }
    }

    static func url(for host: String) -> URL? {
        var h = host.trimmingCharacters(in: .whitespacesAndNewlines)
        if let r = h.range(of: "://") { h = String(h[r.upperBound...]) }
        while h.hasSuffix("/") { h.removeLast() }
        if h.isEmpty { return nil }
        if !h.contains(":") { h += ":\(defaultPort)" }
        return URL(string: "http://\(h)/log")
    }

    /// Calls `completion` on the main queue with nil on success, or an error message.
    static func send(_ text: String, to host: String, completion: @escaping (String?) -> Void) {
        guard let url = url(for: host) else {
            completion("bad address: \(host)")
            return
        }
        var request = URLRequest(url: url, timeoutInterval: 8)
        request.httpMethod = "POST"
        request.setValue("text/plain; charset=utf-8", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(text.utf8)
        URLSession.shared.dataTask(with: request) { _, response, error in
            var message: String? = nil
            if let error = error {
                message = error.localizedDescription
            } else if let http = response as? HTTPURLResponse, http.statusCode != 200 {
                message = "HTTP \(http.statusCode)"
            }
            DispatchQueue.main.async { completion(message) }
        }.resume()
    }
}
