import Foundation

public enum UsageWindowRange {
    public static func localDateString(_ date: Date, calendar: Calendar = .current) -> String {
        let components = calendar.dateComponents([.year, .month, .day], from: date)
        let year = components.year ?? 0
        let month = components.month ?? 1
        let day = components.day ?? 1
        return String(format: "%04d-%02d-%02d", year, month, day)
    }

    public static func range(
        for kind: UsageWindowKind,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> DateRange {
        let offsetDays: Int
        switch kind {
        case .today: offsetDays = 0
        case .sevenDays: offsetDays = -6
        case .thirtyDays: offsetDays = -29
        }
        let start = calendar.date(byAdding: .day, value: offsetDays, to: now) ?? now
        return DateRange(
            from: localDateString(start, calendar: calendar),
            to: localDateString(now, calendar: calendar)
        )
    }

    public static func allRanges(
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> [UsageWindowKind: DateRange] {
        var result: [UsageWindowKind: DateRange] = [:]
        for kind in UsageWindowKind.allCases {
            result[kind] = range(for: kind, now: now, calendar: calendar)
        }
        return result
    }
}
