import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, expect, it } from 'vitest';
import { makeApp } from './helpers.js';

const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
const required = [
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
