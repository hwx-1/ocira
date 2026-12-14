import { expect, test } from "vitest";
import { COLLAPSE_LINE_LIMIT, collapseTextLines } from "./text-collapse";

const longText = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行`).join("\n");

test("collapsed by default and keeps only the newest five lines", () => {
  const view = collapseTextLines(longText);
  expect(COLLAPSE_LINE_LIMIT).toBe(5);
  expect(view.truncatable).toBe(true);
  expect(view.totalLines).toBe(12);
  expect(view.hiddenLines).toBe(7);
  expect(view.text.split("\n")).toEqual(["…", "第 8 行", "第 9 行", "第 10 行", "第 11 行", "第 12 行"]);
});

test("short text is returned untouched and needs no toggle button", () => {
  const view = collapseTextLines("第一行\n第二行");
  expect(view).toEqual({ text: "第一行\n第二行", truncatable: false, totalLines: 2, hiddenLines: 0 });
});

test("exactly the limit lines is not truncated", () => {
  const view = collapseTextLines("a\nb\nc\nd\ne");
  expect(view.truncatable).toBe(false);
  expect(view.text).toBe("a\nb\nc\nd\ne");
});

test("expanding shows the full text again", () => {
  const view = collapseTextLines(longText, { expanded: true });
  expect(view.truncatable).toBe(true);
  expect(view.hiddenLines).toBe(0);
  expect(view.text).toBe(longText);
});

test("custom line limit is respected", () => {
  const view = collapseTextLines(longText, { maxLines: 2 });
  expect(view.text).toBe("…\n第 11 行\n第 12 行");
  expect(view.hiddenLines).toBe(10);
});

test("crlf and trailing blank lines do not inflate the line count", () => {
  const view = collapseTextLines("a\r\nb\r\nc\r\nd\r\ne\r\nf\r\n\r\n");
  expect(view.totalLines).toBe(6);
  expect(view.text).toBe("…\nb\nc\nd\ne\nf");
});

test("empty text stays empty", () => {
  expect(collapseTextLines("")).toEqual({ text: "", truncatable: false, totalLines: 0, hiddenLines: 0 });
});
