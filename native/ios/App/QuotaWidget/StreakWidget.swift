import SwiftUI
import WidgetKit

struct StreakEntry: TimelineEntry {
    let date: Date
    let snap: Snapshot

    // What the app last said is only about today if it said it today. After midnight the
    // new day has nothing posted yet, whatever yesterday looked like.
    var fresh: Bool { snap.day == dayString(date) }
    // A day the app has not been opened on yet: the week's pattern says whether it counts.
    var due: Bool {
        if fresh { return snap.due }
        let weekday = Calendar.current.component(.weekday, from: date) - 1
        return snap.dueDays.isEmpty || snap.dueDays.contains(weekday)
    }
    var done: Bool { fresh && snap.done }
    var late: Bool { snap.signedIn && due && !done && date >= lastCall(on: date) }
    var end: Date { midnight(after: date) }

    // ---- the moments the home screen widgets draw
    // An app older than the moments sends no "posted"; that reads as nothing posted yet.
    var posted: Bool { fresh && (snap.posted ?? false) }
    // From 8pm on a day still owed, the time left counts down, and gets louder in four steps
    // to midnight (quotaStage). 0 on a day that is done, not due, or before 8pm.
    var stage: Int { snap.signedIn && due && !done ? quotaStage(at: date, deadline: end) : 0 }
    var lastHoursNow: Bool { stage > 0 }
    enum Moment { case signedOut, morning, partway, lastHours, done, rest }
    var moment: Moment {
        if !snap.signedIn { return .signedOut }
        if done { return .done }
        if !due { return .rest }
        if lastHoursNow { return .lastHours }
        return posted ? .partway : .morning
    }
    var art: String {
        switch moment {
        case .partway: return "MascotPartway"
        case .lastHours: return homeArt(stage)
        case .done, .rest: return "MascotDone"
        case .morning, .signedOut: return "MascotMorning"
        }
    }
    // A new colour every day; the last hours hotter at every stage.
    var tone: Tone { moment == .lastHours ? stageTone(stage) : toneOfDay(date) }

    var status: String {
        if !snap.signedIn { return "Open Quota" }
        if !due { return "Rest day" }
        return done ? "Done today" : "Not posted yet"
    }
}

// The home screen's mascot at each stage of the last hours. Never the one the lock screen
// card shows at the same stage (lockArt in QuotaLiveActivity.swift): the two sit side by side.
func homeArt(_ stage: Int) -> String {
    switch stage {
    case 2: return "MascotMotivation07"   // sweating it
    case 3: return "MascotMotivation04"   // pointing at you, cross
    case 4: return "MascotMotivation12"   // running
    case 5: return "MascotMotivation02"   // stamping on the calendar
    default: return "MascotLastHours"     // checking the watch
    }
}

// The big caps line over the clock, from stage 3 on. Stage 2 says it in the pill instead.
func homeShout(_ stage: Int) -> String? {
    switch stage {
    case 3: return "FINISH NOW"
    case 4: return "HURRY!"
    case 5: return "LAST CHANCE"
    default: return nil
    }
}

// What the "Add Widget" gallery and the redacted placeholder show: a real-looking day.
extension StreakEntry {
    static func sample(_ moment: Moment = .partway, at date: Date = Date()) -> StreakEntry {
        let hour = moment == .lastHours ? 20 : 14
        let when = Calendar.current.date(bySettingHour: hour, minute: 2, second: 0, of: date) ?? date
        var s = Snapshot(signedIn: moment != .signedOut, streak: moment == .done ? 15 : 14, day: dayString(when), posted: moment != .morning)
        s.done = moment == .done
        s.due = moment != .rest
        s.left = "20 pushups"
        s.crew = "Sam and Maya are done"
        s.cdLeft = moment == .done ? 0 : 20
        s.cdMetric = "pushups"
        s.cdGroup = "Mornings"
        s.cdPct = 0.6
        s.goals = moment == .done ? sampleGoals.map { Goal(group: $0.group, metric: $0.metric, target: $0.target, left: 0, done: true) } : sampleGoals
        return StreakEntry(date: when, snap: s)
    }

    // Three goals, as the gallery and the app's widget sheet show them.
    static let sampleGoals = [
        Goal(group: "Mornings", metric: "pushups", target: 60, left: 20),
        Goal(group: "Reading", metric: "pages", target: 40, left: 15),
        Goal(group: "Cold plunge", metric: "dip", target: 1, left: 1),
    ]

