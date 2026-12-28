import Foundation

public enum TimestampParser {
    private static let timezoneSuffixRegex = try! NSRegularExpression(
        pattern: #"(?:[zZ]|[+-]\d{2}:?\d{2})$"#
    )

    public static func parse(_ value: String) -> Date? {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let normalized = normalize(trimmed)

        if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(normalized) {
            return date
        }
        if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: false).parse(normalized) {
            return date
        }
        return nil
    }

    private static func normalize(_ value: String) -> String {
        // WHY: SQLite stores offset-free UTC timestamps with a space separator; normalize to UTC ISO-8601 to match frontend/src/lib/format.ts.
        if value.contains(" ") && !value.contains("T") {
            let replaced = value.replacingOccurrences(of: " ", with: "T")
            return hasExplicitTimezone(replaced) ? replaced : "\(replaced)Z"
        }
        if value.contains("T") && !hasExplicitTimezone(value) {
            return "\(value)Z"
        }
        return value
    }

    private static func hasExplicitTimezone(_ value: String) -> Bool {
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        return timezoneSuffixRegex.firstMatch(in: value, range: range) != nil
    }
}
