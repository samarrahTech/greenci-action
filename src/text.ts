/** Cut to at most max UTF-16 units without leaving half a surrogate pair, which JSON sends as a lone \\ud83d. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max;
  return text.slice(0, end);
}

/** One-line code span: markdown, HTML and mentions inside it render as text. */
export function inertText(text: string): string {
  const oneLine = text
    .replace(/[\r\n]+/g, ' ')
    .replace(/`/g, "'")
    .trim();
  return '`' + oneLine + '`';
}

/** A code block whose fence is longer than any backtick run in the text, so the text cannot close it. */
export function codeBlock(text: string, indent = ''): string {
  const lines = text.split(/\r\n?|\n/);
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [fence, ...lines, fence].map((l) => indent + l).join('\n') + '\n';
}

/** First lines of a text (an error, the healer's reasoning), folded, inside a list item. */
export function detailsBlock(summary: string, text: string): string {
  const start = text
    .split(/\r\n?|\n/)
    .slice(0, 5)
    .join('\n');
  return `  <details><summary>${summary}</summary>\n\n${codeBlock(start, '  ')}  </details>\n\n`;
}
