const wordSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh", { granularity: "word" }) : null;
const graphemeSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("zh", { granularity: "grapheme" }) : null;

function chunks(text, offsets) {
  const result = [];
  for (let index = 1; index < offsets.length; index++) {
    const start = offsets[index - 1];
    const end = offsets[index];
    if (end > start) result.push({ start, end, text: text.slice(start, end) });
  }
  return result;
}

export function graphemeOffsets(text) {
  const offsets = [0];
  if (graphemeSegmenter) {
    for (const { index, segment } of graphemeSegmenter.segment(text)) offsets.push(index + segment.length);
  } else {
    let length = 0;
    for (const character of text) offsets.push(length += character.length);
  }
  return offsets;
}

export function splitText(text, mode) {
  if (mode === "word") {
    if (!wordSegmenter) return chunks(text, graphemeOffsets(text));
    const result = [];
    for (const { segment, index } of wordSegmenter.segment(text)) {
      result.push({ start: index, end: index + segment.length, text: segment });
    }
    return result;
  }
  const offsets = [0];
  const boundaries = /[。！？!?；;]+[」』”’）)]*|\r\n|[\r\n\u2028\u2029]|(?<![\p{L}\p{N}])(?=(?:[（(][一二三四五六七八九十\d]+[）)]|[一二三四五六七八九十\d]+[、．]|\d+\.[ \t]))/gu;
  for (const match of text.matchAll(boundaries)) {
    const offset = match.index + match[0].length;
    if (offset > offsets.at(-1)) offsets.push(offset);
  }
  if (offsets.at(-1) !== text.length) offsets.push(text.length);
  return chunks(text, offsets);
}

export function wholeSpan(ad, source, start, end) {
  return { source, start, end, text: ad[source].slice(start, end) };
}

export function locateManual(ad, value) {
  if (!value.trim()) throw new Error("请输入要记录的原文字句。");
  const matches = [];
  for (const source of ["title", "text"]) {
    const first = ad[source].indexOf(value);
    if (first >= 0) {
      matches.push(wholeSpan(ad, source, first, first + value.length));
      if (ad[source].indexOf(value, first + 1) >= 0) matches.push(null);
    }
  }
  if (matches.length > 1) throw new Error("原文有多处相同字句，请在对应位置点选。");
  if (!matches.length) throw new Error("找不到这段原文。专业名称可先引用一段原文，再修正显示名称。");
  return matches[0];
}
