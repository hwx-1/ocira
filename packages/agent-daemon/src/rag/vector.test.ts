import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { scoreText, compileQuery } from "./lexical.js";
import { compileRetrieval } from "./hybrid.js";
import { localModel, loadBlink } from "./model.js";
import { wordPiece } from "./wordpiece.js";
import { cosine, decodeVector, embedQuery, encodeVector, hybridScore, normalize } from "./vector.js";
import { relatedTopicIndex } from "../system/bot/memory-recall.js";
import { orderSkills } from "../skills/relevance.js";

it("chooses the longest added token before normalization and handles prefix misses", () => {
  const vocabulary = Array<string>(220000).fill("unused");
  vocabulary.splice(0, 6, "[PAD]", "[UNK]", "x", "##y", "中", "华");
  vocabulary.push("中华", "中华人民", "中华人", "𠮷野", "；");
  const tokenize = wordPiece(vocabulary);
  expect(tokenize("XY中华人民中华人中华")).toEqual([2, 3, 220001, 220002, 220000]);
  expect(tokenize("[PAD]中[UNK]𠮷野；华中")).toEqual([0, 4, 220003, 220004, 5, 4]);
});

it("matches Model2Vec's int8 reference on mixed-case, added CJK tokens, punctuation and accents", () => {
  // StaticModel.encode with the revision pinned in model.json.
  const model = localModel()!;
  expect(model.dimensions).toBe(256);
  const sample = model.embed("Hello, 世界！café。")!;
  [-0.00243437, 0.00730312, -0.08520305, 0.09250617, 0.05112183, -0.05599057, 0.14119363, -0.04625309]
    .forEach((value, i) => expect(sample[i]).toBeCloseTo(value, 6));
  expect(cosine(sample, sample)).toBeCloseTo(1, 6);
  expect(model.embed("[UNK]")).toBeUndefined();
  expect(embedQuery(model, "  ")).toBeUndefined();
});

it("preserves the single-row Blink pooling result across groups of eight and a partial group", () => {
  const text = "The regional team will verify the documents before the next weekly meeting. 中国团队确认交接说明，编号 902137";
  const sample = localModel()!.embed(text)!;
  [-0.011168242, -0.056958038, -0.048023444, 0.051373918, -0.056958038, 0.131785259, 0.008934595, -0.062542163]
    .forEach((value, i) => expect(sample[i]).toBeCloseTo(value, 7));
});

it.each([
  ["数据库备份", "Database backup", 0.66335],
  ["怎么给员工发薪水", "每月十五日支付工资", 0.450],
  ["计算机", "电脑", 0.727],
  ["明天会不会下雨", "下周的天气预报", 0.520]
] as const)("scores %s without lexical features shared with %s", (query, content, expected) => {
  expect(scoreText(content, compileQuery(query))).toBe(0);
  const similarity = compileRetrieval(query).similarity!;
  expect(similarity(content)).toBeCloseTo(expected, 3);
  expect(hybridScore(0, similarity(content))).toBeGreaterThan(0);
  expect(hybridScore(0, similarity("苹果是一种水果"))).toBe(0);
});

it("preserves little-endian vectors and rejects invalid inputs and corrupt model files", () => {
  const unit = normalize(new Float32Array([3, 4]))!;
  const slice = Buffer.concat([Buffer.of(0), encodeVector(unit)]).subarray(1);
  expect(decodeVector(slice, 2)).toEqual(unit);
  expect(decodeVector(slice, 3)).toBeUndefined();
  for (const bad of [[0, 0], [NaN, 0], [Infinity, 1]]) {
    expect(normalize(new Float32Array(bad))).toBeUndefined();
    expect(cosine(unit, new Float32Array(bad))).toBeUndefined();
  }
  expect(cosine(unit, new Float32Array([1]))).toBeUndefined();
  expect(hybridScore(0, 1)).toBeLessThan(hybridScore(36));
  expect(() => loadBlink(new URL("./model.json", import.meta.url))).toThrow(/校验/);
});

it("retrieves a semantic-only Bot passage without caching its contents, and ranks visible skills below pins", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rag-topic-"));
  const memory = path.join(directory, "memory");
  const query = compileRetrieval("Database backup");
  try {
    fs.mkdirSync(memory);
    fs.writeFileSync(path.join(memory, "a.md"), "# 其他\n苹果是一种水果\n数据库备份");
    fs.writeFileSync(path.join(memory, "b.md"), "# 数据库备份\npassword: private-12345678");
    expect(relatedTopicIndex(directory, query)).toMatchObject([{ topic: "a", excerpt: "数据库备份" }]);
    fs.unlinkSync(path.join(memory, "a.md"));
    expect(relatedTopicIndex(directory, query)).toEqual([]);
    const skills = [{ name: "fruit", about: "苹果是一种水果" }, { name: "storage", about: "数据库备份" },
      { name: "pinned", about: "说明", pinned: true }];
    expect(orderSkills(skills, query, item => item.about).map(item => item.name)).toEqual(["pinned", "storage", "fruit"]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
