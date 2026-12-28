// The pinned Blink tokenizer has a 220k WordPiece base plus 30k CJK
// added tokens. Match added tokens on original text before BertNormalizer.
const ADDED = 220000;
// Index the original UTF-16 units. The packed two-unit prefix avoids a
// sequence of substring allocations and vocabulary probes at every CJK
// position. Only immutable model tokens are kept here.
const prefix = (text: string, i: number) => (text.charCodeAt(i) << 16) | text.charCodeAt(i + 1);
const punctuation = /[\p{P}\x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]/u;
const chinese = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{2A6DF}\u{2A700}-\u{2B73F}\u{2B740}-\u{2B81F}\u{2B820}-\u{2CEAF}\u{2F800}-\u{2FA1F}]/u;

export function wordPiece(vocabulary: string[]) {
  const ids = new Map<string, number>();
  const added = new Map<number, number[]>();
  const singles = new Map<number, number>();
  let longest = 0;
  for (let id = 0; id < vocabulary.length; id++) {
    const token = vocabulary[id];
    if (id >= ADDED || id < 2) {
      if (token.length === 1) singles.set(token.charCodeAt(0), id);
      else if (token.length) {
        const key = prefix(token, 0);
        const bucket = added.get(key);
        if (bucket) bucket.push(id);
        else added.set(key, [id]);
      }
    } else {
      ids.set(token, id);
      longest = Math.max(longest, token.length);
    }
  }
  for (const bucket of added.values()) {
    if (bucket.length > 1) bucket.sort((a, b) => vocabulary[b].length - vocabulary[a].length);
  }
  function match(text: string, i: number) {
    const bucket = added.get(prefix(text, i));
    if (bucket) for (const id of bucket) if (text.startsWith(vocabulary[id], i)) return id;
    return singles.size ? singles.get(text.charCodeAt(i)) : undefined;
  }

  function split(word: string, out: number[]) {
    const mark = out.length;
    for (let start = 0; start < word.length;) {
      let end = Math.min(word.length, start + longest);
      for (; end > start; end--) {
        const piece = (start ? "##" : "") + word.slice(start, end);
        const id = ids.get(piece);
        if (id !== undefined) {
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
      const hit = match(text, i);
      if (hit !== undefined) {
        flush();
        if (hit !== 1) out.push(hit);
        i += vocabulary[hit].length;
        continue;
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
