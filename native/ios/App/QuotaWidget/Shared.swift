import SwiftUI
import WidgetKit

// The app and the widgets share one App Group. The app writes what the home screen says
// about today into it every time it loads; the widgets only ever read.
let appGroup = "group.app.hitquota.quota"
let quotaGreen = Color(red: 11 / 255, green: 90 / 255, blue: 52 / 255)
let quotaBright = Color(red: 34 / 255, green: 197 / 255, blue: 94 / 255)
let quotaWarn = Color(red: 251 / 255, green: 146 / 255, blue: 60 / 255)

struct Snapshot: Codable {
    var signedIn = false
    var streak = 0
    var day = ""        // yyyy-MM-dd the app wrote this on, in the person's own time
    var due = true      // a quota is expected today (not a rest day)
    var done = false
    var left = ""       // "50 pushups"
    var crew = ""       // "Sam and Maya are done"
    var dueDays: [Int] = []   // weekdays anything is expected, 0 is Sunday
    var unit = "day"    // what the streak counts: "day", or "week", "month" or "year"
    // Newer than the first widgets. An app from before them sends none of these, and the
    // widgets then draw the way they always did; nil is how they tell.
    var posted: Bool? = nil     // anything posted towards any group today, a 0 included
    var cdLeft: Int? = nil      // the Countdown widget: how much of the first short quota is left (0: nothing owed)
    // The same with its decimals, when the app sends them. cdLeft stays whole, rounded up: the
    // first widgets read it as an Int and could read nothing at all if it were 3.25.
    var cdLeftExact: Double? = nil
    var cdMetric = ""           // "pushups"
    var cdGroup = ""            // "Mornings"
    var cdPct: Double = 0       // how far in, 0 to 1
    // Every goal owed today, in the order the Countdown widget shows them (unfinished first).
    // nil from an app that sends none: the Countdown then draws the old way, from cd*.
    var goals: [Goal]? = nil

    init(signedIn: Bool = false, streak: Int = 0, day: String = "", posted: Bool? = nil) {
        self.signedIn = signedIn; self.streak = streak; self.day = day; self.posted = posted
    }

    // Every key optional: signed out sends almost nothing, and an older app sends fewer.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        signedIn = try c.decodeIfPresent(Bool.self, forKey: .signedIn) ?? false
        streak = try c.decodeIfPresent(Int.self, forKey: .streak) ?? 0
        day = try c.decodeIfPresent(String.self, forKey: .day) ?? ""
        due = try c.decodeIfPresent(Bool.self, forKey: .due) ?? true
        done = try c.decodeIfPresent(Bool.self, forKey: .done) ?? false
        left = try c.decodeIfPresent(String.self, forKey: .left) ?? ""
        crew = try c.decodeIfPresent(String.self, forKey: .crew) ?? ""
        dueDays = try c.decodeIfPresent([Int].self, forKey: .dueDays) ?? []
        unit = try c.decodeIfPresent(String.self, forKey: .unit) ?? "day"
        posted = try c.decodeIfPresent(Bool.self, forKey: .posted)
        cdLeft = try c.decodeIfPresent(Int.self, forKey: .cdLeft)
        cdLeftExact = try? c.decodeIfPresent(Double.self, forKey: .cdLeftExact)
        cdMetric = try c.decodeIfPresent(String.self, forKey: .cdMetric) ?? ""
        cdGroup = try c.decodeIfPresent(String.self, forKey: .cdGroup) ?? ""
        cdPct = min(1, max(0, try c.decodeIfPresent(Double.self, forKey: .cdPct) ?? 0))
        // A list that will not read is no list: the rest of the day still draws.
        goals = try? c.decodeIfPresent([Goal].self, forKey: .goals)
    }

    var cdLeftText: String { amountText(cdLeftExact, cdLeft ?? 0) }
}

// One goal owed today: a quota of one group. Every key optional, so a later app can add more.
struct Goal: Codable, Hashable {
    var group = ""      // "Mornings"
    var metric = ""     // "pushups"
    var target = 0      // 60
    var left = 0        // 20; 0 when done
    var done = false
    // The same two with their decimals, when the app sends them; the whole ones are rounded up.
    var targetExact: Double? = nil
    var leftExact: Double? = nil

