import XCTest

/// Needs a server at localhost:8080 and the friend from e2e/apps/friend.mjs, who is in a call.
final class CallTests: XCTestCase {
    private struct Heard: Decodable {
        /// How many are in the call.
        let people: Int
        let packets: Double
        let energy: Double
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

    /// The keyboard of a simulator that has just started moves the page, explains itself and loses
    /// letters. So this starts over until everything is where it belongs.
    @MainActor
    private func signIn(_ app: XCUIApplication) throws {
        let page = app.webViews.firstMatch
        let password = "correct horse battery"
        for attempt in 1...5 {
            app.launch()
            let name = try find(page.textFields["Name"], "name")
            if attempt == 1 { keep("sign-in") }
            name.tap()
            let explained = app.buttons["Continue"]
            if explained.waitForExistence(timeout: 5) { explained.tap() }
            name.typeText("phone")
            let secret = try find(page.secureTextFields["Password"], "password")
            secret.tap()
            sleep(2)
            secret.typeText(password)
            keep("filled in")
            guard name.value as? String == "phone", (secret.value as? String)?.count == password.count else { continue }
            secret.typeText("\n")
            if page.buttons["Channels"].waitForExistence(timeout: 60) { return }
        }
        throw Missing(what: "sign-in")
    }

    @MainActor
    func testCallGoesOnInTheBackground() async throws {
        let app = XCUIApplication()
        app.launchEnvironment["TEST_MICROPHONE"] = "1"
        try signIn(app)
        let page = app.webViews.firstMatch
        // iPhones may offer to keep the password.
        for place in [XCUIApplication(bundleIdentifier: "com.apple.springboard"), app] {
            let later = place.buttons["Not Now"]
            if later.waitForExistence(timeout: 5) { later.tap() }
        }
        try find(page.buttons["Channels"], "menu").tap()
        try find(page.buttons["Lounge"].firstMatch, "channel").tap()
        try find(page.buttons["Join voice"].firstMatch, "button to join").tap()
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
