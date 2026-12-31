import XCTest

/// Needs a server at localhost:8080 and the friend from e2e/apps/friend.mjs, who is in a call.
final class CallTests: XCTestCase {
    private struct Heard: Decodable {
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

    @MainActor
    func testCallGoesOnInTheBackground() async throws {
        try await callInTheBackground([:])
    }

    @MainActor
    func testWithoutSilence() async throws {
        try await callInTheBackground(["NO_SILENCE": "1"])
    }

    @MainActor
    func testZRealMicrophone() async throws {
        try await callInTheBackground(["REAL": "1"])
    }

    @MainActor
    private func callInTheBackground(_ environment: [String: String]) async throws {
        let app = XCUIApplication()
        app.launchEnvironment = environment
        if environment["REAL"] == nil { app.launchEnvironment["TEST_MICROPHONE"] = "1" }
        app.launch()
        let page = app.webViews.firstMatch

        // The second test finds the app signed in.
        let menu = page.buttons["Channels"]
        if !menu.waitForExistence(timeout: 20) {
            let name = try find(page.textFields["Name"], "name")
            keep("sign-in")
            name.tap()
            name.typeText("phone")
            let password = try find(page.secureTextFields["Password"], "password")
            password.tap()
            password.typeText("correct horse battery\n")
            _ = try find(menu, "menu")
        }
        // iPhones may offer to keep the password.
        let later = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Not Now"]
        if later.waitForExistence(timeout: 5) { later.tap() }
        if app.buttons["Not Now"].exists { app.buttons["Not Now"].tap() }
        menu.tap()
        try find(page.buttons["Lounge"].firstMatch, "channel").tap()
        let join = try find(page.buttons["Join voice"].firstMatch, "button to join")
        join.tap()
        try await pause(10)
        keep("call")
        try await expectSound("on screen")

        XCUIDevice.shared.press(.home)
        try await pause(30)
        keep("background")
        try await expectSound("in the background")

        app.activate()
        try await pause(15)
        keep("back")
        try await expectSound("back on screen")
        app.terminate()
        // Until the server notices that we are gone.
        try await pause(10)
    }
}