    init(group: String = "", metric: String = "", target: Int = 0, left: Int = 0, done: Bool = false) {
        self.group = group; self.metric = metric; self.target = target; self.left = left; self.done = done
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        group = (try? c.decodeIfPresent(String.self, forKey: .group)) ?? ""
        metric = (try? c.decodeIfPresent(String.self, forKey: .metric)) ?? ""
        target = max(0, (try? c.decodeIfPresent(Int.self, forKey: .target)) ?? 0)
        left = max(0, (try? c.decodeIfPresent(Int.self, forKey: .left)) ?? 0)
        done = (try? c.decodeIfPresent(Bool.self, forKey: .done)) ?? (left == 0 && target > 0)
        targetExact = try? c.decodeIfPresent(Double.self, forKey: .targetExact)
        leftExact = try? c.decodeIfPresent(Double.self, forKey: .leftExact)
    }

    var leftText: String { amountText(leftExact, left) }
    var targetText: String { amountText(targetExact, target) }

    // How far in, 0 to 1.
    var pct: Double {
        if done { return 1 }
        let whole = targetExact ?? Double(target), still = leftExact ?? Double(left)
        guard whole > 0 else { return 0 }
        return min(1, max(0, (whole - still) / whole))
    }
}

// 3.25, 3.5 and 3: two decimals at most, and none that say nothing.
func amountText(_ exact: Double?, _ whole: Int) -> String {
    guard let exact, exact.isFinite, exact >= 0, exact < 1e12 else { return String(whole) }
    let hundredths = Int((exact * 100).rounded())
    let rest = hundredths % 100
    if rest == 0 { return String(hundredths / 100) }
    let tail = rest % 10 == 0 ? String(rest / 10) : (rest < 10 ? "0\(rest)" : String(rest))
    return "\(hundredths / 100).\(tail)"
}

func readSnapshot() -> Snapshot {
    guard let data = UserDefaults(suiteName: appGroup)?.data(forKey: "widget"),
          let snap = try? JSONDecoder().decode(Snapshot.self, from: data) else { return Snapshot() }
    return snap
}

func dayString(_ date: Date) -> String {
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "yyyy-MM-dd"
    return f.string(from: date)
}

func midnight(after date: Date) -> Date {
    let cal = Calendar.current
    return cal.date(byAdding: .day, value: 1, to: cal.startOfDay(for: date)) ?? date.addingTimeInterval(86_400)
}

// When the last call starts: an hour and three quarters before midnight. The lock screen
// widgets, the Live Activity and the notification still go by this one.
func lastCall(on date: Date) -> Date {
    Calendar.current.date(bySettingHour: 22, minute: 15, second: 0, of: date) ?? date
}

// The line of the day, and which of the fourteen pictures goes with it: the same for
// everybody on the same date, all fourteen in turn. The page works it out the same way
// (lineOfDay in index.html): the local date's day number since 1 January 1970, mod 14.
let motivationLines = [
    "Consistency is key.", "Crush the day.", "Proof or it didn't happen.", "Today counts.", "One post. That's all.",
    "Your crew's watching.", "Small reps, big streak.", "Show up today.", "Done beats perfect.", "Future you says thanks.",
    "Easy day? Still counts.", "Keep it rolling.", "Breathe. Then go.", "You vs. yesterday.",
]

// Days since 1 January 1970 of the local date: what the line, the picture and the colour
// of the day all turn on.
func dayNumber(_ date: Date) -> Int {
    let d = Calendar.current.dateComponents([.year, .month, .day], from: date)
    var utc = Calendar(identifier: .gregorian)
    utc.timeZone = TimeZone(identifier: "UTC") ?? .current
    let start = utc.date(from: DateComponents(year: d.year, month: d.month, day: d.day)) ?? date
    return Int(floor(start.timeIntervalSince1970 / 86_400))
}

func motivationIndex(_ date: Date) -> Int { ((dayNumber(date) % 14) + 14) % 14 }

func motivationLine(_ date: Date) -> String { motivationLines[motivationIndex(date)] }

// "MascotMotivation01" to "MascotMotivation14".
func motivationArt(_ date: Date) -> String { String(format: "MascotMotivation%02d", motivationIndex(date) + 1) }