    // The sample day with the first `count` goals, the first `finished` of them done (the
    // app sends unfinished first, so a finished one moves to the end).
    static func goalsSample(_ count: Int, finished: Int = 0, at date: Date = Date()) -> StreakEntry {
        var s = sample(.partway, at: date).snap
        let picked = Array(sampleGoals.prefix(count))
        let done = picked.prefix(finished).map { Goal(group: $0.group, metric: $0.metric, target: $0.target, left: 0, done: true) }
        s.goals = Array(picked.dropFirst(finished)) + done
        s.done = finished > 0
        return StreakEntry(date: sample(.partway, at: date).date, snap: s)
    }

    // A day still owed at a stage of the last hours: 20:02, 22:20, 23:10, 23:40, 23:57.
    static func stageSample(_ stage: Int, at date: Date = Date()) -> StreakEntry {
        let at = [1: (20, 2), 2: (22, 20), 3: (23, 10), 4: (23, 40), 5: (23, 57)][stage] ?? (20, 2)
        let base = sample(.lastHours, at: date)
        let when = Calendar.current.date(bySettingHour: at.0, minute: at.1, second: 0, of: date) ?? date
        return StreakEntry(date: when, snap: base.snap)
    }
}

struct StreakProvider: TimelineProvider {
    func placeholder(in context: Context) -> StreakEntry { .sample() }

    func getSnapshot(in context: Context, completion: @escaping (StreakEntry) -> Void) {
        completion(context.isPreview ? .sample() : StreakEntry(date: Date(), snap: readSnapshot()))
    }

    // The moments a day changes what the widget says without the app saying anything: now,
    // each stage of the last hours (8pm, and 10:15pm, the lock screen's last call, then 11pm,
    // 11:30pm and 11:55pm), and midnight. So it gets louder on its own with Quota shut. The
    // app reloads it whenever it knows more, and a day that is done draws done at every one.
    func getTimeline(in context: Context, completion: @escaping (Timeline<StreakEntry>) -> Void) {
        let now = Date(), snap = readSnapshot(), end = midnight(after: now)
        let dates = [now] + stageStarts(before: end).filter { $0 > now } + [end]
        completion(Timeline(entries: dates.map { StreakEntry(date: $0, snap: snap) }, policy: .after(end.addingTimeInterval(60))))
    }
}

// The time to midnight, counting down on its own.
func clock(_ entry: StreakEntry) -> Text {
    Text(timerInterval: entry.date...max(entry.date, entry.end), countsDown: true).monospacedDigit()
}
// "3:58:12 left" as one Text, so it never spreads across the widget.
func timeLeft(_ entry: StreakEntry) -> Text { clock(entry) + Text(" left") }

// "14 day streak", the number big.
struct StreakLine: View {
    let entry: StreakEntry
    var size: CGFloat
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Text("\(entry.snap.streak)").font(.system(size: size, weight: .black, design: .rounded))
            Text("\(entry.snap.unit) streak").font(.system(size: size * 0.36, weight: .heavy, design: .rounded))
        }
        .lineLimit(1).minimumScaleFactor(0.5)
        .foregroundStyle(entry.tone.ink)
        .widgetAccentable()
    }
}

// ---- Streak: the day as it stands, in three sizes
struct DailyCard: View {
    let entry: StreakEntry
    let family: WidgetFamily
    var ink: Color { entry.tone.ink }

    // The big words at the top: the time left in the last hours, the streak otherwise.
    @ViewBuilder func headline(_ size: CGFloat) -> some View {
        switch entry.moment {
        case .signedOut:
            Text("Start your streak")
                .font(.system(size: size * 0.5, weight: .black, design: .rounded))
                .foregroundStyle(ink).lineLimit(2).minimumScaleFactor(0.6).widgetAccentable()
        case .lastHours:
            // The shout over the clock from stage 3, and the clock biggest from stage 4.
            let s = entry.stage
            HStack(alignment: .top, spacing: 2) {
                VStack(alignment: .leading, spacing: -4) {
                    if let shout = homeShout(s) {
                        Text(shout).font(.system(size: size * 0.42, weight: .black, design: .rounded))
                            .foregroundStyle(s == 5 ? shoutYellow : ink)
                            .padding(.bottom, 4)
                    }
                    clock(entry).font(.system(size: size * (s >= 4 ? 0.92 : 0.78), weight: .black, design: .rounded))
                    if s < 3 { Text("left").font(.system(size: size * 0.4, weight: .heavy, design: .rounded)) }
                }
                .foregroundStyle(ink).lineLimit(1).minimumScaleFactor(0.5).widgetAccentable()
                Sparks(color: s == 5 ? shoutYellow : ink).rotationEffect(.degrees(60))
            }
        default:
            HStack(alignment: .center, spacing: 2) {
                StreakLine(entry: entry, size: size)
                if entry.moment == .done { Sparks(color: ink).rotationEffect(.degrees(60)) }
            }
        }
    }

