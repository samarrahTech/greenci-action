/** Cut to at most max UTF-16 units without leaving half a surrogate pair, which JSON sends as a lone \\ud83d. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max;
  return text.slice(0, end);
}

/** The longest backtick run left in a quoted text, see delimiter(). */
const MAX_TICKS = 50;

function shortenTicks(text: string): string {
  return text.replace(/`{51,}/g, '`'.repeat(MAX_TICKS));
}

/**
 * Backticks that the text cannot close: more than its longest run. GitHub takes
 * no code span delimiter over 80 and lets 255 close any block, so the text goes
 * through shortenTicks() first.
 */
function delimiter(text: string, min: number): string {
  const runs = (text.match(/`+/g) ?? []).map((run) => run.length);
  return '`'.repeat(Math.max(min, ...runs.map((length) => length + 1)));
}

/** One-line code span: markdown, HTML and mentions inside it render as text. */
export function inertText(text: string): string {
  const line = shortenTicks(text.replace(/[\r\n]+/g, ' ').trim()) || '(none)';
  const ticks = delimiter(line, 1);
  // A backtick at the edge would join the delimiter; GitHub drops one space at both ends.
  const pad = /^`|`$/.test(line) ? ' ' : '';
  return ticks + pad + line + pad + ticks;
}

/** A code block that shows the text as it is. */
export function codeBlock(text: string, indent = ''): string {
  const content = shortenTicks(text);
  const fence = delimiter(content, 3);
  const lines = content.split(/\r\n?|\n/);
  return [fence, ...lines, fence].map((l) => indent + l).join('\n') + '\n';
}

/** First lines of a text (an error, the healer's reasoning), folded, inside a list item. */
export function detailsBlock(summary: string, text: string): string {
  const lines = text.split(/\r\n?|\n/).slice(0, 5);
  const start = cut(lines.join('\n'), 2000);
  return `  <details><summary>${summary}</summary>\n\n${codeBlock(start, '  ')}  </details>\n\n`;
}