// ---- Colour. Bright, and the same whether the phone is in light or dark mode. Each
// background carries the text colour that passes WCAG AA (4.5:1) at both ends of its
// gradient; the numbers after each are those two ratios.
func hex(_ v: UInt32) -> Color {
    Color(red: Double(v >> 16 & 0xFF) / 255, green: Double(v >> 8 & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
}
let nearBlack = hex(0x0B0C0E)

struct Tone {
    let top: Color, bottom: Color, ink: Color
    // A white sticker edge round the mascot, for a background close to its own green.
    var sticker = false
    var fill: LinearGradient { LinearGradient(colors: [top, bottom], startPoint: .topLeading, endPoint: .bottomTrailing) }
}

let palette = [
    Tone(top: hex(0xFFA41B), bottom: hex(0xFF7B00), ink: nearBlack),  // orange 9.9, 7.5
    Tone(top: hex(0xFF5FA8), bottom: hex(0xF0287F), ink: nearBlack),  // hot pink 6.9, 5.0
    Tone(top: hex(0x5CCBFF), bottom: hex(0x249BFF), ink: nearBlack),  // sky blue 10.7, 6.7
    Tone(top: hex(0x8B4DFF), bottom: hex(0x5B21B6), ink: .white),     // purple 4.6, 9.0
    Tone(top: hex(0xFFDF4A), bottom: hex(0xFFBE0B), ink: nearBlack),  // yellow 14.8, 11.8
    // The logo's green, the deep half of its ring: the half white text passes on.
    Tone(top: hex(0x188549), bottom: hex(0x0B5A34), ink: .white, sticker: true),  // brand green 4.7, 8.3
    Tone(top: hex(0xFF8A7A), bottom: hex(0xFF5A4E), ink: nearBlack),  // coral 8.5, 6.4
    Tone(top: hex(0x3FE0F0), bottom: hex(0x00AFD6), ink: nearBlack),  // aqua 12.2, 7.6
]
// The last hours: hot orange to red. 6.8, 4.7.
let urgentTone = Tone(top: hex(0xFF6A2B), bottom: hex(0xE83A0C), ink: nearBlack)

// The end of a day still owed gets hotter stage by stage (quotaStage). Stage 1 is the last
// hours as they always were. The last one is near black, where the green Q's black outline
// would vanish, so it gets the white sticker edge.
let stageTones = [
    urgentTone,
    Tone(top: hex(0xFF7A00), bottom: hex(0xF04A00), ink: nearBlack),           // 2 orange 7.5, 5.3
    Tone(top: hex(0xDE2A0A), bottom: hex(0xB3170B), ink: .white),              // 3 red-orange 4.7, 6.9
    Tone(top: hex(0xD90D2B), bottom: hex(0x9E0018), ink: .white),              // 4 red 5.2, 8.5
    Tone(top: hex(0x5C0010), bottom: hex(0x1A0006), ink: .white, sticker: true), // 5 black-red 14.4, 20.1
]
// Stage 0 or anything out of range reads as the last hours.
func stageTone(_ stage: Int) -> Tone { stageTones[min(max(stage, 1), 5) - 1] }
// The yellow the last stage shouts in: 10.9 and 15.2 on its background.
let shoutYellow = hex(0xFFDF4A)

// A new colour every day. Eight colours and fourteen poses, so a pose comes round on a
// different colour each time.
func toneOfDay(_ date: Date) -> Tone { palette[((dayNumber(date) % palette.count) + palette.count) % palette.count] }

// ---- The little extras, drawn rather than baked into the pictures

// A mascot from the asset catalog. In iOS 18's tinted and clear looks it stays in full colour.
// On a green day it gets a white sticker edge: its silhouette in white, nudged out in eight
// directions behind it, so the green Q does not sink into the green background.
struct Mascot: View {
    let name: String
    @Environment(\.mascotSticker) var sticker
    var body: some View {
        ZStack {
            if sticker {
                ForEach(0..<8, id: \.self) { i in
                    let a = Double(i) * .pi / 4
                    Image(name).resizable().renderingMode(.template).scaledToFit()
                        .foregroundStyle(.white)
                        .offset(x: 2.5 * cos(a), y: 2.5 * sin(a))
                }
            }
            art
        }
    }
    @ViewBuilder var art: some View {
        if #available(iOS 18.0, *) {
            Image(name).resizable().widgetAccentedRenderingMode(.fullColor).scaledToFit()
        } else {
            Image(name).resizable().scaledToFit()
        }
    }
}

private struct MascotStickerKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
    var mascotSticker: Bool {
        get { self[MascotStickerKey.self] }
        set { self[MascotStickerKey.self] = newValue }
    }
}

