// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/mobile/modules/t3-preview-tunnel/ios/T3PreviewTunnelModule.swift @ a86e3007ef
import Capacitor
import UIKit

/// The `OverdeckLocalPreview` plugin on iOS (PAN-6051 D-12): "Open on this device".
///
/// `open` starts a `LocalPreviewSocksListener` and presents a `LocalPreviewViewController`
/// `.overFullScreen`. The listener reports each CONNECT as a `connect` event; JavaScript's byte
/// pump answers with `connectResult`, sends the machine's bytes with `write` (resolved once they
/// are written to the page's connection) and closes with `end`. The page's bytes go to JavaScript
/// as `data` events and its close as `end`; `closed` tells the pump the screen is gone.
/// `WKWebsiteDataStore.proxyConfigurations` needs iOS 17: below it `support()` answers
/// `ios-version`. The listener restarts on the same port when the app returns to the foreground
/// (t3code's `T3EnvironmentProxy`: a real device can drop listening sockets while suspended).
///
/// Structure from t3code's `T3PreviewTunnelModule.swift`; the module's Expo view becomes a modal.
@objc(OverdeckLocalPreviewPlugin)
public class OverdeckLocalPreviewPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "OverdeckLocalPreviewPlugin"
    public let jsName = "OverdeckLocalPreview"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "support", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "connectResult", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "write", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "end", returnType: CAPPluginReturnPromise),
    ]

    private var socks: LocalPreviewSocksListener?
    private var screen: UIViewController?
    private var port: UInt16?
    private var foregroundObserver: NSObjectProtocol?

    override public func load() {
        foregroundObserver = NotificationCenter.default.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self, let socks = self.socks, !socks.isListening else { return }
            socks.start(port: self.port, onReady: { _ in })
        }
    }

    @objc func support(_ call: CAPPluginCall) {
        if #available(iOS 17.0, *) {
            call.resolve(["supported": true])
        } else {
            call.resolve(["supported": false, "reason": "ios-version"])
        }
    }

    @objc func open(_ call: CAPPluginCall) {
        guard let environmentId = call.getString("environmentId"), !environmentId.isEmpty,
              let urlString = call.getString("url"), let url = URL(string: urlString) else {
            return call.reject("open needs environmentId and url")
        }
        guard #available(iOS 17.0, *) else {
            return call.reject("Open on this device needs iOS 17 or later.", "ios-version")
        }
        DispatchQueue.main.async { [self] in
            (screen as? LocalPreviewViewController)?.close()
            let socks = LocalPreviewSocksListener(bridge: .init(
                onConnect: { [weak self] connectionId, host, port in
                    self?.notifyListeners("connect", data: ["connectionId": connectionId, "host": host, "port": Int(port)])
                },
                onData: { [weak self] connectionId, data in
                    self?.notifyListeners("data", data: ["connectionId": connectionId, "base64": data.base64EncodedString()])
                },
                onEnd: { [weak self] connectionId in
                    self?.notifyListeners("end", data: ["connectionId": connectionId])
                }
            ))
            self.socks = socks
            socks.start(onReady: { [weak self] port in
                DispatchQueue.main.async { self?.present(environmentId: environmentId, url: url, socks: socks, port: port, call: call) }
            }, onFailed: {
                DispatchQueue.main.async { call.reject("The preview could not start.") }
            })
        }
    }

    @available(iOS 17.0, *)
    private func present(environmentId: String, url: URL, socks: LocalPreviewSocksListener, port: UInt16, call: CAPPluginCall) {
        guard self.socks === socks else { return }
        self.port = port
        let controller = LocalPreviewViewController(environmentId: environmentId, url: url, socks: socks, proxyPort: port, events: .init(
            onNavigation: { [weak self] shown, title, loading, canGoBack, canGoForward in
                self?.notifyListeners("navigation", data: ["url": shown, "title": title, "loading": loading, "canGoBack": canGoBack, "canGoForward": canGoForward])
            },
            onLoadError: { [weak self] code, description, shown in
                self?.notifyListeners("loadError", data: ["code": code, "description": description, "url": shown])
            },
            onClosed: { [weak self] in
                guard let self else { return }
                if self.socks === socks {
                    self.socks = nil
                    self.screen = nil
                }
                self.notifyListeners("closed", data: [:])
            }
        ))
        screen = controller
        guard let presenter = bridge?.viewController else { return call.reject("The app has no window to show the preview in.") }
        presenter.present(controller, animated: true)
        call.resolve()
    }

    @objc func connectResult(_ call: CAPPluginCall) {
        if let connectionId = call.getString("connectionId") {
            socks?.connectResult(connectionId, ok: call.getBool("ok") ?? false, message: call.getString("message"))
        }
        call.resolve()
    }

    @objc func write(_ call: CAPPluginCall) {
        guard let socks, let connectionId = call.getString("connectionId"), let data = Data(base64Encoded: call.getString("base64") ?? "") else {
            return call.reject("closed")
        }
        socks.write(connectionId, data: data) { written in
            if written { call.resolve() } else { call.reject("closed") }
        }
    }

    @objc func end(_ call: CAPPluginCall) {
        if let connectionId = call.getString("connectionId") { socks?.end(connectionId) }
        call.resolve()
    }
}
