// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/mobile/modules/t3-preview-tunnel/ios/T3TunnelWebView.swift @ a86e3007ef
import Network
import UIKit
import WebKit

/// The full-screen native screen of "Open on this device" (PAN-6051 D-12): a top bar (Done, Back,
/// Forward, Reload, the page title and `localhost:<port>`) over a `WKWebView` whose data store
/// proxies the stand-in host `ovdk.test` to the app's SOCKS listener. It is presented
/// `.overFullScreen`, so the Capacitor WebView stays in the window and keeps running the byte
/// pump (checkpoint CP-15C).
///
/// Ported from t3code's `T3TunnelWebView.swift` (the per-environment non-persistent data store
/// with `proxyConfigurations` limited to the stand-in host, the stand-in rewrite of loopback
/// navigations, the KVO navigation reports, the retry of a failed load). Adaptations: a view
/// controller instead of an ExpoView; Overdeck's stand-in host; no theme-color or scroll reports.
@available(iOS 17.0, *)
final class LocalPreviewViewController: UIViewController, WKNavigationDelegate {
    struct Events {
        let onNavigation: (_ url: String, _ title: String, _ loading: Bool, _ canGoBack: Bool, _ canGoForward: Bool) -> Void
        let onLoadError: (_ code: Int, _ description: String, _ url: String) -> Void
        let onClosed: () -> Void
    }

    /// One in-memory store per machine for the app's life: its cookies survive closing the screen
    /// and never reach another machine's pages.
    private static var stores: [String: WKWebsiteDataStore] = [:]

    private let environmentId: String
    private let socks: LocalPreviewSocksListener
    private let proxyPort: UInt16
    private let events: Events
    private var initialUrl: URL?
    private var requestedUrl: URL?
    private var failedUrl: URL?
    private var webView: WKWebView!
    private let titleLabel = UILabel()
    private let addressLabel = UILabel()
    private let errorLabel = UILabel()
    private var observations: [NSKeyValueObservation] = []
    private var closed = false

