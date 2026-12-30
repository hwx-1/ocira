"""Optional desktop memory smoke using only synthetic mock.html and loopback.

Start Vite from apps/desktop, then run:
    python3 scripts/diagnostics/desktop-memory-ui.py 1420
Requires Playwright and Chromium in the QA environment only.
"""
import argparse
import os
from playwright.sync_api import sync_playwright, expect

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("port", type=int, nargs="?", default=1420)
options = parser.parse_args()
if not 1 <= options.port <= 65535:
    parser.error("port must be in 1..65535")
origin = f"http://127.0.0.1:{options.port}"

with sync_playwright() as playwright:
    path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    browser = playwright.chromium.launch(headless=True, executable_path=path)
    try:
        context = browser.new_context(viewport={"width": 1180, "height": 820}, locale="zh-CN")
        context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
        page = context.new_page()
        page.set_default_timeout(15_000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(origin + "/mock.html?memorySummaries=1")

        def navigate(label):
            page.get_by_role("button", name="导航", exact=True).click()
            page.get_by_role("navigation", name="导航").get_by_role("button", name=label, exact=True).click()

        navigate("记忆")
        area = page.locator("[data-memory-proposals]:visible")
        area.get_by_text("待审核的项目记忆", exact=False).click()
        expect(area.get_by_text("验证命令已通过")).to_have_count(2)
        area.get_by_role("button", name="审核", exact=True).first.click()
        expect(area.get_by_text("保存后，同项目普通会话和群聊", exact=False)).to_be_visible()
        area.get_by_role("textbox", name="编辑建议内容").fill("仅用本地验证用例。")
        area.get_by_role("button", name="保存到项目记忆").click()
        expect(area.get_by_text("已保存为项目记忆。")).to_be_visible()
        expect(page.get_by_text("仅用本地验证用例。", exact=True)).to_be_visible()
        area.get_by_role("button", name="审核", exact=True).first.click()
        area.get_by_role("button", name="驳回建议").click()
        expect(area.get_by_text("已驳回建议，未保存记忆。")).to_be_visible()
        expect(page.get_by_text("先运行项目的类型检查。", exact=True)).not_to_be_visible()

        # One report from the owner and three corroborated suggestions. Show
        # references only as inert details, never as a new command or action.
        owner = page.locator("[data-memory-manager]:visible")
        active = owner.locator('[data-memory-scope="project"][data-memory-source="manual"]')
        evidence = area.locator("[data-memory-insight]")
        expect(evidence).to_have_count(4)
        incident = area.locator('[data-memory-insight="incident"]')
        expect(area.get_by_text("本机归纳 · 单会话明确说明")).to_have_count(1)
        for value in ("8K 首轮报错", "工具定义过大", "按需加载工具", "不代表当前版本已经修复"):
            expect(incident).to_contain_text(value)
        expect(incident.locator("time")).to_have_count(1)
        expect(incident.locator("code,button,a")).to_have_count(0)
        for kind, expected in [("decision", "节省磁盘空间"), ("ruled-out", "与现有配置不兼容"),
                               ("verification", "pnpm run typecheck")]:
            proof = area.locator(f'[data-memory-insight="{kind}"]')
            expect(proof.get_by_text(expected, exact=True)).to_be_visible()
            expect(proof.locator("time")).to_have_count(2)
            expect(proof.locator("time").first).not_to_be_visible()
            proof.locator("summary").click()
            expect(proof.locator("time").first).to_be_visible()
            if kind == "verification":
                expect(proof).to_contain_text("不代表当前版本已通过")
                expect(proof).not_to_contain_text("cs_choice")
                expect(proof.locator("button,a")).to_have_count(0)
            else:
                expect(proof).to_contain_text("cs_choice")
                expect(proof.locator("code")).to_have_count(0)

        def review(kind):
            area.locator("li").filter(has=page.locator(f'[data-memory-insight="{kind}"]')).get_by_role(
                "button", name="审核", exact=True).click()

        review("incident")
        # The replacement picker now opens a portal with radio menu items.
        select = area.get_by_role("button", name="替代本项目的旧记忆（可选）")
        choices = page.get_by_role("menuitemradio")
        original = choices.filter(has_text="使用 pnpm，提交前运行单元测试。")
        expect(select).to_have_text("不替代，另存一条")
        select.click()
        expect(choices).to_have_count(3)
        original.click()
        prior = owner.locator('[data-memory-scope="project"][data-memory-source="automatic"]')
        # Check stale selection protection independently of the backend CAS.
        prior.get_by_role("button", name="置顶记忆", exact=True).click()
        expect(area.get_by_text("旧记忆已变更", exact=False)).to_be_visible()
        expect(area.get_by_role("button", name="保存到项目记忆")).to_be_disabled()
        area.get_by_role("button", name="取消替代", exact=True).click()
        prior.get_by_role("button", name="取消置顶", exact=True).click()
        expect(prior.get_by_role("button", name="置顶记忆", exact=True)).to_be_enabled()
        select.click()
        expect(original).to_have_count(1)
        original.click()
        expect(area.get_by_text("保存后，以上旧记忆", exact=False)).to_be_visible()
        area.get_by_role("button", name="保存并替代旧记忆").click()
        expect(prior.locator("[data-memory-superseded]")).to_have_count(1)
        expect(prior.get_by_role("button", name="置顶记忆", exact=True)).to_have_count(0)
        expect(prior.get_by_role("button", name="编辑记忆", exact=True)).to_have_count(0)
        expect(prior.get_by_role("button", name="删除记忆", exact=True)).to_have_count(1)
        prior.locator("[data-memory-provenance] > summary").click()
        expect(prior).to_contain_text("不再用于新回答")
        expect(active.filter(has_text="8K 首轮报错")).to_have_count(1)
        expect(evidence).to_have_count(3)
        review("decision")
        expect(select).to_have_text("不替代，另存一条")
        select.click()
        expect(choices.first).to_be_visible()
        expect(original).to_have_count(0)
        page.keyboard.press("Escape")
        draft = area.get_by_role("textbox", name="编辑建议内容")
        expect(draft).to_have_value("项目决策（依赖管理）：用户多次说明选择 pnpm，理由是节省磁盘空间。")
        draft.fill("x" * 4001)
        expect(area.get_by_role("button", name="保存到项目记忆")).to_be_disabled()
        expect(area.get_by_role("button", name="审核", exact=True).first).to_be_disabled()
        for width in (820, 1180):
            page.set_viewport_size({"width": width, "height": 820})
            assert area.evaluate("element => element.scrollWidth <= element.clientWidth + 1"), "suggestion overflow"
            assert evidence.evaluate_all("nodes => nodes.every(n => n.scrollWidth <= n.clientWidth + 1)"), "evidence overflow"
        edited = "本项目采用 pnpm 以减少磁盘占用。"
        draft.fill(edited)
        area.get_by_role("button", name="保存到项目记忆").click()
        saved = active.filter(has_text=edited)
        expect(saved).to_have_count(1)
        expect(saved.locator("time")).to_have_count(2)
        expect(saved.locator("time").first).not_to_be_visible()
        saved.locator("[data-memory-provenance] > summary").click()
        expect(saved).to_contain_text("cs_choice")
        expect(saved).to_contain_text("正文已改写")
        expect(saved.locator("time").first).to_be_visible()
        expect(saved.locator("[data-memory-provenance] button,a")).to_have_count(0)
        expect(saved.locator('[aria-pressed="true"]')).to_have_count(0)
        expect(evidence).to_have_count(2)
        review("ruled-out")
        area.get_by_role("button", name="驳回建议").click()
        expect(evidence).to_have_count(1)
        expect(active.filter(has_text="Jest")).to_have_count(0)

        # Revoking source consent while editing must invalidate the draft, not
        # allow a stale approval or erase the already approved project memory.
        review("verification")
        expect(draft).to_be_visible()
        summaries = owner.locator("[data-memory-summaries]")
        owner.get_by_role("button", name="后台总结", exact=True).click()
        switch = summaries.get_by_role("switch", name="允许此项目在空闲时总结")
        expect(switch).to_have_attribute("aria-checked", "true")
        switch.click()
        expect(switch).to_have_attribute("aria-checked", "false")
        owner.get_by_role("button", name="已保存").first.click()
        expect(evidence).to_have_count(0)
        expect(area.get_by_text("这条建议已变更", exact=False)).to_be_visible()
        expect(draft).to_have_count(0)
        expect(area.get_by_role("button", name="保存到项目记忆")).to_have_count(0)
        expect(saved).to_have_count(1)
        area.get_by_role("button", name="取消", exact=True).click()
        expect(active.filter(has_text="pnpm run typecheck")).to_have_count(0)
        print("PASS desktop: single incident, supersession, stale target guard, provenance, narrow layout, rejection and consent revocation")

        page.keyboard.press("Escape")
        navigate("对话")
        page.get_by_text("如何给 Vite 项目加 PWA", exact=True).first.click()
        trigger = page.get_by_role("button", name="本会话记忆", exact=True)
        trigger.click()
        panel = page.locator("[data-thread-memory]")
        read = panel.get_by_role("switch", name="使用已保存的记忆")
        expect(read).to_have_attribute("aria-checked", "true")
        expect(panel.get_by_role("switch", name="允许显式记住")).to_be_visible()
        read.click()
        expect(read).to_have_attribute("aria-checked", "false")
        page.keyboard.press("Escape")
        trigger.click()
        expect(read).to_have_attribute("aria-checked", "false")
        assert not errors, errors
        print("PASS desktop: scoped memory review, edit, save, dismiss, and persistent conversation controls")

        # Only the mock daemon supplies these conflict pairs. Changing the old
        # item must invalidate a pending decision rather than silently saving it.
        page.goto(origin + "/mock.html?memorySummaries=1&memoryConflicts=1")
        navigate("记忆")
        area.get_by_text("待审核的项目记忆", exact=False).click()
        expect(area.get_by_text("与已有记忆冲突", exact=True)).to_have_count(2)
        review("decision")
        comparison = area.locator("[data-memory-conflicts]")
        expect(comparison).to_contain_text("选择 npm")
        expect(comparison).to_contain_text("新旧两边都不会用于回答")
        expect(select).to_have_text("不替代，另存一条")
        comparison.get_by_role("button", name="选择替代这条").click()
        expect(select).to_contain_text("选择 npm")
        old = active.filter(has_text="选择 npm")
        expect(old.locator("[data-memory-superseded]")).to_have_count(0)
        old.get_by_role("button", name="置顶记忆", exact=True).click()
        expect(area.get_by_text("这条建议已变更", exact=False)).to_be_visible()
        expect(area.get_by_role("button", name="保存并替代旧记忆")).to_have_count(0)
        area.get_by_role("button", name="取消", exact=True).click()
        old.get_by_role("button", name="取消置顶", exact=True).click()
        expect(old.get_by_role("button", name="置顶记忆", exact=True)).to_be_visible()
        review("decision")
        comparison.get_by_role("button", name="选择替代这条").click()
        area.get_by_role("button", name="保存并替代旧记忆").click()
        expect(old.locator("[data-memory-superseded]")).to_have_count(1)
        expect(owner.locator("[data-memory-conflict]")).to_have_count(0)

        review("ruled-out")
        expect(comparison).to_contain_text("有些条目已置顶")
        expect(comparison).not_to_contain_text("选择 Jest")
        expect(comparison.get_by_role("button")).to_have_count(0)
        select.click()
        expect(choices.first).to_be_visible()
        expect(choices.filter(has_text="选择 Jest")).to_have_count(0)
        page.keyboard.press("Escape")
        area.get_by_role("button", name="都保留，暂不使用").click()
        expect(owner.locator("[data-memory-conflict]")).to_have_count(2)
        owner.get_by_role("button", name="只看冲突").click()
        expect(owner.locator("[data-memory-scope]")).to_have_count(2)
        active.filter(has_text="选择 Jest").get_by_role("button", name="编辑记忆", exact=True).click()
        expect(owner.get_by_text("改写后将作为普通记忆保存", exact=False)).to_be_visible()
        owner.get_by_role("textbox", name="编辑记忆").fill("项目当前没有默认测试框架。")
        active.get_by_role("button", name="保存", exact=True).click()
        expect(owner.locator("[data-memory-conflict]")).to_have_count(0)
        expect(active.filter(has_text="项目当前没有默认测试框架。")).to_have_count(1)
        assert not errors, errors
        print("PASS desktop: explicit replacement, stale proposal, pinned comparison, keep both, filter and resolve")
    finally:
        browser.close()
