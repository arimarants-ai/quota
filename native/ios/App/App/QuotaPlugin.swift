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
        Task {
            let running = Activity<QuotaActivityAttributes>.activities
            for old in running where old.attributes.deadline != deadline {
                await old.end(nil, dismissalPolicy: .immediate)
            }
            if let current = running.first(where: { $0.attributes.deadline == deadline }) {
                await current.update(content)
                await watch(current)
                return call.resolve(["started": true, "updated": true])
            }
            do {
                let activity = try Activity.request(attributes: QuotaActivityAttributes(deadline: deadline), content: content, pushType: .token)
                await watch(activity)
                call.resolve(["started": true])
            } catch {
                call.resolve(["started": false, "reason": error.localizedDescription])
            }
        }
    }

    // Each card's push token, as it arrives and every time Apple changes it, and the moment
    // the card goes (ended, or swiped away), so the page can tell the server to stop. Once per
    // card: a card already being watched from an earlier call is left alone.
    private static var watching = Set<String>()
    // On the main actor, as are the tasks it starts, so the set is only ever touched there.
    @available(iOS 16.2, *) @MainActor
    private func watch(_ activity: Activity<QuotaActivityAttributes>) {
        guard Self.watching.insert(activity.id).inserted else { return }
        let id = activity.id, deadline = activity.attributes.deadline
        let hex = { (data: Data) in data.map { String(format: "%02x", $0) }.joined() }
        // A card from an earlier run of the app may have its token already.
        if let data = activity.pushToken {
            notifyListeners("countdownToken", data: ["id": id, "token": hex(data), "deadline": deadline])
        }
        Task { [weak self] in
            for await data in activity.pushTokenUpdates {
                self?.notifyListeners("countdownToken", data: ["id": id, "token": hex(data), "deadline": deadline])
            }
        }
        Task { [weak self] in
            for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
                Self.watching.remove(id)
                self?.notifyListeners("countdownEnded", data: ["id": id])
                break
            }
        }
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
