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

/** A password character, or a run of the same kind, in every form Playwright and URLs write it. */
function anyForm(part: string): string {
  const code = part.charCodeAt(0).toString(16).padStart(2, '0');
  if (/^[a-z0-9]$/i.test(part)) return `(?:${part}|\\\\{1,2}x${code})`;
  // Playwright shows a run of white space as one space, and a URL can have + for it.
  if (/^[\s+]/.test(part)) return '(?:\\\\{0,3}[\\s+]|%20|%2[Bb]|\\\\{1,2}x20)+';
  // Each level of quotes doubles a backslash.
  if (part.startsWith('\\')) return `(?:\\\\|%5[Cc]){${part.length},${4 * part.length}}`;
  const percent = [...Buffer.from(part[0] === "'" ? "'" : part)]
    .map((byte) => `%${byte.toString(16).padStart(2, '0')}`)
    .map((byte) => byte.replace(/[a-f]/g, (hex) => `[${hex}${hex.toUpperCase()}]`))
    .join('');
  const html = HTML[part[0]] ? `|${HTML[part[0]]}` : '';
  const plain = literal(part[0] === "'" ? "'" : part);
  const form = `(?:(?:\\\\|%5[Cc]){0,3}(?:${percent}|${plain})|\\\\{1,2}x${code}${html})`;
  // YAML doubles an apostrophe.
  return part[0] === "'" ? `${form}{${part.length},${2 * part.length}}` : form;
}

/** Where Playwright cuts a long text, also in the middle of a character's form. */
const CUT = '(?:%[0-9A-Fa-f]?|\\\\{1,3})?(?:…|\\.{3})';

/** The password, or the start of it before a cut. */
function passwordPattern(password: string): string {
  if (password.length > 1000) return literal(password);
  const forms = (password.match(/[\s+]+|\\+|'+|[^\s\\'+]/gu) ?? []).map(anyForm);
  const start = forms.splice(0, 4).join('');
  return start + forms.reduceRight((rest, form) => `(?:${form}${rest}|${CUT})`, '');
}

/** What the action itself looks for in the output. */
const MARKERS = /(^[ \t]*Error Context:.*$|\b(?:Error: )?No tests found\b|\bnet::ERR_\w+)/m;

/** Name and password of an HTTP sign-in, in Base64. */
const BASIC = /\b(basic\s+)([\w+/-]{4,}={0,2})/gi;

/** Replace the value of TEST_USER_PASSWORD in Playwright's output. Its colors go too. */
export function hideTestPassword(text: string, env: NodeJS.ProcessEnv = process.env): string {
  const password = env.TEST_USER_PASSWORD?.trim();
  if (!password) return text;
  const isWord = /^[a-z]+$/i.test(password) || password.length < 8;
  /** A word has none of these characters around it. */
  const pattern = (before: string, after: string) => {
    const start = `(?:(?<=\\\\[nrt]|%[0-9A-Fa-f]{2}|[(\\s]/)|(?<!${before}))`;
    const found = passwordPattern(password);
    return new RegExp(isWord ? `${start}${found}(?!${after})` : found, 'gu');
  };
  const inText = pattern('[\\w/-]|\\w\\.', '[\\w-]|\\.\\w|/(?![dgimsuvy]+(?![\\w/-]))\\w');
  const inUrl = pattern('[\\p{L}\\p{N}]', '[\\p{L}\\p{N}]');
  return (
    text
      // They stand before a value, and in the middle of it where it differs.
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(BASIC, (match, start: string, code: string) =>
        Buffer.from(code, 'base64').includes(':') ? start + HIDDEN : match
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
