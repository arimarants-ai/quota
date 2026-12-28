import UIKit
import Capacitor
import WebKit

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
        #if QUOTA_FOLD
        if #available(iOS 27.1, *), let web = webView {
            let watch = FoldWatcher(web: web)
            watch.frame = view.bounds
            watch.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            view.addSubview(watch)
        }
        #endif
    }

    // Upright on a phone's screen, as it always was. On one as wide as an iPhone Duo's inside,
    // whichever way up it is held: the page lays itself out by the width it is given.
    override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
        QuotaViewController.turns(viewIfLoaded?.window) ? .all : .portrait
    }
    static func turns(_ window: UIWindow?) -> Bool {
        guard let b = window?.bounds else { return false }
        return min(b.width, b.height) >= 600
    }
    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: nil) { [weak self] _ in
            if #available(iOS 16.0, *) { self?.setNeedsUpdateOfSupportedInterfaceOrientations() }
        }
    }
}

#if QUOTA_FOLD
// Where an iPhone Duo's hinge is, while it is half open, told to the page (quotaFold in
// index.html), which keeps its two columns and its buttons clear of it. Lying flat, or shut,
// there is no such region and the page is told so. Reading reservedRegions in
// updateConstraints is what has UIKit call it again when they change.
//
// QUOTA_FOLD is set in the project only when building with the iOS 27.1 SDK or later, the
// first with reservedRegions in it. An older Xcode builds the app without this.
@available(iOS 27.1, *)
private final class FoldWatcher: UIView {
    private var said = ""
    private var loading: NSKeyValueObservation?
    private let tell: (String) -> Void

    init(web: WKWebView) {
        tell = { [weak web] js in web?.evaluateJavaScript(js, completionHandler: nil) }
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        backgroundColor = .clear
        // A page that has just loaded has not been told anything yet.
        loading = web.observe(\.isLoading) { [weak self] _, _ in
            DispatchQueue.main.async { self?.said = ""; self?.setNeedsUpdateConstraints() }
        }
    }
    required init?(coder: NSCoder) { fatalError("not used") }

    override class var requiresConstraintBasedLayout: Bool { true }
    override func layoutSubviews() { super.layoutSubviews(); setNeedsUpdateConstraints() }
    override func updateConstraints() {
        let r = reservedRegions(kind: .division).first?.frame ?? .zero
        let js = "self.quotaFold && quotaFold(\(Int(r.minX)), \(Int(r.minY)), \(Int(r.width.rounded(.up))), \(Int(r.height.rounded(.up))))"
        if js != said { said = js; tell(js) }
        super.updateConstraints()
    }
}
#endif