    // The white pill under it.
    var badge: Text {
        switch entry.moment {
        case .signedOut: return Text("Open Quota")
        case .morning: return Text("Let's go!")
        case .partway: return Text(entry.snap.left.isEmpty ? "Not done yet" : "\(entry.snap.left) left")
        case .lastHours:
            switch entry.stage {
            case 2: return Text("Finish your goal")
            case 3, 4: return Text(entry.snap.left.isEmpty ? "POST YOUR PROOF" : "\(entry.snap.left.uppercased()) LEFT")
            case 5: return Text("POST NOW")
            default: return Text(entry.snap.left.isEmpty ? "Post your proof" : "\(entry.snap.left) left")
            }
        case .done: return Text("\(Image(systemName: "checkmark")) Done today")
        case .rest: return Text("Rest day")
        }
    }

    var body: some View {
        switch family {
        case .systemMedium: medium
        case .systemLarge: large
        default: small
        }
    }

    // Words at the top, the mascot in the space left under them.
    var small: some View {
        VStack(alignment: .leading, spacing: 6) {
            headline(38)
            Badge(text: badge, size: 12)
            MascotBox(name: entry.art, confetti: entry.moment == .done)
                .padding(.bottom, -8).padding(.trailing, -6)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    // Words on the left, the mascot on the right in a box of its own.
    var medium: some View {
        HStack(spacing: 8) {
            ViewThatFits(in: .vertical) {
                mediumText(extra: true)
                mediumText(extra: false)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            MascotBox(name: entry.art, confetti: entry.moment == .done)
                .frame(width: 128)
                .padding(.vertical, -6).padding(.trailing, -6)
        }
    }

    func mediumText(extra: Bool) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            headline(46)
            Badge(text: badge, size: 14)
            if extra, let line = mediumExtra {
                Text(line).font(.system(size: 13, weight: .bold, design: .rounded))
                    .foregroundStyle(ink).lineLimit(2).minimumScaleFactor(0.8).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    var mediumExtra: String? {
        switch entry.moment {
        case .lastHours:
            let n = entry.snap.streak, u = entry.snap.unit
            guard n > 0 else { return entry.stage >= 2 ? "Today still counts" : nil }
            switch entry.stage {
            case 2: return "Don't lose your \(n) \(u) streak"
            case 3: return "Your \(n) \(u) streak ends at midnight"
            case 4: return "Minutes left to keep \(n) \(u)\(n == 1 ? "" : "s")"
            case 5: return "Post now or lose \(n) \(u)\(n == 1 ? "" : "s")"
            default: return "Keep your \(n) \(u) streak"
            }
        case .signedOut: return nil
        default: return entry.snap.crew.isEmpty ? motivationLine(entry.date) : entry.snap.crew
        }
    }

    // The mascot big in the middle; the streak above, the day's details in a card below.
    var large: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center) {
                headline(54)
                Spacer(minLength: 0)
                Badge(text: largeBadge, size: 14)
            }
            MascotBox(name: entry.art, confetti: entry.moment == .done)
            VStack(alignment: .leading, spacing: 6) {
                if entry.moment != .signedOut {
                    row("target", goalLine)
                    row("clock.fill", stillOwed ? timeLeft(entry) : Text(entry.moment == .rest ? "Back tomorrow" : "Safe until midnight"))
                }
                Text(entry.moment == .signedOut ? "Open Quota to start" : motivationLine(entry.date))
                    .font(.system(size: 14, weight: .heavy, design: .rounded)).foregroundStyle(nearBlack.opacity(0.75))
                    .lineLimit(1).minimumScaleFactor(0.7)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(.white.opacity(0.92)))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    // The card below already says what is left, so the pill up top just cheers.
    var largeBadge: Text {
        switch entry.moment {
        case .partway: return Text("Keep going!")
        case .lastHours:
            if entry.stage < 3 { return Text("Hurry!") }
            return entry.snap.streak > 0 ? Text("\(Image(systemName: "flame.fill")) \(entry.snap.streak)") : Text("GO!")
        default: return badge
        }
    }

    var stillOwed: Bool { ([.morning, .partway, .lastHours] as [StreakEntry.Moment]).contains(entry.moment) }

    var goalLine: Text {
        switch entry.moment {
        case .done: return Text("Proof is in")
        case .rest: return Text("Rest day")
        default: return Text(entry.snap.left.isEmpty ? "Not posted yet" : "\(entry.snap.left) left")
        }
    }

    func row(_ icon: String, _ text: Text) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon).font(.system(size: 14, weight: .bold))
                .foregroundStyle(entry.moment == .lastHours ? stageTone(entry.stage).bottom : nearBlack)
                .frame(width: 18)
            text.font(.system(size: 17, weight: .heavy, design: .rounded)).foregroundStyle(nearBlack)
                .lineLimit(1).minimumScaleFactor(0.6)
        }
    }
}

