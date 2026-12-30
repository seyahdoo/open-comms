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

    @MainActor
    func testCallGoesOnInTheBackground() async throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["TEST_MICROPHONE"] = "1"
        app.launch()
        let page = app.webViews.firstMatch

        let name = page.textFields["Name"]
        XCTAssertTrue(name.waitForExistence(timeout: 60))
        keep("sign-in")
        name.tap()
        name.typeText("phone")
        let password = page.secureTextFields["Password"]
        password.tap()
        password.typeText("correct horse battery\n")

        let menu = page.buttons["Channels"]
        XCTAssertTrue(menu.waitForExistence(timeout: 30))
        // iPhones may offer to keep the password.
        let later = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Not Now"]
        if later.waitForExistence(timeout: 5) { later.tap() }
        if app.buttons["Not Now"].exists { app.buttons["Not Now"].tap() }
        menu.tap()
        let lounge = page.buttons["Lounge"].firstMatch
        XCTAssertTrue(lounge.waitForExistence(timeout: 10))
        lounge.tap()
        let join = page.buttons["Join voice"].firstMatch
        XCTAssertTrue(join.waitForExistence(timeout: 10))
        keep("before the call")
        join.tap()
        try await pause(10)
        keep("call")
        try await expectSound("on screen")

        XCUIDevice.shared.press(.home)
        try await pause(45)
        keep("background")
        try await expectSound("in the background")

        app.activate()
        try await pause(3)
        keep("back")
        try await expectSound("back on screen")
    }
}
