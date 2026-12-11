import UIKit

/// In-memory log shared by native code and the injected scripts (via bridge.js).
final class DebugLog {
    static let shared = DebugLog()
    private(set) var lines: [String] = []
    var onChange: (() -> Void)?

    private let formatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss"
        return f
    }()

    func add(_ message: String) {
        let apply = { [self] in
            NSLog("[BetterYT] %@", message)
            lines.append("\(formatter.string(from: Date())) \(message)")
            if lines.count > 500 { lines.removeFirst(lines.count - 500) }
            onChange?()
        }
        if Thread.isMainThread { apply() } else { DispatchQueue.main.async(execute: apply) }
    }

    func clear() {
        lines.removeAll()
        onChange?()
    }
}

/// Opened with a three-finger tap anywhere in the app.
final class DebugOverlayViewController: UIViewController {
    var onReload: (() -> Void)?
    private let textView = UITextView()
    private let bundledSwitch = UISwitch()

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "BetterYT Debug"
        view.backgroundColor = .systemBackground

        textView.isEditable = false
        textView.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        textView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(textView)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            textView.topAnchor.constraint(equalTo: safe.topAnchor),
            textView.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            textView.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 4),
            textView.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -4),
        ])

        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })

        bundledSwitch.isOn = ScriptLoader.useBundled
        bundledSwitch.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            ScriptLoader.useBundled = self.bundledSwitch.isOn
            DebugLog.shared.add("use bundled scripts: \(self.bundledSwitch.isOn)")
            self.onReload?()
        }, for: .valueChanged)
        let label = UILabel()
        label.text = "Bundled"
        label.font = .systemFont(ofSize: 13)
        let stack = UIStackView(arrangedSubviews: [label, bundledSwitch])
        stack.spacing = 6
        stack.alignment = .center

        toolbarItems = [
            UIBarButtonItem(title: "Reload scripts", primaryAction: UIAction { [weak self] _ in self?.onReload?() }),
            .flexibleSpace(),
            UIBarButtonItem(title: "Copy", primaryAction: UIAction { _ in
                UIPasteboard.general.string = DebugLog.shared.lines.joined(separator: "\n")
            }),
            UIBarButtonItem(title: "Clear", primaryAction: UIAction { _ in DebugLog.shared.clear() }),
            .flexibleSpace(),
            UIBarButtonItem(customView: stack),
        ]
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        navigationController?.isToolbarHidden = false
        DebugLog.shared.onChange = { [weak self] in self?.render() }
        render()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        DebugLog.shared.onChange = nil
    }

    private func render() {
        textView.text = DebugLog.shared.lines.joined(separator: "\n")
        let length = (textView.text as NSString).length
        if length > 0 { textView.scrollRangeToVisible(NSRange(location: length - 1, length: 1)) }
    }
}