struct StreakWidgetView: View {
    @Environment(\.widgetFamily) var family
    let entry: StreakEntry

    var body: some View {
        Group {
            switch family {
            case .accessoryCircular: circular
            case .accessoryRectangular: rectangular
            case .accessoryInline: inline
            default: DailyCard(entry: entry, family: family).widgetBackground(entry.tone)
            }
        }
        .widgetURL(URL(string: tapRecords ? "hitquota://record" : "hitquota://open"))
    }

    // The home screen ones go to recording from the last hours; the lock screen ones from the
    // last call, as before.
    var tapRecords: Bool {
        switch family {
        case .accessoryCircular, .accessoryRectangular, .accessoryInline: return entry.late
        default: return entry.moment == .lastHours
        }
    }

    var circular: some View {
        ZStack {
            AccessoryWidgetBackground()
            Circle().trim(from: 0, to: entry.done ? 1 : 0.0001)
                .rotation(.degrees(-90))
                .stroke(style: StrokeStyle(lineWidth: 3, lineCap: .round))
                .padding(2)
            VStack(spacing: -2) {
                Text("\(entry.snap.streak)").font(.system(size: 20, weight: .bold, design: .rounded)).minimumScaleFactor(0.6)
                Text("days").font(.system(size: 10, weight: .medium))
            }
        }
        .widgetBackground(.clear)
    }

    var rectangular: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text("\(entry.snap.streak) \(entry.snap.unit) streak").font(.system(size: 15, weight: .bold))
            if entry.late {
                HStack(spacing: 3) {
                    Text(timerInterval: entry.date...entry.end, countsDown: true).monospacedDigit()
                    Text("left to post")
                }
                .font(.system(size: 13, weight: .medium))
            } else {
                Text(entry.status).font(.system(size: 13, weight: .medium))
            }
            if entry.late, !entry.snap.left.isEmpty {
                Text(entry.snap.left).font(.system(size: 12)).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetBackground(.clear)
    }

    var inline: some View {
        Text(entry.done ? "\(entry.snap.streak) \(entry.snap.unit) streak · done" : "\(entry.snap.streak) \(entry.snap.unit) streak · \(entry.status.lowercased())")
            .widgetBackground(.clear)
    }
}

