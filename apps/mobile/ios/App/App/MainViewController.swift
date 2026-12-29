import UIKit
import Capacitor
import WebKit

/// Root bridge view controller; app-local plugins are registered in `capacitorDidLoad` (PAN-4837).
final class MainViewController: CAPBridgeViewController {
    private static let paintedMessage = "overdeckLaunch"
    private var launchCover: UIView?
    private var loadingObservation: NSKeyValueObservation?

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(OverdeckKeysPlugin())
        bridge?.registerPluginInstance(OverdeckLiveActivityPlugin())
        bridge?.registerPluginInstance(OverdeckAppearancePlugin())
        bridge?.registerPluginInstance(OverdeckLocalPreviewPlugin()) // PAN-6051 Open on this device
        holdLaunchScreen()
    }

    /// Keeps the launch screen over the WebView until index.html has painted the same picture (PAN-7943),
    /// so there is no blank frame between them. No timer holds it: the page reports its first paint, and
    /// a finished or failed load removes the cover too.
    private func holdLaunchScreen() {
        guard let webView, let cover = UIStoryboard(name: "LaunchScreen", bundle: nil).instantiateInitialViewController()?.view else { return }
        webView.backgroundColor = UIColor(named: "LaunchBackground")
        webView.scrollView.backgroundColor = webView.backgroundColor
        cover.frame = webView.bounds
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.addSubview(cover)
        launchCover = cover
        webView.configuration.userContentController.add(self, name: Self.paintedMessage)
        loadingObservation = webView.observe(\.isLoading, options: [.old, .new]) { [weak self] _, change in
            if change.oldValue == true, change.newValue == false { self?.releaseLaunchScreen() }
        }
    }

    private func releaseLaunchScreen() {
        guard let cover = launchCover else { return }
        cover.removeFromSuperview()
        launchCover = nil
        loadingObservation = nil
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: Self.paintedMessage)
    }
}

extension MainViewController: WKScriptMessageHandler {
    /// The page's one message has no content that is read.
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        releaseLaunchScreen()
    }
}
