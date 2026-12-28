import { expect, it } from "vitest";
import { reviewedText } from "./review.js";

it.each(["甲".repeat(499), "甲".repeat(500), "甲".repeat(497) + "\n乙丙", "甲".repeat(498) + "🚒", "甲".repeat(498) + "e\u0301"])(
  "accepts a full legacy suggestion in UTF-16 units %#", text => expect(reviewedText(text, text, true)).toBe(text)
);
it.each(["甲".repeat(501), "甲".repeat(499) + "🚒", "甲".repeat(499) + "e\u0301", "甲".repeat(499) + "\n乙"])(
  "rejects an oversized original even for a short prefix %#", text => {
    expect(() => reviewedText(text, text.slice(0, 499), true)).toThrow(/500/);
    expect(reviewedText(text, text, false)).toBe(text);
  }
);
