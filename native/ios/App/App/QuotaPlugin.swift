import Foundation
import UIKit
import Capacitor
import WidgetKit
#if canImport(ActivityKit)
import ActivityKit
#endif
#if canImport(DeclaredAgeRange)
import DeclaredAgeRange
#endif

// What the page tells the phone about today, for the parts of Quota that live outside the
// app: the streak widgets, and the countdown on the lock screen. The page works out every
// number; this only stores it where the widgets can read it, or hands it to ActivityKit.
@objc(QuotaPlugin)
public class QuotaPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "QuotaPlugin"
    public let jsName = "Quota"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setWidget", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startCountdown", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "endCountdown", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startToken", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "allowStart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "forbidStart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keepAwake", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "screenBright", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBackground", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkAge", returnType: CAPPluginReturnPromise),
    ]
    static let group = "group.app.hitquota.quota"

    // The server ends a card the minute its midnight passes with the goal not done. In case
    // that push is late or never comes, the app does the same whenever it opens or comes back
    // to the front: a card past its deadline that was not done goes at once.
    override public func load() {
        NotificationCenter.default.addObserver(self, selector: #selector(clearMissedCountdowns),
                                               name: UIApplication.didBecomeActiveNotification, object: nil)
        clearMissedCountdowns()
        if #available(iOS 16.2, *) {
            Task { @MainActor [weak self] in
                QuotaCountdown.shared.say = { name, data in self?.notifyListeners(name, data: data, retainUntilConsumed: true) }
            }
        }
    }

    @objc private func clearMissedCountdowns() {
        guard #available(iOS 16.2, *) else { return }
        Task {
            let now = Date().timeIntervalSince1970
            for activity in Activity<QuotaActivityAttributes>.activities
            where activity.attributes.deadline > 0 && activity.attributes.deadline <= now && !activity.content.state.done {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
        }
    }

    // The screen stays on while the camera is open: a recording is not something anybody
    // touches the glass during, and the phone locking takes the camera from the app.
    @objc func keepAwake(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        DispatchQueue.main.async {
            UIApplication.shared.isIdleTimerDisabled = on
            call.resolve()
        }
    }

    // The front camera's flash is the screen: as bright as it goes for the moment of the
    // picture, then back to where it was.
    private static var brightnessWas: CGFloat?
    @objc func screenBright(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        DispatchQueue.main.async {
            if on {
                if Self.brightnessWas == nil { Self.brightnessWas = UIScreen.main.brightness }
                UIScreen.main.brightness = 1
            } else if let b = Self.brightnessWas {
                UIScreen.main.brightness = b
                Self.brightnessWas = nil
            }
            call.resolve()
        }
    }

    // The colour behind the page: the window (seen round the keyboard and while the page
    // loads) and the web view itself, kept to the app's light or dark rather than the phone's.
    @objc func setBackground(_ call: CAPPluginCall) {
        let hex = (call.getString("color") ?? "").replacingOccurrences(of: "#", with: "")
        guard hex.count == 6, let v = UInt32(hex, radix: 16) else { return call.reject("color is #rrggbb") }
        let color = UIColor(red: CGFloat(v >> 16 & 0xff) / 255, green: CGFloat(v >> 8 & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1)
        DispatchQueue.main.async { [weak self] in
            if let web = self?.bridge?.webView {
                web.backgroundColor = color
                web.scrollView.backgroundColor = color
                web.window?.backgroundColor = color
            }
            call.resolve()
        }
    }

    @objc func setWidget(_ call: CAPPluginCall) {
        let data = try? JSONSerialization.data(withJSONObject: call.options ?? [:])
        UserDefaults(suiteName: Self.group)?.set(data, forKey: "widget")
        WidgetCenter.shared.reloadAllTimelines()
        call.resolve()
    }

    // Started, or brought up to date if one is already running for the same midnight. One
    // from an earlier day is ended first: there is only ever today's. The stage is worked out
    // here, from the deadline, so the page only has to ask again when it changes.
    //
    // Started with a push token, so the server can make it louder stage by stage, and end it,
    // while Quota is shut. The token is the page's to send on (the "countdownToken" event):
    // it is what lets the server reach this one card, and nothing else.
    @objc func startCountdown(_ call: CAPPluginCall) {
        guard #available(iOS 16.2, *) else { return call.resolve(["started": false, "reason": "old iOS"]) }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return call.resolve(["started": false, "reason": "off"]) }
        let deadline = call.getDouble("deadline") ?? 0
        let end = Date(timeIntervalSince1970: deadline)
        let state = QuotaActivityAttributes.ContentState(
            streak: call.getInt("streak") ?? 0, left: call.getString("left") ?? "",
            crew: call.getString("crew") ?? "", done: false, unit: call.getString("unit") ?? "day",
            stage: max(2, quotaStage(at: Date(), deadline: end)))
        let content = ActivityContent(state: state, staleDate: end)
        QuotaCountdown.off = false
        Task {
            let running = Activity<QuotaActivityAttributes>.activities
            for old in running where old.attributes.deadline != deadline {
                await old.end(nil, dismissalPolicy: .immediate)
            }
            if let current = running.first(where: { $0.attributes.deadline == deadline }) {
                await current.update(content)
                await QuotaCountdown.shared.watch(current)
                return call.resolve(["started": true, "updated": true])
            }
            do {
                let activity = try Activity.request(attributes: QuotaActivityAttributes(deadline: deadline), content: content, pushType: .token)
                await QuotaCountdown.shared.watch(activity)
                call.resolve(["started": true])
            } catch {
                call.resolve(["started": false, "reason": error.localizedDescription])
            }
        }
    }

    // Whether the server may start a card on this phone while Quota is shut (iOS 17.2). The page
    // asks for the token, saves it, and gives back the key the server answered with: the card
    // the server starts has a token of its own, which goes back with that key.
    @objc func startToken(_ call: CAPPluginCall) {
        guard #available(iOS 17.2, *), ActivityAuthorizationInfo().areActivitiesEnabled else { return call.resolve([:]) }
        Task { @MainActor in
            guard let token = QuotaCountdown.shared.startToken else { return call.resolve([:]) }
            call.resolve(["token": token])
        }
    }
    @objc func allowStart(_ call: CAPPluginCall) {
        guard #available(iOS 16.2, *) else { return call.resolve() }
        QuotaCountdown.server = ["url": call.getString("url") ?? "", "anon": call.getString("anon") ?? "", "key": call.getString("key") ?? ""]
        QuotaCountdown.off = false
        call.resolve()
    }
    // Switched off, or signed out: a card that turns up all the same is taken down on sight.
    @objc func forbidStart(_ call: CAPPluginCall) {
        guard #available(iOS 16.2, *) else { return call.resolve() }
        QuotaCountdown.server = nil
        QuotaCountdown.off = true
        call.resolve()
    }

    // Done: it says so for a few minutes and then goes. Not needed any more (a rest day, a
    // new day, signed out): it goes at once.
    @objc func endCountdown(_ call: CAPPluginCall) {
        guard #available(iOS 16.2, *) else { return call.resolve() }
        let done = call.getBool("done") ?? false
        Task {
            for activity in Activity<QuotaActivityAttributes>.activities {
                var state = activity.content.state
                state.done = done
                if let streak = call.getInt("streak") { state.streak = streak }
                await activity.end(ActivityContent(state: state, staleDate: nil),
                                   dismissalPolicy: done ? .after(Date().addingTimeInterval(10 * 60)) : .immediate)
            }
            call.resolve()
        }
    }

    // Quota is for people 18 and over. Where the law says an app has to ask (Apple decides
    // that, through isEligibleForAgeFeatures), the person is asked to share their age range
    // with an 18 gate. Always answers with a status, never an error:
    //   notRequired  not a place that requires it, iOS before 26.2, or built without the framework
    //   adult        shared, and 18 or over
    //   minor        shared, and under 18 (or no lower bound)
    //   declined     required here, and declined or the request failed
    // isEligibleForAgeFeatures is in the iOS 26.2 SDK (Xcode 26.2, Swift 6.2.3), so an older
    // Xcode that has the framework but not that property builds the notRequired branch.
    @objc func checkAge(_ call: CAPPluginCall) {
        #if canImport(DeclaredAgeRange) && compiler(>=6.2.3)
        guard #available(iOS 26.2, *) else { return call.resolve(["status": "notRequired"]) }
        Task { @MainActor [weak self] in
            let status = await self?.ageStatus() ?? "notRequired"
            call.resolve(["status": status])
        }
        #else
        call.resolve(["status": "notRequired"])
        #endif
    }

    #if canImport(DeclaredAgeRange) && compiler(>=6.2.3)
    @available(iOS 26.2, *) @MainActor
    private func ageStatus() async -> String {
        let service = AgeRangeService.shared
        let required: Bool
        do { required = try await service.isEligibleForAgeFeatures } catch { return "notRequired" }
        guard required else { return "notRequired" }
        var top = bridge?.viewController
        while let next = top?.presentedViewController { top = next }
        guard let host = top else { return "declined" }
        do {
            switch try await service.requestAgeRange(ageGates: 18, in: host) {
            case .sharing(let range):
                if let low = range.lowerBound, low >= 18 { return "adult" }
                return "minor"
            case .declinedSharing:
                return "declined"
            @unknown default:
                return "declined"
            }
        } catch {
            return "declined"
        }
    }
    #endif
}

#if canImport(ActivityKit)
// Every countdown card on this phone, whoever started it: the app while it is open, or the
// server at 10:15pm while it is shut (iOS 17.2). It begins with the app rather than with the
// page, because when the server starts a card iOS wakes the app in the background for a few
// seconds with no page at all, and that is when the card's own token has to go back.
@available(iOS 16.2, *) @MainActor
final class QuotaCountdown {
    static let shared = QuotaCountdown()
    // The page's listeners, once there is a page.
    var say: ((String, [String: Any]) -> Void)?
    private var begun = false
    private var watching = Set<String>()     // cards whose tokens and end are being followed
    private var told = Set<String>()         // of those, the ones the page has had a token for

    // Kept between runs: where to hand a token back and the key that lets it, and whether cards
    // are not wanted here at all.
    nonisolated static var server: [String: String]? {
        get { UserDefaults.standard.dictionary(forKey: "countdownServer") as? [String: String] }
        set { UserDefaults.standard.set(newValue, forKey: "countdownServer") }
    }
    nonisolated static var off: Bool {
        get { UserDefaults.standard.bool(forKey: "countdownOff") }
        set { UserDefaults.standard.set(newValue, forKey: "countdownOff") }
    }
    private static func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

    // Apple gives the start token when it likes, not when asked, so the last one is kept.
    var startToken: String? {
        if #available(iOS 17.2, *), let now = Activity<QuotaActivityAttributes>.pushToStartToken { return Self.hex(now) }
        return UserDefaults.standard.string(forKey: "countdownStartToken")
    }

    func begin() {
        guard !begun else { return }
        begun = true
        for card in Activity<QuotaActivityAttributes>.activities { took(card) }
        Task { [weak self] in
            for await card in Activity<QuotaActivityAttributes>.activityUpdates { self?.took(card) }
        }
        if #available(iOS 17.2, *) {
            Task { [weak self] in
                for await data in Activity<QuotaActivityAttributes>.pushToStartTokenUpdates {
                    let token = Self.hex(data)
                    UserDefaults.standard.set(token, forKey: "countdownStartToken")
                    self?.say?("countdownStartToken", ["token": token])
                    self?.hand("countdown_start_token", ["p_token": token])
                }
            }
        }
    }

    // A card is up. Not wanted here: gone at once. Two for the same midnight, because the app
    // and the server started one in the same moment: one stays, and it is the same one whichever
    // of them is noticed first.
    private func took(_ card: Activity<QuotaActivityAttributes>) {
        guard card.activityState == .active || card.activityState == .stale else { return }
        if Self.off { Task { await card.end(nil, dismissalPolicy: .immediate) }; return }
        let same = Activity<QuotaActivityAttributes>.activities.filter {
            $0.attributes.deadline == card.attributes.deadline && ($0.activityState == .active || $0.activityState == .stale)
        }
        let keep = same.map(\.id).min() ?? card.id
        for extra in same where extra.id != keep { Task { await extra.end(nil, dismissalPolicy: .immediate) } }
        if card.id == keep { watch(card) }
    }

    // The card's push token, as it arrives and every time Apple changes it, and the moment the
    // card goes (ended, or swiped away), so the server can be told to stop. Once per card.
    func watch(_ card: Activity<QuotaActivityAttributes>) {
        let id = card.id, deadline = card.attributes.deadline
        guard watching.insert(id).inserted else {
            // Followed since before there was a page: the page has yet to hear of it.
            if !told.contains(id), let data = card.pushToken { tell(id, Self.hex(data), deadline) }
            return
        }
        // A card from an earlier run of the app may have its token already.
        if let data = card.pushToken { tell(id, Self.hex(data), deadline) }
        Task { [weak self] in
            for await data in card.pushTokenUpdates { self?.tell(id, Self.hex(data), deadline) }
        }
        Task { [weak self] in
            for await state in card.activityStateUpdates where state == .ended || state == .dismissed {
                self?.watching.remove(id)
                self?.told.remove(id)
                self?.say?("countdownEnded", ["id": id])
                break
            }
        }
    }

    private func tell(_ id: String, _ token: String, _ deadline: Double) {
        if let say { told.insert(id); say("countdownToken", ["id": id, "token": token, "deadline": deadline]) }
        hand("countdown_card", ["p_id": id, "p_token": token, "p_deadline": deadline])
    }

    // Straight to the server, with no page and nobody signed in: the key is what lets it. Three
    // tries, inside the few seconds iOS gives. No token is ever written to a log.
    private func hand(_ what: String, _ body: [String: Any]) {
        guard let to = Self.server, let anon = to["anon"], let key = to["key"], !key.isEmpty,
              let url = URL(string: (to["url"] ?? "") + "/rest/v1/rpc/" + what) else { return }
        var ask = URLRequest(url: url, timeoutInterval: 8)
        ask.httpMethod = "POST"
        ask.setValue("application/json", forHTTPHeaderField: "Content-Type")
        ask.setValue(anon, forHTTPHeaderField: "apikey")
        ask.httpBody = try? JSONSerialization.data(withJSONObject: body.merging(["p_key": key]) { $1 })
        let job = UIApplication.shared.beginBackgroundTask(withName: what)
        Task { @MainActor in
            for wait in [0, 2, 5] as [UInt64] {
                try? await Task.sleep(nanoseconds: wait * 1_000_000_000)
                if let (_, r) = try? await URLSession.shared.data(for: ask), let code = (r as? HTTPURLResponse)?.statusCode, code < 500 { break }
            }
            UIApplication.shared.endBackgroundTask(job)
        }
    }
}
#endif
