import Foundation

/// The mirrored notification preferences in the Keychain (PAN-6649 D-7 to D-9). The app writes it
/// through `OverdeckKeys.mirrorNotificationPrefs`; the NotificationService extension reads it.
public enum NotificationPrefsStore {
    public static let account = "notificationPrefs"

    public struct Invalid: Error {}

    /// The decoded prefs from `group`, or nil when absent, unreadable or invalid (never throws: D-4).
    public static func load(group: String?) -> NotificationPrefs? {
        // `try? KeychainStore.get` yields `String??`; flatten so a thrown error and a missing item
        // both read as nil.
        guard let json = (try? KeychainStore.get(account, group: group)) ?? nil else { return nil }
        return NotificationPrefs.decode(json)
    }

    /// Writes `json` to `group`; throws `Invalid` (writing nothing) when it does not decode, else
    /// any `KeychainStore.Failure`.
    public static func store(_ json: String, group: String?) throws {
        guard NotificationPrefs.decode(json) != nil else { throw Invalid() }
        try KeychainStore.set(account, json, group: group)
    }
}
