import XCTest

/// Needs a server at localhost:8080 and the friend from e2e/apps/iphone-friend.mjs, who is in a call.
final class CallTests: XCTestCase {
    private struct Heard: Decodable {
        /// How many are in the call.
        let people: Int
        let packets: Double
        let energy: Double
        /// Signs the phone in.
        let session: String
    }

    /// What the friend has heard of us so far.
    private func heard() async throws -> Heard {
        let (data, _) = try await URLSession.shared.data(from: URL(string: "http://localhost:9000")!)
        return try JSONDecoder().decode(Heard.self, from: data)
    }

    private func pause(_ seconds: Int) async throws {
        try await Task.sleep(for: .seconds(seconds))
    }

    private func expectSound(_ what: String) async throws {
        let before = try await heard()
        try await pause(10)
        let now = try await heard()
        print("\(what): \(now.packets - before.packets) packets, energy \(now.energy - before.energy)")
        XCTAssertGreaterThan(now.packets - before.packets, 100, what)
        XCTAssertGreaterThan(now.energy - before.energy, 0.0001, what)
    }

    @MainActor
    private func keep(_ name: String) {
        let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        picture.name = name
        picture.lifetime = .keepAlways
        add(picture)
    }

    private struct Missing: Error {
        let what: String
    }

    /// Simulators can be very slow.
    @MainActor
    private func find(_ element: XCUIElement, _ what: String) throws -> XCUIElement {
        if element.waitForExistence(timeout: 90) { return element }
        keep("without \(what)")
        throw Missing(what: what)
    }

    @MainActor
    func testCallGoesOnInTheBackground() async throws {
        let app = XCUIApplication()
        app.launchEnvironment["TEST_MICROPHONE"] = "1"
        app.launchEnvironment["TEST_SESSION"] = try await heard().session
        app.launch()
        let page = app.webViews.firstMatch
        let menu = try find(page.buttons["Channels"], "menu")
        menu.tap()
        let channel = page.buttons["Lounge"].firstMatch
        if !channel.waitForExistence(timeout: 30) {
            // Slow simulators can lose a tap, as they lose letters. This shows whether it was that.
            keep("after the first tap")
            print("The menu did not open: \(app.debugDescription)")
            menu.tap()
        }
        try find(channel, "channel").tap()
        try find(page.buttons["Join voice"].firstMatch, "button to join").press(forDuration: 1)
        try await pause(10)
        keep("call")
        try await expectSound("on screen")

        // Simulators do not let WebKit use the microphone here, unlike real iPhones: only those have
        // the entitlement for it. So this only shows that the app and the connection keep going.
        XCUIDevice.shared.press(.home)
        try await pause(90)
        keep("background")
        let inCall = try await heard().people
        XCTAssertEqual(inCall, 2, "still in the call")

        // The page turns the microphone on again.
        app.activate()
        try await pause(5)
        keep("back")
        try await expectSound("back on screen")
    }
}
