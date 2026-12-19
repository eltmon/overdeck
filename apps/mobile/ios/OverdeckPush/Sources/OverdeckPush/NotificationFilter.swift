import Foundation

/// The phone's notification preferences as the app mirrors them for the NotificationService extension
/// (packages/contracts/src/phone-notifications.ts `PhoneNotificationPreferences`, PAN-6649 D-5).
public struct NotificationPrefs: Equatable {
    public enum Pause: Equatable {
        case indefinite
        case until(Date)
    }

    public let pause: Pause?
    public let muted: Set<String>

    public init(pause: Pause?, muted: Set<String>) {
        self.pause = pause
        self.muted = muted
    }

    private static let fractionalFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let plainFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private static func parseDate(_ string: String) -> Date? {
        fractionalFormatter.date(from: string) ?? plainFormatter.date(from: string)
    }

    /// The prefs, or nil for anything `parsePhoneNotificationPreferences` rejects (D-5).
    public static func decode(_ json: String) -> NotificationPrefs? {
        guard let data = json.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data)
        else { return nil }
        return decode(jsonObject: object)
    }

    /// Same, from an already-parsed JSON value (used by the tests' fixture).
    public static func decode(jsonObject: Any) -> NotificationPrefs? {
        guard let dict = jsonObject as? [String: Any] else { return nil }
        // JSONSerialization bridges both numbers and booleans to NSNumber; reject a Boolean `v`.
        guard let v = dict["v"] as? NSNumber,
              CFGetTypeID(v as CFTypeRef) != CFBooleanGetTypeID(),
              v.doubleValue == 1
        else { return nil }
        // A missing `pause` key reads as Swift `nil` from the dictionary subscript; an explicit
        // JSON `null` reads as `NSNull`, so the two cases are distinguishable here.
        guard let pauseValue = dict["pause"] else { return nil }
        let pause: Pause?
        if pauseValue is NSNull {
            pause = nil
        } else if let pauseDict = pauseValue as? [String: Any] {
            guard let untilValue = pauseDict["until"] else { return nil }
            if untilValue is NSNull {
                pause = .indefinite
            } else if let untilString = untilValue as? String, let date = parseDate(untilString) {
                pause = .until(date)
            } else {
                return nil
            }
        } else {
            return nil
        }
        guard let mutedArray = dict["muted"] as? [Any] else { return nil }
        let muted = Set(mutedArray.compactMap { $0 as? String }.filter { NotificationFilter.categories.contains($0) })
        return NotificationPrefs(pause: pause, muted: muted)
    }
}

/// The phone-side copy of `notificationAllowed` (PAN-6649 D-3, D-6, D-10).
public enum NotificationFilter {
    public static let categories: Set<String> = ["question", "plan", "permission", "finished", "failed", "stopped"]
    public static let infoKey = "OverdeckNotificationFiltering"

    /// What a phone's notification-type switches act on, derived from an older machine's `kind` and
    /// `tag` (PAN-6649 D-3; a newer machine's payload carries no category and is derived the same way).
    public static func category(kind: String, tag: String) -> String {
        switch kind {
        case "test": return "test"
        case "summary": return "summary"
        case "question": return "question"
        case "approval":
            if tag.hasPrefix("plan:") { return "plan" }
            if tag.hasPrefix("perm:") { return "permission" }
            return "summary"
        case "finished": return "finished"
        case "failed": return tag.hasPrefix("dead:") ? "stopped" : "failed"
        default: return "summary"
        }
    }

    /// Whether a notification of `category` may show, given `prefs` at `now` (mirrors
    /// `notificationAllowed`, packages/contracts/src/phone-notifications.ts).
    public static func allowed(_ prefs: NotificationPrefs?, category: String, now: Date) -> Bool {
        guard let prefs else { return true }
        if category == "test" { return true }
        if let pause = prefs.pause {
            switch pause {
            case .indefinite:
                return false
            case .until(let until):
                if until > now { return false }
            }
        }
        if category == "summary" { return true }
        return !prefs.muted.contains(category)
    }

    /// Whether this build carries the filtering gate (D-10); off until Apple grants the entitlement.
    public static func suppressionEnabled(_ bundle: Bundle = .main) -> Bool {
        bundle.object(forInfoDictionaryKey: infoKey) as? Bool == true
    }
}
