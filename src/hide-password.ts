/**
 * Playwright quotes what a test typed: in its call log, in a failed
 * comparison, and as the value of a field in the page snapshot. That text goes
 * into heal requests and pull request comments, so the test user's password is
 * taken out first.
 *
 * Accepted limits:
 * - A password that is not in TEST_USER_PASSWORD is only found in the page
 *   snapshot, as the value of a field whose label contains "passw".
 * - A password of only letters, or of fewer than 8 characters, is only
 *   replaced as a word of its own: "test" stays in "latest", in file paths and
 *   in an address without a host such as "/reset/test".
 * - Such a word can also be one that the action or the model needs: with the
 *   password "login" a redirect to /login is not seen as signed out.
 * - When the page has only a part of it, for example after a maxlength, the
 *   part goes when it is a value of its own and more than half of the
 *   password. One of only letters can be a label, so it only goes as the
 *   received value of a comparison.
 * - The Base64 of an HTTP sign-in is only recognised when it is not cut.
 * - Up to three characters of it can stay in a locator that Playwright suggests.
 * - A password of more than 1,000 characters is only replaced as it was typed.
 */

const HIDDEN = '***';
const HTML: Record<string, string> = {
  '&': '&amp;',
  '"': '&quot;',
  "'": '&#39;',
  '<': '&lt;',
  '>': '&gt;',
};

const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** An address inside an address has its percent signs encoded again. */
const PERCENT = '%(?:25){0,3}';
const BACKSLASH = `(?:\\\\|${PERCENT}5[Cc])`;

/** A part of the password in every form Playwright and URLs write it. */
function anyForm(part: string, i: number, parts: string[]): string {
  // Each level of quotes doubles a backslash. The last ones can belong to what follows.
  if (part.startsWith('\\')) return `${BACKSLASH}{${part.length},${4 * part.length + 3}}`;
  const escapes = parts[i - 1]?.startsWith('\\') ? '' : `${BACKSLASH}{0,3}`;
  const code = part.charCodeAt(0).toString(16).padStart(2, '0');
  const hex = `\\\\{1,2}x${code}`;
  if (/^[a-z0-9]$/i.test(part)) return `(?:${part}|${hex})`;
  // Playwright shows a run of white space as one space, and a URL can have + for it.
  if (i > 0 && /^[\s+]/.test(part))
    return `(?:${escapes}[\\s+]|${PERCENT}(?:20|2[Bb])|\\\\{1,2}x20)+`;
  const apostrophes = part[0] === "'";
  const char = apostrophes ? "'" : part;
  const percent = [...Buffer.from(char)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .map((byte) => PERCENT + byte.replace(/[a-f]/g, (x) => `[${x}${x.toUpperCase()}]`))
    .join('');
  const html = HTML[char] ? `|${HTML[char]}` : '';
  const form = `(?:${escapes}(?:${percent}|${literal(char)})|${hex}${html})`;
  // YAML doubles an apostrophe.
  return apostrophes ? `${form}{${part.length},${2 * part.length}}` : form;
}

/** Where Playwright cuts a long text, also in the middle of a character's form. */
const CUT = `(?:${PERCENT}[0-9A-Fa-f]?|\\\\{1,3})?(?:…|\\.{3})`;

/** The password, or the start of it before a cut. */
function passwordPattern(password: string): string {
  if (password.length > 1000) return literal(password);
  const forms = (password.match(/^\+|[\s+]+|\\+|'+|[^\s\\'+]/gu) ?? []).map(anyForm);
  const start = forms.splice(0, 4).join('');
  return start + forms.reduceRight((rest, form) => `(?:${form}${rest}|${CUT})`, '');
}

/** What the action itself looks for in the output. */
const MARKERS = /(^[ \t]*Error Context:.*$|\b(?:Error: )?No tests found\b|\bnet::ERR_\w+)/m;

/** Can be the name and password of an HTTP sign-in, in Base64. */
const BASIC = /\b(basic\s+)([\w+/-]+={0,2})/gi;
function decodesTo(code: string, password: string): boolean {
  const decoded = Buffer.from(code, 'base64');
  return (['utf8', 'latin1'] as const).some((e) => decoded.includes(Buffer.from(password, e)));
}

