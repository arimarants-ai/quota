import UIKit
import Capacitor

// Capacitor's own view controller, with Quota's plugins added. Packaged plugins
// register themselves; one that lives in the app has to be handed over here.
class QuotaViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(QuotaPlugin())
        bridge?.registerPluginInstance(DualCamPlugin())
        // Built against the iOS 26 SDK, every scroll view gets a scroll edge effect: a soft
        // dark band under the status bar (and over the home indicator) meant to sit behind a
        // glass toolbar. The web view has no toolbar, so it is only ever a smudge over the page.
        if #available(iOS 26, *), let scroll = webView?.scrollView {
            scroll.topEdgeEffect.isHidden = true
            scroll.bottomEdgeEffect.isHidden = true
        }
    }
}