struct StreakWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "QuotaStreak", provider: StreakProvider()) { entry in
            StreakWidgetView(entry: entry)
        }
        .configurationDisplayName("Streak")
        .description("Your streak, and whether today's proof is in.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

// ---- Motivation: one picture, its line and its colour a day, all fourteen in turn
// Changes only at midnight, so its timeline is now and midnight and nothing in between.
struct DayProvider: TimelineProvider {
    func placeholder(in context: Context) -> StreakEntry { .sample() }

    func getSnapshot(in context: Context, completion: @escaping (StreakEntry) -> Void) {
        completion(context.isPreview ? .sample() : StreakEntry(date: Date(), snap: readSnapshot()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<StreakEntry>) -> Void) {
        let now = Date(), snap = readSnapshot(), end = midnight(after: now)
        completion(Timeline(entries: [StreakEntry(date: now, snap: snap), StreakEntry(date: end, snap: snap)],
                            policy: .after(end.addingTimeInterval(60))))
    }
}

struct MotivationCard: View {
    let entry: StreakEntry
    let family: WidgetFamily
    var tone: Tone { toneOfDay(entry.date) }

    func line(_ size: CGFloat, lines: Int) -> some View {
        Text(motivationLine(entry.date))
            .font(.system(size: size, weight: .black, design: .rounded))
            .foregroundStyle(tone.ink).lineLimit(lines).minimumScaleFactor(0.7)
            .fixedSize(horizontal: false, vertical: true)
            .widgetAccentable()
    }

    @ViewBuilder var streak: some View {
        if entry.snap.signedIn {
            Badge(text: Text("\(Image(systemName: "flame.fill")) \(entry.snap.streak) \(entry.snap.unit) streak"), size: 12)
        }
    }

    var body: some View {
        if family == .systemMedium {
            // Mascot on the left in its own box, the line big on the right.
            HStack(spacing: 10) {
                MascotBox(name: motivationArt(entry.date))
                    .frame(width: 136)
                    .padding(.vertical, -6).padding(.leading, -6)
                VStack(alignment: .leading, spacing: 8) {
                    line(24, lines: 3)
                    streak
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        } else {
            // Mascot on top, the line under it.
            VStack(alignment: .leading, spacing: 4) {
                MascotBox(name: motivationArt(entry.date))
                    .padding(.top, -6)
                ViewThatFits(in: .vertical) {
                    VStack(alignment: .leading, spacing: 4) { line(16, lines: 2); streak }
                    line(16, lines: 2)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }
}

struct MotivationWidgetView: View {
    @Environment(\.widgetFamily) var family
    let entry: StreakEntry

    var body: some View {
        MotivationCard(entry: entry, family: family)
            .widgetBackground(toneOfDay(entry.date))
            .widgetURL(URL(string: "hitquota://open"))
    }
}

struct MotivationWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "QuotaMotivation", provider: DayProvider()) { entry in
            MotivationWidgetView(entry: entry)
        }
        .configurationDisplayName("Motivation")
        .description("A new line every day, and your streak under it.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

// ---- Countdown: what is left today, and the time left to do it in
// The clock runs on its own; the timeline only has to turn the day over.
struct CountdownCard: View {
    let entry: StreakEntry
    let family: WidgetFamily
    var ink: Color { entry.tone.ink }

    // Something still owed today, by the app's last word on it. An app from before this sends
    // no number, and then the line the Streak widget shows stands in for it.
    var owed: Bool {
        if let g = goals { return g.contains { !$0.done } }
        return entry.snap.signedIn && entry.due && !(entry.fresh && entry.snap.cdLeft == 0) && !(entry.done && entry.snap.cdLeft == nil)
    }
    // Every goal owed today, when the app sent them for today. nil (an older app, signed out,
    // a day the app has not been opened on, a rest day): the old single-goal layout.
    var goals: [Goal]? {
        guard entry.snap.signedIn, entry.fresh, entry.due, let g = entry.snap.goals, !g.isEmpty else { return nil }
        return g
    }
    var big: String {
        guard entry.fresh else { return "Not posted yet" }
        if let n = entry.snap.cdLeft, n > 0 { return "\(n) left" }
        return entry.snap.left.isEmpty ? "Not posted yet" : "\(entry.snap.left) left"
    }
    var under: String {
        guard entry.fresh, entry.snap.cdLeft != nil else { return "" }
        return [entry.snap.cdMetric, entry.snap.cdGroup].filter { !$0.isEmpty }.joined(separator: " \u{00B7} ")
    }
    var art: String {
        if !entry.snap.signedIn { return "MascotMorning" }
        if !owed { return "MascotDone" }
        return entry.lastHoursNow ? homeArt(entry.stage) : "MascotPartway"
    }

    var words: some View {
        VStack(alignment: .leading, spacing: 5) {
            if !entry.snap.signedIn {
                Spacer(minLength: 0)
                Text("Open Quota").font(.system(size: 22, weight: .black, design: .rounded)).foregroundStyle(ink).widgetAccentable()
            } else if !owed {
                if family != .systemMedium { MascotBox(name: art, confetti: entry.due) }
                StreakLine(entry: entry, size: 34)
                Badge(text: goals != nil ? Text("\(Image(systemName: "checkmark")) All goals done today")
                      : Text(entry.due ? "\(Image(systemName: "checkmark")) Done today" : "Rest day"), size: 14)
            } else {
                // From 10:15pm a line over the number, louder each stage. A small widget has no
                // room for it and the metric line both, so there it stands in for that line.
                if let shout = countShout(entry.stage) {
                    Text(shout).font(.system(size: 13, weight: .black, design: .rounded))
                        .foregroundStyle(entry.stage == 5 ? shoutYellow : ink).lineLimit(1).minimumScaleFactor(0.7)
                        .widgetAccentable()
                }
                Text(big).font(.system(size: 30, weight: .black, design: .rounded))
                    .foregroundStyle(ink).lineLimit(1).minimumScaleFactor(0.5).widgetAccentable()
                if !under.isEmpty, family == .systemMedium || countShout(entry.stage) == nil {
                    Text(under).font(.system(size: 12, weight: .bold, design: .rounded)).foregroundStyle(ink).lineLimit(1)
                }
                if entry.fresh && entry.snap.cdLeft != nil {
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule().fill(ink.opacity(0.18))
                            Capsule().fill(ink).frame(width: max(8, geo.size.width * CGFloat(entry.snap.cdPct)))
                        }
                    }
                    .frame(height: 8)
                    .padding(.top, 2)
                }
                if family == .systemMedium { Spacer(minLength: 0) } else { MascotBox(name: art).padding(.vertical, 2) }
                Badge(text: timeLeft(entry), size: entry.stage >= 4 ? 18 : 15)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    // The old medium: words on the left, the mascot in a box on the right.
    var oldMedium: some View {
        HStack(spacing: 10) {
            words
            MascotBox(name: art, confetti: entry.snap.signedIn && entry.due && !owed)
                .frame(width: 128)
                .padding(.vertical, -6).padding(.trailing, -6)
        }
    }

    var body: some View {
        if let g = goals {
            switch family {
            case .systemLarge: large(g)
            case .systemMedium:
                if owed { medium(g) } else { oldMedium }
            default:
                if owed { small(g) } else { words }
            }
        } else if family == .systemMedium {
            oldMedium
        } else {
            words
        }
    }

    // ---- Several goals (an app that sends `goals`). The big one is the first unfinished;
    // the lines under it are the others in the app's order, finished ones included.
    func split(_ g: [Goal]) -> (big: Goal?, rest: [Goal]) {
        guard let i = g.firstIndex(where: { !$0.done }) else { return (nil, g) }
        var rest = g
        rest.remove(at: i)
        return (g[i], rest)
    }

    func bar(_ pct: Double, height: CGFloat) -> some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(ink.opacity(0.18))
                Capsule().fill(ink).frame(width: pct > 0 ? max(height, geo.size.width * CGFloat(pct)) : 0)
            }
        }
        .frame(height: height)
    }

    // The line over the big number from 10:15pm, louder each stage.
    @ViewBuilder func shoutLine(_ size: CGFloat) -> some View {
        if let shout = countShout(entry.stage) {
            Text(shout).font(.system(size: size, weight: .black, design: .rounded))
                .foregroundStyle(entry.stage == 5 ? shoutYellow : ink).lineLimit(1).minimumScaleFactor(0.7)
                .widgetAccentable()
        }
    }

    func bigLeft(_ goal: Goal, size: CGFloat) -> some View {
        Text("\(goal.left) left").font(.system(size: size, weight: .black, design: .rounded))
            .foregroundStyle(ink).lineLimit(1).minimumScaleFactor(0.5).widgetAccentable()
    }

    // One goal as a plain line: the group on the left, what is left (or Complete) on the
    // right, a thin bar under it.
    func goalRow(_ goal: Goal, large: Bool) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                rowName(goal, large: large).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 4)
                rowLeft(goal, large: large).lineLimit(1).fixedSize()
            }
            .foregroundStyle(ink)
            bar(goal.pct, height: large ? 4 : 3)
        }
    }

    // "Reading", and on a large widget "Reading · of 40 pages".
    func rowName(_ goal: Goal, large: Bool) -> Text {
        guard large else { return Text(goal.group).font(.system(size: 12.5, weight: .bold, design: .rounded)) }
        let of: String = goal.done ? "" : "of "
        let tail: String = " \u{00B7} " + of + String(goal.target) + " " + goal.metric
        return Text(goal.group).font(.system(size: 13, weight: .heavy, design: .rounded))
            + Text(tail).font(.system(size: 13, weight: .semibold, design: .rounded))
    }

    // "15 left", or "✓ Complete" for one that is done.
    func rowLeft(_ goal: Goal, large: Bool) -> Text {
        if goal.done {
            return Text("\(Image(systemName: "checkmark")) Complete").font(.system(size: large ? 12.5 : 12, weight: .heavy, design: .rounded))
        }
        return Text("\(goal.left) left").font(.system(size: large ? 14 : 12.5, weight: .black, design: .rounded))
    }

    // Small: one goal. The mascot goes before any words do, the time left after it.
    func small(_ g: [Goal]) -> some View {
        let goal = split(g).big ?? g[0]
        return ViewThatFits(in: .vertical) {
            smallGoal(goal, mascot: true, badge: true)
            smallGoal(goal, mascot: false, badge: true)
            smallGoal(goal, mascot: false, badge: false)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    func smallGoal(_ goal: Goal, mascot: Bool, badge: Bool) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .top, spacing: 4) {
                Text(goal.group).font(.system(size: 12, weight: .heavy, design: .rounded))
                    .foregroundStyle(ink.opacity(0.85)).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 0)
                if mascot { MascotBox(name: art).frame(width: 34, height: 34) }
            }
            bigLeft(goal, size: 30)
            // A small widget has no room for the shout and the metric line both.
            if countShout(entry.stage) != nil {
                shoutLine(12.5)
            } else {
                Text("of \(goal.target) \(goal.metric)").font(.system(size: 12.5, weight: .bold, design: .rounded))
                    .foregroundStyle(ink.opacity(0.9)).lineLimit(1).minimumScaleFactor(0.8)
            }
            Spacer(minLength: 0)
            bar(goal.pct, height: 8)
            if badge { Badge(text: timeLeft(entry), size: entry.stage >= 4 ? 15 : 13).padding(.top, 4) }
        }
    }

    // Medium (design B): the big goal on the left with up to two lines under it, the mascot
    // on the right. With no other goal, the time left sits where the lines would.
    func medium(_ g: [Goal]) -> some View {
        let parts = split(g), goal = parts.big ?? g[0], rows = Array(parts.rest.prefix(2))
        return HStack(alignment: .top, spacing: 4) {
            ViewThatFits(in: .vertical) {
                mediumGoal(goal, rows: rows)
                mediumGoal(goal, rows: Array(rows.prefix(1)))
                mediumGoal(goal, rows: [])
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            MascotBox(name: art)
                .frame(width: 88, height: 88)
                .padding(.top, -2).padding(.trailing, -2)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    func mediumGoal(_ goal: Goal, rows: [Goal]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            shoutLine(12)
            Text("\(goal.group) \u{00B7} \(goal.target) \(goal.metric)").font(.system(size: 12, weight: .heavy, design: .rounded))
                .foregroundStyle(ink.opacity(0.85)).lineLimit(1).truncationMode(.tail)
            bigLeft(goal, size: 34).padding(.top, 2)
            bar(goal.pct, height: 8)
            Spacer(minLength: 6)
            if rows.isEmpty {
                Badge(text: timeLeft(entry), size: entry.stage >= 4 ? 16 : 14)
            } else {
                VStack(alignment: .leading, spacing: 9) {
                    ForEach(0..<rows.count, id: \.self) { i in goalRow(rows[i], large: false) }
                }
                .padding(.trailing, 2)
            }
        }
    }

    // Large (new): the big goal with a big mascot on top, the time left, then up to two lines.
    // All done: the streak big, the pill, and every goal as a Complete line.
    func large(_ g: [Goal]) -> some View {
        let parts = split(g), rows = Array(parts.rest.prefix(parts.big == nil ? 3 : 2))
        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 6) {
                if let goal = parts.big {
                    VStack(alignment: .leading, spacing: 3) {
                        shoutLine(14)
                        Text(goal.group).font(.system(size: 13, weight: .heavy, design: .rounded))
                            .foregroundStyle(ink.opacity(0.85)).lineLimit(1).truncationMode(.tail)
                        bigLeft(goal, size: 46)
                        Text("of \(goal.target) \(goal.metric)").font(.system(size: 14, weight: .bold, design: .rounded))
                            .foregroundStyle(ink.opacity(0.9)).lineLimit(1).minimumScaleFactor(0.8)
                            .padding(.bottom, 6)
                        bar(goal.pct, height: 10)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Quota").font(.system(size: 13, weight: .heavy, design: .rounded))
                            .foregroundStyle(ink.opacity(0.85))
                        StreakLine(entry: entry, size: 46)
                        Badge(text: Text("\(Image(systemName: "checkmark")) All goals done today"), size: 13)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                MascotBox(name: art, confetti: parts.big == nil)
                    .frame(width: 140, height: 140)
                    .padding(.vertical, -8).padding(.trailing, -8)
            }
            if parts.big != nil {
                Badge(text: timeLeft(entry), size: entry.stage >= 4 ? 17 : 15).padding(.top, 12)
            }
            Spacer(minLength: 8)
            VStack(alignment: .leading, spacing: 12) {
                ForEach(0..<rows.count, id: \.self) { i in goalRow(rows[i], large: true) }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

// The Countdown widget's line over the number at each stage from 10:15pm.
func countShout(_ stage: Int) -> String? {
    switch stage {
    case 2: return "Finish your goal"
    case 3: return "FINISH NOW"
    case 4: return "ALMOST OUT OF TIME"
    case 5: return "LAST CHANCE"
    default: return nil
    }
}

struct CountdownWidgetView: View {
    @Environment(\.widgetFamily) var family
    let entry: StreakEntry

    var body: some View {
        let card = CountdownCard(entry: entry, family: family)
        card
            .widgetBackground(entry.tone)
            .widgetURL(URL(string: card.owed ? "hitquota://record" : "hitquota://open"))
    }
}

struct CountdownWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "QuotaCountdown", provider: StreakProvider()) { entry in
            CountdownWidgetView(entry: entry)
        }
        .configurationDisplayName("Countdown")
        .description("What is left today, and the time left to do it.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

// ---- Previews: every widget in every size, in light and dark. The colours do not follow
// the phone on purpose; the dark ones are there to check nothing changes or breaks.
struct QuotaWidgetPreviews: PreviewProvider {
    static let moments: [StreakEntry.Moment] = [.morning, .partway, .lastHours, .done]
    struct GoalCase { let name: String; let count: Int; let finished: Int }
    static let goalCases = [
        GoalCase(name: "1 goal", count: 1, finished: 0),
        GoalCase(name: "2 goals", count: 2, finished: 0),
        GoalCase(name: "3 goals", count: 3, finished: 0),
        GoalCase(name: "big one finished", count: 3, finished: 1),
        GoalCase(name: "2 goals, one finished", count: 2, finished: 1),
    ]
    static var previews: some View {
        ForEach([ColorScheme.light, .dark], id: \.self) { scheme in
            ForEach([WidgetFamily.systemSmall, .systemMedium, .systemLarge], id: \.self) { family in
                ForEach(0..<moments.count, id: \.self) { i in
                    StreakWidgetView(entry: .sample(moments[i]))
                        .previewContext(WidgetPreviewContext(family: family))
                        .environment(\.colorScheme, scheme)
                        .previewDisplayName("Streak \(family) \(moments[i]) \(scheme)")
                }
            }
            ForEach([WidgetFamily.systemSmall, .systemMedium, .systemLarge], id: \.self) { family in
                ForEach(2...5, id: \.self) { s in
                    StreakWidgetView(entry: .stageSample(s))
                        .previewContext(WidgetPreviewContext(family: family))
                        .environment(\.colorScheme, scheme)
                        .previewDisplayName("Streak stage \(s) \(family) \(scheme)")
                }
            }
            ForEach([WidgetFamily.systemSmall, .systemMedium], id: \.self) { family in
                ForEach(2...5, id: \.self) { s in
                    CountdownWidgetView(entry: .stageSample(s))
                        .previewContext(WidgetPreviewContext(family: family))
                        .environment(\.colorScheme, scheme)
                        .previewDisplayName("Countdown stage \(s) \(family) \(scheme)")
                }
                MotivationWidgetView(entry: .sample())
                    .previewContext(WidgetPreviewContext(family: family))
                    .environment(\.colorScheme, scheme)
                    .previewDisplayName("Motivation \(family) \(scheme)")
                CountdownWidgetView(entry: .sample(.partway))
                    .previewContext(WidgetPreviewContext(family: family))
                    .environment(\.colorScheme, scheme)
                    .previewDisplayName("Countdown \(family) \(scheme)")
                CountdownWidgetView(entry: .sample(.lastHours))
                    .previewContext(WidgetPreviewContext(family: family))
                    .environment(\.colorScheme, scheme)
                    .previewDisplayName("Countdown last hours \(family) \(scheme)")
            }
            // The Countdown's goals, in every size: in progress, the big one finished, all done,
            // and one, two or three goals.
            ForEach([WidgetFamily.systemSmall, .systemMedium, .systemLarge], id: \.self) { family in
                ForEach(goalCases, id: \.name) { c in
                    CountdownWidgetView(entry: .goalsSample(c.count, finished: c.finished))
                        .previewContext(WidgetPreviewContext(family: family))
                        .environment(\.colorScheme, scheme)
                        .previewDisplayName("Countdown goals \(c.name) \(family) \(scheme)")
                }
                CountdownWidgetView(entry: .stageSample(3))
                    .previewContext(WidgetPreviewContext(family: family))
                    .environment(\.colorScheme, scheme)
                    .previewDisplayName("Countdown goals stage 3 \(family) \(scheme)")
                CountdownWidgetView(entry: .sample(.done))
                    .previewContext(WidgetPreviewContext(family: family))
                    .environment(\.colorScheme, scheme)
                    .previewDisplayName("Countdown goals all done \(family) \(scheme)")
            }
        }
    }
}