/** Without what differs between quoted and plain text: escapes, and runs of white space. */
const bare = (text: string) => text.replace(/[\\\s]/g, '');

/** The locator that Playwright suggests for an element can hold any piece of its text. */
function sharesPiece(locator: string, password: string): boolean {
  const [text, secret] = [bare(locator), bare(password)];
  for (let i = 0; i + 4 <= secret.length; i++)
    if (text.includes(secret.slice(i, i + 4))) return true;
  return false;
}

/** Hide the value at the end of a line when it is a part of the password. */
function hidePart(line: string, password: string): string {
  const secret = bare(password);
  const end = line.length - (line.match(/(?:<\/[\w-]+>|"\s*\/?>|"?,?)$/)?.[0].length ?? 0);
  const received = /\bReceived(?: string)?:|unexpected value/.test(line);
  for (const { 0: opener, index } of line.matchAll(/: |[>"]/g)) {
    const start = index + opener.length;
    // Escapes at most double it.
    if (end - start > 2 * password.length) continue;
    const value = bare(line.slice(start, end));
    if (value.length < 4 || value.length * 2 <= secret.length || !secret.includes(value)) continue;
    if (received || !/^[a-z]+$/i.test(value))
      return line.slice(0, start) + HIDDEN + line.slice(end);
  }
  return line;
}

/** Replace the value of TEST_USER_PASSWORD in Playwright's output. Its colors and cursor moves go too. */
export function hideTestPassword(text: string, env: NodeJS.ProcessEnv = process.env): string {
  const password = env.TEST_USER_PASSWORD?.trim();
  if (!password) return text;
  const isWord = /^[a-z]+$/i.test(password) || password.length < 8;
  /** A word has none of these characters around it. */
  const pattern = (before: string, after: string) => {
    const start = `(?:(?<=\\\\[nrt]|${PERCENT}[0-9A-Fa-f]{2}|[(\\s]/)|(?<!${before}))`;
    const found = passwordPattern(password);
    return new RegExp(isWord ? `${start}${found}(?!${after})` : found, 'gu');
  };
  const inText = pattern('[\\w/-]|\\w\\.', '[\\w-]|\\.\\w|/(?![dgimsuvy]+(?![\\w/-]))\\w');
  const inUrl = pattern('[\\p{L}\\p{N}]', '[\\p{L}\\p{N}]');
  return (
    text
      // They stand before a value, and in the middle of it where it differs.
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .replace(BASIC, (match, start: string, code: string) =>
        decodesTo(code, password) ? start + HIDDEN : match
      )
      .split(MARKERS)
      .map((part, i) =>
        i % 2 === 1
          ? part
          : part
              .replace(
                /(\bhttps?:\/\/[^/?#\s]+)([/?#]\S*)/g,
                (_, origin: string, rest: string) => origin + rest.replace(inUrl, HIDDEN)
              )
              .replace(inText, HIDDEN)
      )
      .join('')
      .replace(/^(.*?) aka (.*)$/gm, (line, element: string, locator: string) =>
        line.includes(HIDDEN) || sharesPiece(locator, password) ? `${element} aka ${HIDDEN}` : line
      )
      .replace(/^.+$/gm, (line) => hidePart(line, password))
  );
}

/** Replace the values of password fields in Playwright's accessibility tree. */
export function hidePasswordFields(tree: string): string {
  let field = -1;
  let hidden = false;
  return tree
    .split('\n')
    .flatMap((line) => {
      const indent = line.search(/\S/);
      if (field >= 0 && indent > field) {
        // Its content can be of any role; a property such as /placeholder is no value.
        if (indent === field + 2 && /^\s*- \//.test(line)) return line;
        const first = !hidden;
        hidden = true;
        return first ? `${' '.repeat(indent)}- text: ${HIDDEN}` : [];
      }
      field = -1;
      // YAML puts the key in single quotes when the label contains ": ".
      const [, key, label, value] =
        line.match(
          /^(\s*- '?(?:(?:text|search|combo|list)box|spinbutton|slider) "((?:[^"\\]|\\.)*)"[^:]*:)(.*)$/
        ) ?? [];
      if (!key || !/passw/i.test(label)) return line;
      field = indent;
      hidden = false;
      return value.trim() ? `${key} ${HIDDEN}` : line;
    })
    .join('\n');
}
