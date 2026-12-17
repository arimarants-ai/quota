import Foundation
#if canImport(ActivityKit)
import ActivityKit
#endif

// How hard the end of a day still owed pushes, from the minutes left until midnight:
//   1  20:00 to 22:15   the last hours (home screen only; the lock screen card is not up yet)
//   2  22:15 to 23:00   finish your goal
//   3  23:00 to 23:30   FINISH NOW
//   4  23:30 to 23:55   only minutes left
//   5  23:55 to 00:00   LAST CHANCE
//   0  any other time
// Counted back from the deadline rather than read off the clock, so the phone, the page
// (quotaStage in index.html) and the server (quota_stage in schema.sql, stageAt in
// liveactivity/message.ts) agree without any of them needing a time zone. The same five
// numbers in all four places; test/native.test.mjs checks that they still match.
func quotaStage(at now: Date, deadline: Date) -> Int {
    let m = deadline.timeIntervalSince(now) / 60
    if m <= 0 || m > 240 { return 0 }
    if m > 105 { return 1 }
    if m > 60 { return 2 }
    if m > 30 { return 3 }
    if m > 5 { return 4 }
    return 5
}

// The moments a stage starts, for a widget's timeline: 20:00, 22:15, 23:00, 23:30, 23:55.
func stageStarts(before deadline: Date) -> [Date] {
    [240, 105, 60, 30, 5].map { deadline.addingTimeInterval(-Double($0) * 60) }
}

#if canImport(ActivityKit)
// What the end-of-day countdown knows. The app starts it and the widget extension draws
// it, so this one file is compiled into both. Plain numbers and strings only, because a
// push from the server fills in the same thing (supabase/functions/liveactivity).
@available(iOS 16.1, *)
struct QuotaActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var streak: Int
        var left: String
        var crew: String
        var done: Bool
        // What the streak counts: "day", or "week", "month" or "year" for a group that is not
        // judged a day at a time.
        var unit: String = "day"
        // Which stage above to draw. An app or a push from before the stages sends none: 0,
        // which the card draws as 2, the stage it has always started on.
        var stage: Int = 0

        init(streak: Int, left: String, crew: String, done: Bool, unit: String = "day", stage: Int = 0) {
            self.streak = streak; self.left = left; self.crew = crew; self.done = done; self.unit = unit; self.stage = stage
        }

        // Every key optional: a card started by an older app, or a push that leaves a key
        // out, still decodes instead of the update being thrown away.
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            streak = try c.decodeIfPresent(Int.self, forKey: .streak) ?? 0
            left = try c.decodeIfPresent(String.self, forKey: .left) ?? ""
            crew = try c.decodeIfPresent(String.self, forKey: .crew) ?? ""
            done = try c.decodeIfPresent(Bool.self, forKey: .done) ?? false
            unit = try c.decodeIfPresent(String.self, forKey: .unit) ?? "day"
            stage = try c.decodeIfPresent(Int.self, forKey: .stage) ?? 0
        }
    }
    // Midnight where the person is, in seconds since 1970.
    var deadline: Double
    var deadlineDate: Date { Date(timeIntervalSince1970: deadline) }
}
#endif
