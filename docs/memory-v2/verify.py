"""Validate the proposal, then check that every published total comes from ledger.csv."""
import argparse
import csv
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent
VIEW = ROOT / "phase-plan.md"
PHASES = ["基线与授权", "实库往返", "存储与治理", "桌面联调", "上下文预算", "双端基础验收", "增强检索"]
EXPECTED = {
    f"AC-{n:03d}{suffix}"
    for n in range(1, 27)
    for suffix in (("-C", "-E") if n in (14, 15) else ("",))
}


def require(condition, problem):
    if not condition:
        raise ValueError(problem)


def render(rows):
    require(len(rows) == len(EXPECTED) and {r["ac"] for r in rows} == EXPECTED, "验收编号重复或缺失")
    totals = {f"S{i}": [0, 0] for i in range(1, 8)}
    sums = [0, 0]
    for row in rows:
        ac = row["ac"]
        require(row["gate"] == ("Enhance" if ac.endswith("-E") else "Core"), ac + " 门禁分类不符")
        require(all(row.get(k) for k in ("week", "owner", "requirement")), ac + " 缺少执行信息")
        splits = {}
        for item in row["phases"].split(";"):
            match = re.fullmatch(r"(S[1-7]):([0-9]+)-([0-9]+)", item)
            require(match, ac + " 阶段格式错误")
            phase, low, high = match.groups()
            require(phase not in splits and int(low) <= int(high), ac + " 分摊重复或范围错误")
            splits[phase] = [int(low), int(high)]
        for i, field in enumerate(("min_days", "max_days")):
            value = int(row[field])
            require(value == sum(span[i] for span in splits.values()), ac + " 分摊与行总数不一致")
            sums[i] += value
            for phase, span in splits.items():
                totals[phase][i] += span[i]
    require(sums == [164, 276], "超出 V4 提案范围，须重新评审")
    require(sums == [sum(s[i] for s in totals.values()) for i in range(2)], "阶段总量不一致")
    lines = ["# Memory V2 阶段工作量", "",
             "由 `ledger.csv` 生成，供架构和产品评审共用。保留架构 V4.0 §12.2 的 28 行原始分摊，尚未批准。", "",
             "| 阶段 | 内容 | 最低人日 | 最高人日 |", "| --- | --- | ---: | ---: |"]
    for name, (phase, (low, high)) in zip(PHASES, totals.items()):
        lines.append(f"| {phase} | {name} | {low} | {high} |")
    lines.append(f"| 合计 | {len(rows)} 项 | {sums[0]} | {sums[1]} |")
    lines += ["", "周次沿用提案，不能据此推定人员已到位。关联的周次与阶段窗口仍需排期负责人确认。",
              "修改分摊后运行 `python3 docs/memory-v2/verify.py --write` 重新生成本页。", ""]
    return "\n".join(lines)


def check(rows, published):
    # Recompute and compare each stage, even if moving work preserved both global totals.
    require(render(rows) == published, "阶段明细与账本不同步，请复核分摊再生成")


def test_negative(rows, view):
    for key, value in [("phases", "S3:3-8"), ("phases", "S1:4-8"), ("ac", "AC-002")]:
        copy = [r.copy() for r in rows]
        next(r for r in copy if r["ac"] == "AC-001")[key] = value
        try:
            check(copy, view)
        except ValueError:
            continue
        raise ValueError("漏检负例 " + value)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()
    with (ROOT / "ledger.csv").open(encoding="utf-8", newline="") as handle:
        ledger = list(csv.DictReader(handle))
    output = render(ledger)
    if args.write:
        VIEW.write_text(output, encoding="utf-8")
    check(ledger, VIEW.read_text(encoding="utf-8"))
    test_negative(ledger, output)
    print("OK · 26 项需求 · 28 行验收 · 7 个阶段 · 164–276 人日 · 3 个反例均已拦截")