// White pill with dark text: readable on every background.
struct Badge: View {
    let text: Text
    var size: CGFloat = 13
    var body: some View {
        text
            .font(.system(size: size, weight: .heavy, design: .rounded))
            .foregroundStyle(nearBlack)
            .lineLimit(1).minimumScaleFactor(0.6)
            .padding(.horizontal, size * 0.7).padding(.vertical, size * 0.3)
            .background(Capsule().fill(.white))
    }
}

// Three dashes fanning out, the "look at me" lines next to a big number.
struct Sparks: View {
    var color: Color
    var body: some View {
        ZStack {
            ForEach(0..<3) { i in
                Capsule().fill(color).frame(width: 3, height: 8)
                    .offset(y: -9)
                    .rotationEffect(.degrees(Double(i - 1) * 42))
            }
        }
        .frame(width: 22, height: 22)
    }
}

// Sparkles, and confetti on a day that is done. Sits behind the mascot only, never the words.
struct Celebration: View {
    var confetti = false
    @Environment(\.widgetRenderingMode) var mode
    private static let bits: [(x: CGFloat, y: CGFloat, color: Color, angle: Double, round: Bool)] = [
        (0.06, 0.18, .white, 20, false), (0.92, 0.10, hex(0xFFDF4A), -30, false), (0.22, 0.04, hex(0x5CCBFF), 50, true),
        (0.98, 0.55, .white, 70, true), (0.03, 0.62, hex(0xFF5FA8), -15, false), (0.70, 0.02, .white, 10, false),
        (0.45, 0.10, hex(0xFFA41B), 35, true), (0.86, 0.86, hex(0x8B4DFF), -45, false),
    ]
    var body: some View {
        GeometryReader { g in
            ZStack {
                if mode == .fullColor && confetti {
                    ForEach(0..<Self.bits.count, id: \.self) { i in
                        let b = Self.bits[i]
                        Group {
                            if b.round { Circle().fill(b.color).frame(width: 6, height: 6) }
                            else { RoundedRectangle(cornerRadius: 1.5).fill(b.color).frame(width: 4, height: 10) }
                        }
                        .rotationEffect(.degrees(b.angle))
                        .position(x: g.size.width * b.x, y: g.size.height * b.y)
                    }
                }
                Image(systemName: "sparkle").font(.system(size: 14, weight: .bold)).foregroundStyle(.white)
                    .position(x: g.size.width * 0.12, y: g.size.height * 0.30)
                Image(systemName: "sparkle").font(.system(size: 9, weight: .bold)).foregroundStyle(.white.opacity(0.9))
                    .position(x: g.size.width * 0.88, y: g.size.height * 0.24)
            }
        }
    }
}

// A mascot in its own box, with the extras behind it. The box is reserved: words never go in it.
struct MascotBox: View {
    let name: String
    var confetti = false
    var body: some View {
        Mascot(name: name)
            .background(Celebration(confetti: confetti))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// The Quota ring, drawn rather than shipped as an image so it is sharp at every size.
struct Mark: View {
    var color = quotaBright
    var body: some View {
        GeometryReader { geo in
            Circle()
                .trim(from: 0.08, to: 0.92)
                .rotation(.degrees(-60))
                .stroke(color, style: StrokeStyle(lineWidth: max(2, geo.size.width * 0.2), lineCap: .round))
        }
        .aspectRatio(1, contentMode: .fit)
    }
}

extension View {
    // iOS 17 asks every widget for a background; iOS 16 has no such modifier.
    @ViewBuilder func widgetBackground(_ color: Color) -> some View {
        if #available(iOS 17.0, *) {
            containerBackground(for: .widget) { color }
        } else {
            background(color)
        }
    }

    // A colour background for the home screen widgets. iOS 16 gives a widget no margins of
    // its own, so the words get them here.
    @ViewBuilder func widgetBackground(_ tone: Tone) -> some View {
        if #available(iOS 17.0, *) {
            containerBackground(for: .widget) { tone.fill }.environment(\.mascotSticker, tone.sticker)
        } else {
            padding(16).background(tone.fill).environment(\.mascotSticker, tone.sticker)
        }
    }
}
