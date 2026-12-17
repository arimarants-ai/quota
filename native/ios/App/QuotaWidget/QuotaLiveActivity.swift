import ActivityKit
import SwiftUI
import WidgetKit

// The end-of-day countdown: on the lock screen and in the Dynamic Island from 10:15pm until
// today's proof is in. The clock counts down on its own. A Live Activity cannot change on its
// own otherwise, so each stage (quotaStage) arrives as an update: from the app every minute
// while it is open, and from the server's push (supabase/functions/liveactivity) while it
// is shut.
@available(iOS 16.2, *)
struct QuotaLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: QuotaActivityAttributes.self) { context in
            let tone = context.state.done ? toneOfDay(Date()) : stageTone(lockStage(context.state, end: context.attributes.deadlineDate))
            LockScreenCountdown(context: context)
                .activityBackgroundTint(tone.bottom)
                .activitySystemActionForegroundColor(tone.ink)
                .widgetURL(URL(string: "hitquota://record"))
        } dynamicIsland: { context in
            let end = context.attributes.deadlineDate
            let hot = islandColor(lockStage(context.state, end: end))
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Mark().frame(width: 16, height: 16)
                        Text(context.state.streak > 0 ? "\(context.state.streak) \(context.state.unit) streak" : "Day one")
                            .font(.system(size: 15, weight: .semibold))
                    }
                    .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Countdown(end: end, done: context.state.done)
                        .font(.system(size: 15, weight: .bold)).foregroundStyle(hot)
                        .padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(spacing: 8) {
                        if !context.state.done, let shout = lockShout(lockStage(context.state, end: end)) {
                            Text(shout).font(.system(size: 15, weight: .black, design: .rounded)).foregroundStyle(hot)
                        }
                        if !context.state.left.isEmpty {
                            Text(context.state.left).font(.system(size: 13)).foregroundStyle(.secondary)
                        }
                        if !context.state.done {
                            Link(destination: URL(string: "hitquota://record")!) {
                                Text("Record now")
                                    .font(.system(size: 15, weight: .semibold))
                                    .frame(maxWidth: .infinity).padding(.vertical, 10)
                                    .background(quotaGreen, in: RoundedRectangle(cornerRadius: 12))
                                    .foregroundStyle(.white)
                            }
                        }
                    }
                }
            } compactLeading: {
                Mark().frame(width: 16, height: 16).padding(.leading, 2)
            } compactTrailing: {
                Countdown(end: end, done: context.state.done)
                    .font(.system(size: 14, weight: .semibold)).foregroundStyle(hot)
                    .frame(minWidth: 60, maxWidth: 72)
            } minimal: {
                Mark().frame(width: 16, height: 16)
            }
            .widgetURL(URL(string: "hitquota://record"))
        }
    }
}

// A live countdown to midnight, or a tick once it is done. Never handed a range that ends
// before it starts, which is the one way Text(timerInterval:) crashes.
struct Countdown: View {
    let end: Date
    let done: Bool
    var now = Date()
    var body: some View {
        if done {
            Image(systemName: "checkmark")
        } else if end <= now {
            Text("0:00")
        } else {
            Text(timerInterval: now...end, countsDown: true).monospacedDigit().multilineTextAlignment(.trailing)
        }
    }
}

@available(iOS 16.2, *)
struct LockScreenCountdown: View {
    let context: ActivityViewContext<QuotaActivityAttributes>
    var body: some View {
        LockCard(state: context.state, end: context.attributes.deadlineDate, stale: context.isStale)
    }
}

// Which stage the card draws: what the last update said, never lower than what the clock
// says (so a late or missing push cannot leave it calmer than it should be), and never
// below 2, the stage the card starts on.
@available(iOS 16.1, *)
func lockStage(_ state: QuotaActivityAttributes.ContentState, end: Date, now: Date = Date()) -> Int {
    state.done ? 0 : min(5, max(2, state.stage, quotaStage(at: now, deadline: end)))
}

// The lock screen's mascot at each stage, never the home screen's at the same stage (homeArt).
// The small copies: a Live Activity has little memory to spare.
func lockArt(_ stage: Int) -> String {
    switch stage {
    case 3: return "MascotMotivation12Small"   // running
    case 4: return "MascotMotivation04Small"   // pointing at you, cross
    case 5: return "MascotMotivation05Small"   // one finger up: one chance
    default: return "MascotLastHoursSmall"     // checking the watch
    }
}

// The card's headline at each stage. Caps from stage 3.
func lockShout(_ stage: Int) -> String? {
    switch stage {
    case 2: return "Finish your goal."
    case 3: return "FINISH NOW"
    case 4: return "ONLY MINUTES LEFT!"
    case 5: return "LAST CHANCE"
    default: return nil
    }
}

