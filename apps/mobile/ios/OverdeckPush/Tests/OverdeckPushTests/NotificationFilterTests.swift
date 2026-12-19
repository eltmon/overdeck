import Foundation
import OverdeckPush
import XCTest

/// tests/fixtures/phone-push/filter-cases.json (PAN-6649 WI-1, D-11), read the same way the Vitest
/// parity test (tests/unit/lib/push/phone-filter-fixture.test.ts) checks every case against
/// `notificationAllowed`, so both languages agree on every row.
private struct FilterFixtureCase {
    let name: String
    let prefsJSON: Any
    let kind: String
    let tag: String
    let category: String
    let now: Date
    let allowed: Bool
}

final class NotificationFilterTests: XCTestCase {
    private func loadFixture() throws -> [FilterFixtureCase] {
        // file → OverdeckPushTests → Tests → OverdeckPush → ios → mobile → apps → repo root
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<7 { root = root.deletingLastPathComponent() }
        let url = root.appendingPathComponent("tests/fixtures/phone-push/filter-cases.json")
        guard FileManager.default.fileExists(atPath: url.path) else {
            XCTFail("missing fixture \(url.path): copy tests/fixtures/phone-push beside apps/mobile")
            throw CocoaError(.fileNoSuchFile)
        }
        let data = try Data(contentsOf: url)
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rawCases = json["cases"] as? [[String: Any]]
        else {
            XCTFail("filter-cases.json has an unexpected shape")
            throw CocoaError(.fileReadCorruptFile)
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return try rawCases.map { entry in
            guard let name = entry["name"] as? String,
                  let kind = entry["kind"] as? String,
                  let tag = entry["tag"] as? String,
                  let category = entry["category"] as? String,
                  let nowString = entry["now"] as? String,
                  let now = formatter.date(from: nowString),
                  let allowed = entry["allowed"] as? Bool
            else {
                XCTFail("malformed fixture case: \(entry)")
                throw CocoaError(.fileReadCorruptFile)
            }
            return FilterFixtureCase(name: name, prefsJSON: entry["prefs"] ?? NSNull(), kind: kind, tag: tag, category: category, now: now, allowed: allowed)
        }
    }

    func testEveryFixtureCaseMatchesCategoryAndAllowed() throws {
        let cases = try loadFixture()
        XCTAssertGreaterThan(cases.count, 0)
        for c in cases {
            XCTAssertEqual(NotificationFilter.category(kind: c.kind, tag: c.tag), c.category, c.name)
            let prefs = NotificationPrefs.decode(jsonObject: c.prefsJSON)
            XCTAssertEqual(NotificationFilter.allowed(prefs, category: c.category, now: c.now), c.allowed, c.name)
        }
    }

    func testSuppressionEnabledReadsABooleanInfoKey() throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent("NotificationFilterTests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: base) }

        func bundle(_ name: String, value: Bool?) throws -> Bundle {
            let dir = base.appendingPathComponent(name)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            var plist: [String: Any] = ["CFBundleIdentifier": "ai.overdeck.notificationfiltertests.\(name)"]
            if let value { plist[NotificationFilter.infoKey] = value }
            let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
            try data.write(to: dir.appendingPathComponent("Info.plist"))
            return try XCTUnwrap(Bundle(url: dir))
        }

        XCTAssertTrue(NotificationFilter.suppressionEnabled(try bundle("true", value: true)))
        XCTAssertFalse(NotificationFilter.suppressionEnabled(try bundle("false", value: false)))
        XCTAssertFalse(NotificationFilter.suppressionEnabled(try bundle("missing", value: nil)))
    }
}
