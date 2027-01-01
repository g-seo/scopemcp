import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

const root = join(import.meta.dirname, '../../..');
const webSource = 'apps/web/src';
const index = 'apps/web/index.html';
const oauth = 'apps/server/src/oauth.ts';
const notionSignIn = 'apps/server/src/notion-sign-in.ts';
const webFiles = readdirSync(join(root, webSource), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => relative(root, join(entry.parentPath, entry.name)))
  .sort();
const approvalCard = 'apps/server/src/approval-card.ts';
const pageStyle = 'apps/server/src/page-style.ts';
const files = [index, ...webFiles, oauth, notionSignIn, approvalCard, pageStyle];
const hangul =
  /[\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uAC00-\uD7AF\uD7B0-\uD7FF\uFFA0-\uFFDC\p{Script=Hangul}]/u;

function hangulIn(text: string): string[] {
  const decoded = text.replace(
    /\\u(?:\{([\da-f]+)\}|([\da-f]{4}))|&#(?:x([\da-f]+)|(\d+));/gi,
    (encoded: string, bracedHex, fixedHex, entityHex, entityDecimal) => {
      const codePoint = Number.parseInt(
        bracedHex ?? fixedHex ?? entityHex ?? entityDecimal,
        entityDecimal ? 10 : 16,
      );
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : encoded;
    },
  );
  return decoded.split(/\r?\n/).filter((line) => hangul.test(line));
}

it('scans the web entry point, web source tree, and OAuth pages', () => {
  expect(files).toContain(index);
  expect(files).toContain(oauth);
  expect(files).toContain(notionSignIn);
  expect(webFiles.length).toBeGreaterThanOrEqual(10);
});

it.each(files)('%s contains no Hangul and declares only English', (file) => {
  const source = readFileSync(join(root, file), 'utf8');
  expect(hangulIn(source)).toEqual([]);

  const languages = Array.from(
    source.matchAll(/\slang\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi),
    ([, doubleQuoted, singleQuoted, unquoted]) => doubleQuoted ?? singleQuoted ?? unquoted,
  );
  for (const language of languages) expect(language).toBe('en');
  if (file === index || file === notionSignIn || file === approvalCard)
    expect(languages).toEqual(['en']);
  if (file === pageStyle) expect(languages).toEqual([]);
  if (file === oauth) expect(languages).toEqual(['en', 'en']);
});

it.each(['로그인', '\\uB85C', '\\u{B85C}', '&#xB85C;', '&#47196;', '\uFFA1'])(
  'detects Hangul in %s',
  (source) => {
    expect(hangulIn(source)).toHaveLength(1);
  },
);

it('accepts English copy', () => {
  expect(hangulIn('Sign in')).toEqual([]);
});
