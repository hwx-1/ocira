import XCTest

/// MyAgent iOS 端到端 UI 自动化（模拟器内运行，无需 Mac 解锁）
///
/// 前置：relay(9600) + 带云链路 daemon(9527) + mock-model-server(9700) 在线，
/// 模型池含 ep-mock 且 ep-local-ollama 已禁用；账号 ios-e2e@myagent.dev 可用。
/// 演示数据：1 条待审批本地任务 + 1 条已完成 worktree 任务 task_38f30f31（主仓库须干净）。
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

    // MARK: - A. 远控主流程：筛选 → Diff 审查应用 → 审批放行 → 续跑 → 停止
    // 顺序说明：先应用 worktree（daemon 要求主仓库干净），再放行本地任务审批（会写文件）

    func testA_RemoteControlFlow() throws {
        loginIfNeeded()

        // 首页：待审批横幅实时出现
        let banner = app.buttons["home.approvalsBanner"]
        XCTAssertTrue(banner.waitForExistence(timeout: 30), "首页应出现待审批横幅")
        shot("01-home")

        // 筛选 chip：已完成（横向滚动容器，先滑入视口）
        let filters = app.scrollViews["home.filters"]
        XCTAssertTrue(filters.waitForExistence(timeout: 10))
        filters.swipeLeft()
        app.buttons["home.filter.已完成"].tap()
        XCTAssertTrue(app.buttons["home.task.task_38f30f31"].waitForExistence(timeout: 10), "已完成筛选应包含 worktree 任务")
        shot("02-filter-completed")
        filters.swipeRight()
        app.buttons["home.filter.全部"].tap()

        // 打开 worktree 任务 → Diff 审查 → 应用（此时主仓库干净）
        let row = app.buttons["home.task.task_38f30f31"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let viewDiff = app.buttons["detail.viewDiff"]
        XCTAssertTrue(viewDiff.waitForExistence(timeout: 10), "worktree 任务应展示变更审查卡")
        viewDiff.tap()
        let apply = app.buttons["diff.apply"]
        XCTAssertTrue(apply.waitForExistence(timeout: 20), "Diff 页应展示应用按钮")
        shot("03-diff-review")
        apply.tap()
        app.buttons["应用变更"].tap() // confirmationDialog 二次确认
        XCTAssertTrue(app.staticTexts["已应用"].waitForExistence(timeout: 20), "应用后审查卡应变为已应用")
        shot("04-applied")
        app.navigationBars.buttons.firstMatch.tap()

        // 审批中心 → 放行
        XCTAssertTrue(banner.waitForExistence(timeout: 10))
        banner.tap()
        let approve = app.buttons["approval.approve"].firstMatch
        XCTAssertTrue(approve.waitForExistence(timeout: 10), "审批中心应展示待审批卡片")
        shot("05-approval-center")
        approve.tap()
        XCTAssertTrue(app.buttons["approval.approve"].firstMatch.waitForNonExistence(timeout: 20), "放行后卡片应离开待审批列表")
        shot("06-approved")
        app.buttons["完成"].tap()

        // 追加指令：建议 chip → 发送 → 任务重新激活 → 停止
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let chip = app.buttons["补充单元测试"]
        XCTAssertTrue(chip.waitForExistence(timeout: 10), "完成后 composer 应展示建议 chip")
        chip.tap()
        app.buttons["detail.send"].tap()
        let stop = app.buttons["停止"]
        XCTAssertTrue(stop.waitForExistence(timeout: 20), "续跑后任务应重新激活并出现停止按钮")
        shot("07-followup-running")
        stop.tap()
        app.buttons["停止任务"].tap() // confirmationDialog
        XCTAssertTrue(app.buttons["停止"].waitForNonExistence(timeout: 20), "停止后任务应离开激活态")

        app.navigationBars.buttons.firstMatch.tap()
    }

    // MARK: - B. Keychain 会话持久化：杀进程重启不掉登录

    func testB_SessionPersistence() throws {
        loginIfNeeded()
        XCTAssertTrue(app.buttons["home.newTask"].waitForExistence(timeout: 30))
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["home.newTask"].waitForExistence(timeout: 30), "重启后应从 Keychain 恢复会话直达首页")
        XCTAssertFalse(app.textFields["auth.email"].exists, "重启后不应回到登录页")
        shot("08-persisted")
    }

    // MARK: - C. 深色模式切换

    func testC_DarkMode() throws {
        loginIfNeeded()
        XCTAssertTrue(app.buttons["home.settings"].waitForExistence(timeout: 30))
        app.buttons["home.settings"].tap()
        app.buttons["深色"].tap()
        app.buttons["完成"].tap()
        shot("09-dark-home")
        app.buttons["home.settings"].tap()
        app.buttons["跟随系统"].tap()
        app.buttons["完成"].tap()
    }
}