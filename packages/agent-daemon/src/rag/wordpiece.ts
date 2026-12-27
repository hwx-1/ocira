// The pinned Blink tokenizer has a 220k WordPiece base plus 30k CJK
// added tokens. Match added tokens on original text before BertNormalizer.
const ADDED = 220000;
const punctuation = /[\p{P}\x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]/u;
const chinese = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{2A6DF}\u{2A700}-\u{2B73F}\u{2B740}-\u{2B81F}\u{2B820}-\u{2CEAF}\u{2F800}-\u{2FA1F}]/u;

export function wordPiece(vocabulary: string[]) {
  const ids = new Map<string, number>();
  const starts = new Set<string>();
  let longest = 0;
  let longestAdded = 0;
  for (let id = 0; id < vocabulary.length; id++) {
    const token = vocabulary[id];
    ids.set(token, id);
    if (id >= ADDED || id < 2) {
      starts.add(token[0]);
      longestAdded = Math.max(longestAdded, token.length);
    } else longest = Math.max(longest, token.length);
  }

  function split(word: string, out: number[]) {
    const mark = out.length;
    for (let start = 0; start < word.length;) {
      let end = Math.min(word.length, start + longest);
      for (; end > start; end--) {
        const piece = (start ? "##" : "") + word.slice(start, end);
        const id = ids.get(piece);
        if (id !== undefined && id < ADDED) {
          out.push(id);
          break;
        }
      }
      // An unknown fragment invalidates the whole word. Model2Vec omits UNK.
      if (start === end) {
        out.length = mark;
        return;
      }
      start = end;
    }
  }

  return (text: string) => {
    const out: number[] = [];
    let word = "";
    let length = 0;
    const flush = () => {
      if (word) split(word, out);
      word = "";
      length = 0;
    };
    for (let i = 0; i < text.length && out.length < 8192;) {
      if (starts.has(text[i])) {
        let end = Math.min(text.length, i + longestAdded);
        for (; end > i; end--) {
          const id = ids.get(text.slice(i, end));
          if (id !== undefined && (id >= ADDED || id < 2)) {
            flush();
            if (id !== 1) out.push(id);
            break;
          }
        }
        if (end > i) { i = end; continue; }
      }
      const char = String.fromCodePoint(text.codePointAt(i)!);
      i += char.length;
      if (/\s/u.test(char)) { flush(); continue; }
      if (/[\p{C}\uFFFD]/u.test(char)) continue;
      if (chinese.test(char) || punctuation.test(char)) {
        flush();
        const id = ids.get(char);
        if (id !== undefined) out.push(id);
      } else {
        word += char.toLowerCase();
        if (++length === 100) flush();
      }
    }
    flush();
    return out.slice(0, 8192);
  };
}