// The countdown's colour in the Dynamic Island, which is always black.
func islandColor(_ stage: Int) -> Color {
    switch stage {
    case 3: return hex(0xFF6A2B)
    case 4, 5: return hex(0xFF453A)
    default: return quotaWarn
    }
}

// The lock screen card. Its own layout at every stage, never the home screen widget's:
//   2 orange, words left and the worried mascot right, as the card always was
//   3 red-orange, FINISH NOW big over the clock, the running mascot right
//   4 red, the mascot moves to the left and the clock is the biggest thing on it
//   5 near black, LAST CHANCE across the top in yellow, a white pill to post
// Done: the day's colour and the happy mascot. Words and mascot each in their own box, so
// the two never overlap.
@available(iOS 16.1, *)
struct LockCard: View {
    let state: QuotaActivityAttributes.ContentState
    let end: Date
    let stale: Bool
    var now = Date()

    var stage: Int { lockStage(state, end: end, now: now) }
    var over: Bool { !state.done && (stale || end <= now) }
    var tone: Tone { state.done ? toneOfDay(now) : stageTone(stage) }
    var more: String { [state.left, state.crew].filter { !$0.isEmpty }.joined(separator: " \u{00B7} ") }
    var atRisk: String { state.streak > 0 ? "\(state.streak) \(state.unit) streak at risk" : "Start your streak" }

    var body: some View {
        Group {
            if state.done || over { calm }
            else if stage == 5 { lastChance }
            else if stage == 4 { minutes }
            else { finish }
        }
        .padding(16)
        .foregroundStyle(tone.ink)
        .background(tone.fill)
        .environment(\.mascotSticker, tone.sticker)
    }

    func clock(_ size: CGFloat) -> some View {
        Countdown(end: end, done: state.done, now: now)
            .font(.system(size: size, weight: .black, design: .rounded))
            .lineLimit(1).minimumScaleFactor(0.6)
    }

    @ViewBuilder var bar: some View {
        let start = end.addingTimeInterval(-105 * 60)
        if start < end, now < end {
            ProgressView(timerInterval: start...end, countsDown: true) { EmptyView() } currentValueLabel: { EmptyView() }
                .tint(tone.ink)
        }
    }

    func art(_ name: String, _ side: CGFloat) -> some View {
        Mascot(name: name).frame(width: side, height: side).background(Celebration(confetti: state.done))
    }

    // Done, or the day over: as the card always was.
    var calm: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text(state.done ? "\(state.streak) \(state.unit) streak" : "Streak missed")
                    .font(.system(size: 14, weight: .heavy, design: .rounded)).lineLimit(1).minimumScaleFactor(0.7)
                VStack(alignment: .leading, spacing: 0) {
                    Text(state.done ? "Done for today" : "Today's over")
                        .font(.system(size: 12, weight: .bold, design: .rounded)).opacity(0.8)
                    clock(34)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            art(state.done ? "MascotDoneSmall" : "MascotLastHoursSmall", 84)
        }
    }

    // Stages 2 and 3: words on the left, the mascot on the right.
    var finish: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text(lockShout(stage) ?? "")
                    .font(.system(size: stage == 3 ? 26 : 16, weight: .black, design: .rounded))
                    .lineLimit(1).minimumScaleFactor(0.6)
                if stage == 2 {
                    Text(atRisk).font(.system(size: 12, weight: .bold, design: .rounded)).opacity(0.85).lineLimit(1)
                }
                clock(stage == 3 ? 40 : 34)
                bar
                if !more.isEmpty {
                    Text(more).font(.system(size: 12, weight: .bold, design: .rounded)).lineLimit(1).minimumScaleFactor(0.8)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            art(lockArt(stage), stage == 3 ? 92 : 84)
        }
    }

    // Stage 4: the mascot on the left, the clock at its biggest.
    var minutes: some View {
        HStack(alignment: .center, spacing: 10) {
            art(lockArt(4), 90)
            VStack(alignment: .leading, spacing: 2) {
                Text(lockShout(4) ?? "").font(.system(size: 17, weight: .black, design: .rounded)).lineLimit(1).minimumScaleFactor(0.6)
                clock(56)
                Text(state.left.isEmpty ? atRisk : "\(state.left) left \u{00B7} \(atRisk)")
                    .font(.system(size: 12, weight: .bold, design: .rounded)).lineLimit(1).minimumScaleFactor(0.7)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // Stage 5: the shout across the top, the clock and the mascot under it, a pill to post.
    var lastChance: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(lockShout(5) ?? "").font(.system(size: 30, weight: .black, design: .rounded))
                .foregroundStyle(shoutYellow).lineLimit(1).minimumScaleFactor(0.6)
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 6) {
                    clock(52)
                    Badge(text: Text(state.left.isEmpty ? "Post now" : "Post now \u{00B7} \(state.left) left"), size: 13)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                art(lockArt(5), 80)
            }
        }
    }
}
