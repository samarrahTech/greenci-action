import { codeBlock, detailsBlock, inertText } from '../src/text';

describe('inertText', () => {
  it.each([
    ['e2e/a.spec.ts', '`e2e/a.spec.ts`'],
    ['a `b` c', '``a `b` c``'],
    ['`a`', '`` `a` ``'],
    ['a\r\n\n  ``b``', '``` a   ``b`` ```'],
    [' \n', '`(none)`'],
  ])('shows %j as it is, on one line', (text, expected) => {
    expect(inertText(text)).toBe(expected);
  });
});

it('cuts a very long name or reason, so the rest of the report keeps its place', () => {
  expect(inertText('x'.repeat(9000))).toBe('`' + 'x'.repeat(2000) + '`');
  expect(inertText('`a'.repeat(200_000))).toHaveLength(2006);
});

describe('quoted text with long backtick runs', () => {
  it.each([3, 49, 50, 51, 80, 255, 600])('cannot be closed by a run of %i', (length) => {
    const text = `a${'`'.repeat(length)}b`;
    for (const quoted of [inertText(text), codeBlock(text).trim()]) {
      const [delimiter] = quoted.match(/^`+/) ?? [''];
      const inside = quoted.slice(delimiter.length, -delimiter.length).match(/`+/g) ?? [];
      expect(quoted.endsWith(delimiter)).toBe(true);
      expect(inside).toHaveLength(1);
      expect(inside[0].length).toBeLessThan(delimiter.length);
      expect(delimiter.length).toBeLessThanOrEqual(80);
    }
  });
});

describe('codeBlock', () => {
  it('indents every line, whatever the line ends', () => {
    expect(codeBlock('a\r\nb\rc\n', '  ')).toBe('  ```\n  a\n  b\n  c\n  \n  ```\n');
  });
});

describe('detailsBlock', () => {
  it('shows five lines and at most 2,000 characters', () => {
    const lines = detailsBlock('Error', '1\n2\n3\n4\n5\n6');
    expect(lines).toBe(
      '  <details><summary>Error</summary>\n\n  ```\n  1\n  2\n  3\n  4\n  5\n  ```\n  </details>\n\n'
    );
    expect(detailsBlock('Error', 'x'.repeat(9000)).match(/x+/g)).toContain('x'.repeat(2000));
  });
});
