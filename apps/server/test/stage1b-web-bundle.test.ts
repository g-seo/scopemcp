import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, expect, it } from 'vitest';
import { makeApp } from './helpers.js';

const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
const sessionsPage = fileURLToPath(
  new URL('../../web/src/pages/SessionsPage.tsx', import.meta.url),
);
const SLUG_TAKEN =
  '이미 사용 중인 슬러그입니다. 철회된 프로파일이라면 아래 목록에서 범위 편집으로 다시 활성화하세요.';
const REVOKED_PROFILE_HINT =
  '철회된 프로파일입니다. 같은 슬러그는 새로 만들 수 없으며, 범위 편집에서 문서를 다시 저장하면 활성화됩니다.';
const required = [
  SLUG_TAKEN,
  REVOKED_PROFILE_HINT,
  'Claude와 ChatGPT 설정에서 Notion 내장 커넥터를 끄세요. 내장 커넥터는 ScopeMCP 범위를 거치지 않습니다.',
  'Claude와 ChatGPT의 통합 검색을 끄세요. 통합 검색은 연결된 서비스 전체를 검색할 수 있습니다.',
  'Claude와 ChatGPT의 교차 채팅 메모리를 끄세요. 다른 대화의 내용이 이 대화로 넘어올 수 있습니다.',
  'ScopeMCP 사용자 지정 커넥터만 사용하세요.',
  'Claude 또는 ChatGPT의 사용자 지정 커넥터에 이 주소를 입력하세요.',
  '이 링크를 사용할 수 없습니다. Claude 또는 ChatGPT에서 새 설정 링크를 요청하세요.',
  '문서 범위를 저장했습니다. Claude 또는 ChatGPT 대화로 돌아가세요.',
  'Claude 대화',
  'ChatGPT 대화',
  '프로파일 URL',
  '서명 세션 코드',
  '프로파일 URL 만들기',
  '/mcp/p/',
  'URL 복사',
  '서명 세션 만들기',
  '세션 코드 보기',
  '세션 코드 복사',
  '클라이언트 연결 초기화',
  '범위 편집',
  '세션 전체 철회',
  '/api/profiles',
  '/api/signed-sessions',
  '/reset-client',
  '/api/sessions/browse',
];
const forbidden = [
  'Claude에서 새 설정 링크를 요청하세요',
  'Claude 대화로 돌아가세요',
  'Claude의 사용자 지정 커넥터',
  'Claude 설정에서 Notion',
];
let bundle: string;

beforeAll(() => {
  if (!existsSync(join(webDist, 'index.html'))) {
    throw new Error('Build the web UI first: pnpm --filter @scopemcp/web run build');
  }

  const assets = join(webDist, 'assets');
  bundle = readdirSync(assets)
    .filter((file) => file.endsWith('.js'))
    .map((file) => readFileSync(join(assets, file), 'utf8'))
    .join('\n')
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
});

it.each(required)('includes %s in the built UI', (value) => {
  expect(bundle).toContain(value);
});

it.each(forbidden)('omits obsolete copy %s from the built UI', (value) => {
  expect(bundle).not.toContain(value);
});

it('serves the built UI and JavaScript through the gateway', async () => {
  const app = makeApp({ webDist });
  try {
    const routes = [
      '/ui/',
      '/ui/sessions',
      '/ui/bind?ticket=x',
      '/ui/approvals/abc',
      '/ui/audit',
      '/ui/setup',
      '/ui/login',
      '/ui/approvals',
    ];
    const index = readFileSync(join(webDist, 'index.html'), 'utf8');
    for (const path of routes) {
      const response = await app.fetch(path);
      expect(response.status, path).toBe(200);
      const text = await response.text();
      expect(text).toContain('<div id="root"></div>');
      expect(text).toBe(index);
    }
    const asset = index.match(/src="(\/ui\/assets\/[^"]+\.js)"/)?.[1];
    if (!asset) throw new Error('Missing JavaScript asset in the served UI');
    const response = await app.fetch(asset);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toMatch(/javascript/);
    expect(await response.text()).toBe(
      readFileSync(join(webDist, asset.slice('/ui/'.length)), 'utf8'),
    );
  } finally {
    app.db.$client.close();
  }
});

function between(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

it('validates the slug in createProfile instead of with outside-form input attributes', () => {
  const source = readFileSync(sessionsPage, 'utf8');
  const input = between(source, '<input\n                value={slug}', '/>');
  expect(input).toContain('onChange={(event) => setSlug(event.target.value)}');
  expect(input).toContain('maxLength={64}');
  expect(input).not.toMatch(/\brequired\b/);
  expect(input).not.toMatch(/\bpattern\b/);

  const createProfile = between(source, 'async function createProfile(', '\n  }\n');
  const validation = createProfile.search(/new RegExp\(`\^\$\{SLUG_PATTERN\}\$`\)\.test\(slug\)/);
  const request = createProfile.indexOf("api<{ mcpUrl: string; error?: string }>('/api/profiles'");
  expect(validation).toBeGreaterThanOrEqual(0);
  expect(request).toBeGreaterThan(validation);
  expect(createProfile.slice(validation, request)).toContain('setError(INVALID_SLUG);');
  // Drive verification can also return HTTP 409, so only slug_taken shows the slug message.
  const conflict = between(
    createProfile,
    "if (status === 409 && data.error === 'slug_taken') {",
    '}',
  );
  expect(conflict).toContain('setError(SLUG_TAKEN);');
  expect(createProfile.match(/SLUG_TAKEN/g)).toHaveLength(1);
  expect(source).toContain(`const SLUG_TAKEN =\n  '${SLUG_TAKEN}';`);
});

it('shows the revoked-profile hint on the card before the scope editor opens', () => {
  const source = readFileSync(sessionsPage, 'utf8');
  const card = between(source, '{sessions?.map((session) => {', '\n      })}');
  const guard = "{bindingKind === 'profile_url' && session.status === 'revoked' && (";
  const hint = between(card, guard, ')}');
  expect(hint).toContain(`'${REVOKED_PROFILE_HINT}'`);
  const editor = card.indexOf('{editing === session.id && (');
  expect(editor).toBeGreaterThan(card.indexOf(guard));
  expect(card.slice(editor)).not.toContain(REVOKED_PROFILE_HINT);
  expect(card.split(REVOKED_PROFILE_HINT)).toHaveLength(2);
});
