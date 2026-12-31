import AVFoundation
import UIKit
import WebKit

/// Shows the page of the server. What the two tell each other is in web/src/native.ts.
final class PageController: UIViewController {
    private let server: URL = {
        guard let text = Bundle.main.object(forInfoDictionaryKey: "ServerURL") as? String,
              let url = URL(string: text)
        else { fatalError("SERVER_URL in project.yml is not an address") }
        return url
    }()

    private var web: WKWebView!
    private let problem = UIStackView()
    private var barColor: NSKeyValueObservation?
    private var downloads: [WKDownload: URL] = [:]

    private var inCall = false
    /// Whether the page was told to use the earpiece.
    private var choseEarpiece = false
    private let silence = Silence()

    override func loadView() {
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1"
        configuration.applicationNameForUserAgent = "OpenComms/\(version)"
        configuration.userContentController.addUserScript(
            WKUserScript(source: Self.bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        configuration.userContentController.add(Listener(self), name: "openComms")

        #if DEBUG
        // Simulators in tests have no microphone. This one beeps.
        if ProcessInfo.processInfo.environment["TEST_MICROPHONE"] != nil {
            configuration.preferences.setValue(true, forKey: "mockCaptureDevicesEnabled")
        }
        configuration.userContentController.add(DebugLog(), name: "debugLog")
        configuration.userContentController.addUserScript(WKUserScript(source: Self.debugScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        #endif

        web = WKWebView(frame: .zero, configuration: configuration)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsLinkPreview = false
        // The page keeps clear of the notch and the home bar by itself.
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        web.isOpaque = false
        web.backgroundColor = UIColor(named: "Brand")
        #if DEBUG
        web.isInspectable = true
        #endif
        view = web
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        prepareProblem()
        barColor = web.observe(\.themeColor) { [weak self] _, _ in
            self?.setNeedsStatusBarAppearanceUpdate()
        }
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(updateEar), name: AVAudioSession.routeChangeNotification, object: nil)
        center.addObserver(self, selector: #selector(left), name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(returned), name: UIApplication.didBecomeActiveNotification, object: nil)
        load()
    }

    private func load() {
        web.load(URLRequest(url: server))
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        guard let color = web.themeColor else { return .default }
        var white: CGFloat = 0
        color.getWhite(&white, alpha: nil)
        return white > 0.5 ? .darkContent : .lightContent
    }

    private func isServer(_ url: URL) -> Bool {
        url.scheme == server.scheme && url.host == server.host && url.port == server.port
    }

    // MARK: What the page says

    /// Looks the same to the page as what the app for Android has.
    private static let bridge = """
    window.openCommsApp = {
      postMessage: (text) => webkit.messageHandlers.openComms.postMessage(text),
      onmessage: null,
    };
    """

    fileprivate func receive(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              let source = message.frameInfo.request.url, isServer(source),
              let text = message.body as? String,
              let content = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
        else { return }
        switch content["type"] as? String {
        case "call":
            inCall = true
            choseEarpiece = content["earpiece"] as? Bool ?? false
            updateEar()
        case "call_ended":
            endCall()
        default:
            break // The rest is for notifications, which this app cannot have.
        }
    }

    @objc private func left() {
        #if DEBUG
        if ProcessInfo.processInfo.environment["NO_SILENCE"] != nil { return }
        #endif
        if inCall { silence.start() }
    }

    @objc private func returned() {
        silence.stop()
    }

    private func endCall() {
        inCall = false
        silence.stop()
        updateEar()
    }

    /// Turns the screen off while the phone is at the ear. The page only knows the name of the
    /// earpiece in English, so this also looks at where the sound goes.
    @objc private func updateEar() {
        DispatchQueue.main.async { [self] in
            let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
            let earpiece = choseEarpiece || outputs.contains { $0.portType == .builtInReceiver }
            UIDevice.current.isProximityMonitoringEnabled = inCall && earpiece
        }
    }

    // MARK: When the server cannot be reached

    private func prepareProblem() {
        let label = UILabel()
        label.text = "Cannot reach \(server.host ?? "the server")"
        label.textColor = .white
        label.font = .preferredFont(forTextStyle: .title3)
        var style = UIButton.Configuration.filled()
        style.title = "Try again"
        style.baseBackgroundColor = .white
        style.baseForegroundColor = UIColor(named: "Brand")
        let button = UIButton(configuration: style, primaryAction: UIAction { [weak self] _ in self?.load() })
        problem.axis = .vertical
        problem.alignment = .center
        problem.spacing = 24
        problem.isHidden = true
        problem.addArrangedSubview(label)
        problem.addArrangedSubview(button)
        problem.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(problem)
        NSLayoutConstraint.activate([
            problem.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            problem.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
    }

    private func show(_ error: Error) {
        let error = error as NSError
        // Not problems: the page was asked for again, and an address turned into a download.
        if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
        if error.domain == "WebKitErrorDomain" && error.code == 102 { return }
        problem.isHidden = false
    }
}

/// The page would otherwise keep the controller alive, and the other way round.
private final class Listener: NSObject, WKScriptMessageHandler {
    private weak var controller: PageController?

    init(_ controller: PageController) {
        self.controller = controller
    }

    func userContentController(_ content: WKUserContentController, didReceive message: WKScriptMessage) {
        controller?.receive(message)
    }
}

extension PageController: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor action: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if action.shouldPerformDownload { return decisionHandler(.download) }
        if isServer(url) || action.targetFrame?.isMainFrame == false { return decisionHandler(.allow) }
        openOutside(url)
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor response: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        guard response.isForMainFrame, let http = response.response as? HTTPURLResponse else {
            return decisionHandler(.allow)
        }
        if http.statusCode >= 500 {
            problem.isHidden = false // For example, while the server is being updated.
            return decisionHandler(.cancel)
        }
        let disposition = http.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        let isFile = disposition.lowercased().hasPrefix("attachment") || !response.canShowMIMEType
        decisionHandler(isFile ? .download : .allow)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        problem.isHidden = true
        endCall()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        show(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        show(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        endCall()
        load()
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    private func openOutside(_ url: URL) {
        guard ["http", "https", "mailto", "tel"].contains(url.scheme) else { return }
        UIApplication.shared.open(url)
    }
}

extension PageController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        // The phone itself still asks once. This only skips the question of the page after it.
        let ours = origin.host == server.host && origin.protocol == server.scheme
        decisionHandler(ours ? .grant : .deny)
    }

    /// Links that open a new window in a browser.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for action: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        if isServer(url) { web.load(action.request) } else { openOutside(url) }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }
}

/// Files go into the share sheet, where they can be saved or sent to another app.
extension PageController: WKDownloadDelegate {
    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename name: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        // A folder of its own, because a file that exists already would make this fail.
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appendingPathComponent(name)
        downloads[download] = file
        completionHandler(file)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloads.removeValue(forKey: download) else { return }
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = view
        sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 0, height: 0)
        sheet.completionWithItemsHandler = { _, _, _, _ in
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
        }
        (presentedViewController ?? self).present(sheet, animated: true)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: download)
        let alert = UIAlertController(title: "The file could not be saved", message: error.localizedDescription, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        present(alert, animated: true)
    }
}

#if DEBUG
private final class DebugLog: NSObject, WKScriptMessageHandler {
    func userContentController(_ content: WKUserContentController, didReceive message: WKScriptMessage) {
        NSLog("TESTLOG %@ state=%d route=%@", "\(message.body)", UIApplication.shared.applicationState.rawValue,
              AVAudioSession.sharedInstance().currentRoute.description)
    }
}

extension PageController {
    static let debugScript = """
    const log = (t) => webkit.messageHandlers.debugLog.postMessage(t);
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const tracks = [];
    navigator.mediaDevices.getUserMedia = async (c) => {
      const s = await get(c).catch((e) => { log('gum ' + e); throw e; });
      for (const t of s.getTracks()) { tracks.push(t); for (const n of ['mute', 'unmute', 'ended']) t.addEventListener(n, () => log(t.label + ' ' + n)); }
      return s;
    };
    const pcs = [];
    const P = RTCPeerConnection;
    window.RTCPeerConnection = class extends P { constructor(c) { super(c); pcs.push(this); } };
    let last = Date.now();
    setInterval(async () => {
      let sent = 0, got = 0;
      for (const p of pcs) (await p.getStats()).forEach((r) => { if (r.type === 'outbound-rtp') sent += r.packetsSent; if (r.type === 'inbound-rtp') got += r.packetsReceived; });
      log(`gap ${Date.now() - last} hidden ${document.hidden} sent ${sent} got ${got} pcs ${pcs.map((p) => p.connectionState)} tracks ${tracks.map((t) => t.readyState + t.muted + t.enabled)} audio ${[...document.querySelectorAll('audio')].map((a) => a.paused)}`);
      last = Date.now();
    }, 3000);
    """
}
#endif
