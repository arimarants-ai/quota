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
    // From 8pm on a day still owed, the time left counts down.
    var lastHoursNow: Bool { snap.signedIn && due && !done && date >= lastHours(on: date) }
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
        case .lastHours: return "MascotLastHours"
        case .done, .rest: return "MascotDone"
        case .morning, .signedOut: return "MascotMorning"
        }
    }
    // A new colour every day; the last hours are always hot orange.
    var tone: Tone { moment == .lastHours ? urgentTone : toneOfDay(date) }

    var status: String {
        if !snap.signedIn { return "Open Quota" }
        if !due { return "Rest day" }
        return done ? "Done today" : "Not posted yet"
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
        return StreakEntry(date: when, snap: s)
    }
}

struct StreakProvider: TimelineProvider {
    func placeholder(in context: Context) -> StreakEntry { .sample() }

    func getSnapshot(in context: Context, completion: @escaping (StreakEntry) -> Void) {
        completion(context.isPreview ? .sample() : StreakEntry(date: Date(), snap: readSnapshot()))
    }

    // Four moments a day change what the widget says without the app saying anything: now,
    // the last hours at 8pm, the last call at 10:15pm (the lock screen's), and midnight. The
    // app reloads it whenever it knows more.
    func getTimeline(in context: Context, completion: @escaping (Timeline<StreakEntry>) -> Void) {
        let now = Date(), snap = readSnapshot(), end = midnight(after: now)
        var dates = [now]
        if lastHours(on: now) > now { dates.append(lastHours(on: now)) }
        if lastCall(on: now) > now { dates.append(lastCall(on: now)) }
        dates.append(end)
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
            HStack(alignment: .top, spacing: 2) {
                VStack(alignment: .leading, spacing: -4) {
                    clock(entry).font(.system(size: size * 0.78, weight: .black, design: .rounded))
                    Text("left").font(.system(size: size * 0.4, weight: .heavy, design: .rounded))
                }
                .foregroundStyle(ink).lineLimit(1).minimumScaleFactor(0.5).widgetAccentable()
                Sparks(color: ink).rotationEffect(.degrees(60))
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
        case .lastHours: return Text(entry.snap.left.isEmpty ? "Post your proof" : "\(entry.snap.left) left")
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
        case .lastHours: return entry.snap.streak > 0 ? "Keep your \(entry.snap.streak) \(entry.snap.unit) streak" : nil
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
        case .lastHours: return Text("Hurry!")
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
                .foregroundStyle(entry.moment == .lastHours ? urgentTone.bottom : nearBlack)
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
    var owed: Bool { entry.snap.signedIn && entry.due && !(entry.fresh && entry.snap.cdLeft == 0) && !(entry.done && entry.snap.cdLeft == nil) }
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
        return entry.lastHoursNow ? "MascotLastHours" : "MascotPartway"
    }

    var words: some View {
        VStack(alignment: .leading, spacing: 5) {
            if !entry.snap.signedIn {
                Spacer(minLength: 0)
                Text("Open Quota").font(.system(size: 22, weight: .black, design: .rounded)).foregroundStyle(ink).widgetAccentable()
            } else if !owed {
                if family != .systemMedium { MascotBox(name: art, confetti: entry.due) }
                StreakLine(entry: entry, size: 34)
                Badge(text: Text(entry.due ? "\(Image(systemName: "checkmark")) Done today" : "Rest day"), size: 14)
            } else {
                Text(big).font(.system(size: 30, weight: .black, design: .rounded))
                    .foregroundStyle(ink).lineLimit(1).minimumScaleFactor(0.5).widgetAccentable()
                if !under.isEmpty {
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
                Badge(text: timeLeft(entry), size: 15)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    var body: some View {
        if family == .systemMedium {
            HStack(spacing: 10) {
                words
                MascotBox(name: art, confetti: entry.snap.signedIn && entry.due && !owed)
                    .frame(width: 128)
                    .padding(.vertical, -6).padding(.trailing, -6)
            }
        } else {
            words
        }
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
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

// ---- Previews: every widget in every size, in light and dark. The colours do not follow
// the phone on purpose; the dark ones are there to check nothing changes or breaks.
struct QuotaWidgetPreviews: PreviewProvider {
    static let moments: [StreakEntry.Moment] = [.morning, .partway, .lastHours, .done]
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
            ForEach([WidgetFamily.systemSmall, .systemMedium], id: \.self) { family in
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
        }
    }
}