    init(environmentId: String, url: URL, socks: LocalPreviewSocksListener, proxyPort: UInt16, events: Events) {
        self.environmentId = environmentId
        self.initialUrl = url
        self.socks = socks
        self.proxyPort = proxyPort
        self.events = events
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .overFullScreen
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    private func store() -> WKWebsiteDataStore {
        let store = Self.stores[environmentId] ?? WKWebsiteDataStore.nonPersistent()
        Self.stores[environmentId] = store
        var proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: proxyPort)!))
        // Only the stand-in host belongs to the machine; everything else loads directly.
        proxy.matchDomains = [LocalPreviewSocksListener.standInHost]
        proxy.allowFailover = false
        store.proxyConfigurations = [proxy]
        return store
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store()
        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.isInspectable = true
        webView.translatesAutoresizingMaskIntoConstraints = false

        let bar = UIStackView()
        bar.axis = .horizontal
        bar.alignment = .center
        bar.spacing = 4
        bar.translatesAutoresizingMaskIntoConstraints = false
        bar.addArrangedSubview(button("Done", accessibility: "Done", action: #selector(done)))
        bar.addArrangedSubview(button("‹", accessibility: "Back", action: #selector(back)))
        bar.addArrangedSubview(button("›", accessibility: "Forward", action: #selector(forward)))
        bar.addArrangedSubview(button("⟳", accessibility: "Reload", action: #selector(reload)))
        titleLabel.font = .preferredFont(forTextStyle: .subheadline)
        addressLabel.font = .preferredFont(forTextStyle: .caption1)
        addressLabel.textColor = .secondaryLabel
        let labels = UIStackView(arrangedSubviews: [titleLabel, addressLabel])
        labels.axis = .vertical
        bar.addArrangedSubview(labels)

        errorLabel.numberOfLines = 0
        errorLabel.textAlignment = .center
        errorLabel.backgroundColor = .systemBackground
        errorLabel.isHidden = true
        errorLabel.translatesAutoresizingMaskIntoConstraints = false

        view.addSubview(bar)
        view.addSubview(webView)
        view.addSubview(errorLabel)
        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: guide.topAnchor),
            bar.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 8),
            bar.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -8),
            // A fixed height: with only a minimum, Auto Layout may grow the bar and give the page none.
            bar.heightAnchor.constraint(equalToConstant: 52),
            webView.topAnchor.constraint(equalTo: bar.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            errorLabel.topAnchor.constraint(equalTo: webView.topAnchor),
            errorLabel.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 16),
            errorLabel.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -16),
            errorLabel.bottomAnchor.constraint(equalTo: webView.bottomAnchor),
        ])

        observations = [
            webView.observe(\.url) { [weak self] _, _ in self?.reportNavigation() },
            webView.observe(\.title) { [weak self] _, _ in self?.reportNavigation() },
            webView.observe(\.isLoading) { [weak self] _, _ in self?.reportNavigation() },
            webView.observe(\.canGoBack) { [weak self] _, _ in self?.reportNavigation() },
            webView.observe(\.canGoForward) { [weak self] _, _ in self?.reportNavigation() },
        ]
        if let initialUrl {
            self.initialUrl = nil
            load(initialUrl)
        }
    }

    private func button(_ title: String, accessibility: String, action: Selector) -> UIButton {
        let button = UIButton(type: .system)
        button.setTitle(title, for: .normal)
        button.accessibilityLabel = accessibility
        button.addTarget(self, action: action, for: .touchUpInside)
        button.widthAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        return button
    }

    private func load(_ url: URL) {
        let target = Self.standIn(url)
        requestedUrl = target
        webView.load(URLRequest(url: target))
    }

    @objc private func done() { close() }
    @objc private func back() { webView.goBack() }
    @objc private func forward() { webView.goForward() }

    /// After a failed load the WebView may show no page or the previous one, so retry what failed.
    @objc private func reload() {
        errorLabel.isHidden = true
        if let target = failedUrl ?? (webView.url == nil ? requestedUrl : nil) {
            failedUrl = nil
            webView.load(URLRequest(url: target))
        } else {
            webView.reload()
        }
    }

    func close() {
        guard !closed else { return }
        closed = true
        observations = []
        socks.stop()
        dismiss(animated: true) { [events] in events.onClosed() }
    }

    private func reportNavigation() {
        let shown = webView.url.map(Self.shown)?.absoluteString ?? ""
        titleLabel.text = webView.title
        addressLabel.text = shown
        events.onNavigation(shown, webView.title ?? "", webView.isLoading, webView.canGoBack, webView.canGoForward)
    }

    // MARK: WKNavigationDelegate

    /// Links and redirects to loopback go to the stand-in host, which is the one the proxy carries.
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, navigationAction.targetFrame?.isMainFrame ?? true, Self.standIn(url) != url else {
            return decisionHandler(.allow)
        }
        decisionHandler(.cancel)
        // The same request at the stand-in host, so a form keeps its method, headers and body.
        var request = navigationAction.request
        let target = Self.standIn(url)
        request.url = target
        requestedUrl = target
        webView.load(request)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        errorLabel.isHidden = true
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        failedUrl = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsError = error as NSError
        if !(nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled) {
            let failing = nsError.userInfo[NSURLErrorFailingURLStringErrorKey] as? String
            failedUrl = failing.flatMap(URL.init(string:)) ?? requestedUrl
        }
        reportError(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        reportError(error)
    }

    private func reportError(_ error: Error) {
        let error = error as NSError
        if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
        let failing = (error.userInfo[NSURLErrorFailingURLStringErrorKey] as? String).flatMap(URL.init(string:)).map(Self.shown)?.absoluteString ?? ""
        let reason = socks.lastFailure ?? error.localizedDescription
        errorLabel.text = reason
        errorLabel.isHidden = false
        events.onLoadError(error.code, reason, failing)
    }

    // MARK: Stand-in host

    static func isLoopbackHost(_ host: String) -> Bool {
        let host = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if host == "localhost" || host.hasSuffix(".localhost") || host == "0.0.0.0" { return true }
        if let address = IPv4Address(host) { return address.rawValue.first == 127 }
        if let address = IPv6Address(host) { return address.isLoopback }
        return false
    }

    /// Real iPhones never send loopback addresses to a WebView's proxy, so loopback URLs load under
    /// the stand-in host, which has the same length as `localhost`.
    static func standIn(_ url: URL) -> URL {
        guard let host = URLComponents(url: url, resolvingAgainstBaseURL: false)?.host, isLoopbackHost(host) else { return url }
        return replacingHost(url, with: LocalPreviewSocksListener.standInHost)
    }

    /// The URL as the person knows it: `localhost` in place of the stand-in.
    static func shown(_ url: URL) -> URL {
        guard URLComponents(url: url, resolvingAgainstBaseURL: false)?.host?.lowercased() == LocalPreviewSocksListener.standInHost else { return url }
        return replacingHost(url, with: "localhost")
    }

    private static func replacingHost(_ url: URL, with host: String) -> URL {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        components.host = host
        return components.url ?? url
    }
}
