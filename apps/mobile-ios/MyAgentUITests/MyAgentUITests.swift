import XCTest

/// Ocira iOS 端到端 UI 自动化（模拟器内运行，无需 Mac 解锁）
///
/// 前置：cloud-relay(9600) 在线且云网关已配置模型供给；账号 ios-e2e@myagent.dev 可用。
/// 手机端只做对话：登录 → 选模型 → 发消息 → 流式回复。
///
/// 运行（仓库根目录）：
///   pnpm ios:uitest
final class MyAgentUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launch()
    }

    // MARK: - 工具

    private func shot(_ name: String) {
        let screenshot = XCUIScreen.main.screenshot()
        try? screenshot.pngRepresentation.write(to: URL(fileURLWithPath: "/tmp/myagent-uitest-\(name).png"))
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func loginIfNeeded() {
        let email = app.textFields["auth.email"]
        guard email.waitForExistence(timeout: 6) else { return } // 已有 Keychain 会话
        email.tap()
        email.typeText("ios-e2e@myagent.dev")
        let password = app.secureTextFields["auth.password"]
        password.tap()
        password.typeText("ios-e2e-pass-2026")
        app.buttons["auth.submit"].tap()
    }

    // MARK: - A. 对话主流程：发消息 → 收到流式回复

    func testA_ChatFlow() throws {
        loginIfNeeded()

        let input = app.textFields["chat.input"]
        XCTAssertTrue(input.waitForExistence(timeout: 30), "登录后应进入对话界面")
        shot("01-chat-empty")

        input.tap()
        input.typeText("用一句话介绍你自己")
        let send = app.buttons["chat.send"]
        XCTAssertTrue(send.isEnabled, "有输入时应可发送")
        send.tap()

        // 流式期间出现停止按钮，结束后恢复为发送按钮
        let stop = app.buttons["chat.stop"]
        if stop.waitForExistence(timeout: 10) {
            XCTAssertTrue(send.waitForExistence(timeout: 60), "流式结束后应恢复发送按钮")
        }
        shot("02-chat-replied")
    }

    // MARK: - B. Keychain 会话持久化：杀进程重启不掉登录

    func testB_SessionPersistence() throws {
        loginIfNeeded()
        XCTAssertTrue(app.textFields["chat.input"].waitForExistence(timeout: 30))
        app.terminate()
        app.launch()
        XCTAssertTrue(app.textFields["chat.input"].waitForExistence(timeout: 30), "重启后应从 Keychain 恢复会话直达对话界面")
        XCTAssertFalse(app.textFields["auth.email"].exists, "重启后不应回到登录页")
        shot("03-persisted")
    }

    // MARK: - C. 深色模式切换

    func testC_DarkMode() throws {
        loginIfNeeded()
        XCTAssertTrue(app.buttons["chat.settings"].waitForExistence(timeout: 30))
        app.buttons["chat.settings"].tap()
        app.buttons["深色"].tap()
        app.buttons["完成"].tap()
        shot("04-dark-chat")
        app.buttons["chat.settings"].tap()
        app.buttons["跟随系统"].tap()
        app.buttons["完成"].tap()
    }
}
