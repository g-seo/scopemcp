# ScopeMCP — 아키텍처 설계서 (Architecture Design v2.1)

- **버전**: v2.1 (Stage 2 `Claude와 ChatGPT × Notion·Google Drive`, 혼합 세션·개인 GCP OAuth·휴면 권한·서비스 간 링크 마스킹 지원)
- **기반 근거**: `[oss] ScopeMCP` 기획서, 7대 기술 검증, 라이브 Claude.ai & `mcp.notion.com` 스파이크 A·B·C _(원자료는 실제 워크스페이스 식별자를 포함해 저장소에 공개하지 않는다)_

---

## 1. 확정된 4대 핵심 아키텍처 결정 (One-Way Doors)

초기 MVP는 Notion·Google Drive 읽기 전용 접근 제어에 집중하되, 향후 비계층형 서비스·플러그인 어댑터·권한 세분화로 리라이트 없이 확장하기 위해 바꾸기 어려운 핵심 경계 4가지를 처음부터 고정한다.

1. **범용 정책·승인 데이터 모델 (`Typed Selector + Actions`)**:
   - 규칙 테이블에 `root_id`, `include_children` 같은 계층 전용 컬럼을 박지 않고 `adapter_id + selector_type + selector_json + actions_json`으로 일반화한다. _(MVP는 `hierarchy` + `["read"]`만 사용)_
   - 승인 테이블도 `kind('scope_expansion' | 'write_action') + payload_json`으로 일반화한다.
2. **Core ↔ Adapter 제어 반전(IoC) 경계**:
   - **Core Runtime이 OAuth·암호화 Token Vault·업스트림 MCP 전송·`read`/`write` 허용 목록 차단을 독점**한다.
   - 어댑터는 선언적 `manifest`와 **`async` 메서드 2개**(`browseScope`, `executeTool`)만 구현하며, 인자와 결과는 JSON으로 직렬화할 수 있어야 한다. 소속 판정과 0-Leak 마스킹의 정확성은 어댑터가 책임지고, 증명하지 못하면 `DENY`를 반환한다. 어댑터가 원시 OAuth 토큰이나 범용 `callTool` 권한을 직접 갖지 못하므로, 향후 외부 어댑터에 버그가 있어도 Core가 읽기 전용·감사·보안 경계를 강제할 수 있고 필요 시 워커/프로세스 격리로 무수정 전환이 가능하다.
3. **어댑터 네임스페이스 도구 노출 (`<adapter>_<tool>`)**:
   - `notion_search`, `notion_fetch`, `notion_query_database`, `gdrive_search`, `gdrive_read`처럼 어댑터별 전용 도구를 노출해 서비스 고유 스키마와 LLM 호출 정확도를 확보한다.
   - 어댑터 증가에 따른 컨텍스트 비대화는 **연결·활성화된 어댑터 도구만 동적 노출**하는 방식으로 제어한다.
4. **테넌시·세션·인증의 3중 분리**:
   - 1인 셀프호스팅이라도 모든 핵심 테이블에 `user_id`를 필수 스코프로 강제한다.
   - 세션은 특정 클라이언트에 종속시키지 않고 `binding_kind + external_key` 추상화(1순위 전용 프로파일 URL `/mcp/p/:profileSlug`(호스트 `_meta` 무시), 2순위 `/mcp`의 호스트 주입 `_meta["com.anthropic/session"]`·`_meta["openai/session"]`, 3순위 `/mcp`의 서명 `session_token`) + **완전 Stateless MCP(`server/discover` 포함)**로 처리한다.
   - **Data Plane(OAuth 2.1 Bearer)**과 **Control Plane(Human Cookie + CSRF)**을 물리적으로 분리하고, Token Vault 암호화 포맷에 버전 헤더(`v`, `alg`, `key_id`)를 고정한다.

---

## 2. 시스템 컨텍스트 및 배포 토폴로지

단일 프로세스/단일 Docker 컨테이너 셀프호스팅을 기본으로 한다.

```mermaid
flowchart LR
    subgraph Client["AI 클라이언트 (단독 진입점 운영)"]
        Claude["Claude.ai / Claude Desktop"]
        ChatGPT["ChatGPT"]
    end

    subgraph Edge["공인 HTTPS 진입점 (Port 443)"]
        Tunnel["Cloudflare Tunnel / Reverse Proxy (TLS)"]
    end

    subgraph Host["ScopeMCP Self-Hosted Runtime (Single Container)"]
        OAuth["OAuth 2.1 Server\n(PKCE S256 + DCR + RFC 8707)"]
        MCP["Stateless MCP Gateway\n(/mcp, /mcp/p/:slug)"]
        WebUI["Control Plane API & Web UI\n(Human Cookie + CSRF)"]
        Core["Core Policy & Approval Engine\n(SessionResolver, Action Gate, Audit)"]
        Transport["Core Upstream Transport\n(Allowlist Enforcer + Single-Flight Vault)"]
        subgraph Adapters["Pluggable ScopeAdapters (JSON Hooks)"]
            AN["adapter-notion"]
            AD["adapter-gdrive"]
            AX["future adapters (...)"]
        end
        DB[("SQLite (WAL) via Drizzle ORM")]
    end

    subgraph Upstream["공식 원격 MCP 서버"]
        NotionMCP["mcp.notion.com/mcp"]
        DriveMCP["drivemcp.googleapis.com/mcp/v1"]
    end

    Claude -->|HTTPS + OAuth 2.1 + _meta| Tunnel
    ChatGPT -->|HTTPS + OAuth 2.1 + _meta| Tunnel
    Tunnel --> OAuth
    Tunnel --> MCP
    Tunnel --> WebUI

    MCP --> Core
    WebUI --> Core
    Core <--> Adapters
    Core --> Transport
    OAuth --> DB
    Core --> DB
    Transport --> DB

    Transport -->|HTTPS Bearer| NotionMCP
    Transport -->|HTTPS Bearer + x-goog-user-project| DriveMCP
    GoogleOAuth["Google OAuth 2.0\n(개인 GCP OAuth 클라이언트)"]
    Transport -->|OIDC + drive.readonly| GoogleOAuth
```

---

## 3. Core ↔ Adapter SDK 계약 (`@scopemcp/adapter-sdk`)

모든 어댑터는 아래 인터페이스를 구현하며, **업스트림 호출은 반드시 Core가 주입하는 `ScopedUpstreamInvoker`를 통해서만** 수행한다.

```ts
export type ActionType = 'read' | 'write';

export interface ScopeRule {
  id: string;
  sessionId: string;
  adapterId: string;
  selectorType: string; // e.g. 'hierarchy' | 'container' | 'filter'
  selector: Record<string, unknown>; // validated by adapter.manifest.selectorSchema
  actions: ActionType[]; // MVP: ['read']
  displayLabel: string; // UI display only — NEVER trusted for authorization!
}

export interface UpstreamToolSpec {
  upstreamName: string; // e.g. 'notion-fetch'
  action: ActionType; // Core blocks 'write' unless rule.actions permits it
}

export interface AdapterManifest {
  id: string; // e.g. 'notion'
  displayName: string;
  upstreamEndpoint: string; // e.g. 'https://mcp.notion.com/mcp'
  authSpec: {
    kind: 'oauth21_dcr' | 'oauth2_gcp';
    scopes: string[];
  };
  selectorSchema: Record<string, unknown>; // JSON Schema for validation & dynamic Web UI picker
  exposedTools: Array<{
    name: string; // namespaced: '<adapter>_<tool>', e.g. 'notion_fetch'
    description: string;
    action: ActionType;
    inputSchema: Record<string, unknown>;
    requiredUpstreamTools: string[];
  }>;
  upstreamAllowlist: UpstreamToolSpec[]; // Enforced strictly by Core Transport!
}

/**
 * Injected by Core — adapter NEVER sees raw OAuth tokens and CANNOT invoke unlisted tools.
 */
export interface ScopedUpstreamInvoker {
  invoke(upstreamToolName: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface ScopeAdapter {
  readonly manifest: AdapterManifest;

  /** Powers Web UI scope picker (e.g. Notion URL -> direct children tree) */
  browseScope(
    upstream: ScopedUpstreamInvoker,
    input: Record<string, unknown>,
  ): Promise<{ root: ScopeNode; children: ScopeNode[] }>;

  /** Executes a namespaced MCP tool using strictly verified rules and live upstream calls */
  executeTool(params: {
    toolName: string;
    args: Record<string, unknown>;
    rules: ScopeRule[];
    allowedActions: ActionType[];
    upstream: ScopedUpstreamInvoker;
    sessionCaps: SessionCapabilityBag; // e.g. authorized notion-file-block:// refs
  }): Promise<AdapterToolOutcome>;
}

export interface ScopeNode {
  resourceId: string;
  resourceType: string;
  title: string; // UI display only — NEVER trusted for authorization!
  hasChildren: boolean;
}

/** Async, so an adapter can move to a separate process without changes */
export interface SessionCapabilityBag {
  has(ref: string): Promise<boolean>;
  grant(ref: string): Promise<void>;
}

interface OutcomeBase {
  reasonCode: string; // Stored in audit_logs (never leaked raw to LLM on DENY)
  targetId?: string | null; // Normalized resource ID for audit log
}

/** A DENY outcome cannot carry a payload */
export type AdapterToolOutcome =
  | (OutcomeBase & { decision: 'ALLOW'; sanitizedPayload: unknown })
  | (OutcomeBase & { decision: 'DENY'; sanitizedPayload?: never });
```

### Core가 어댑터 바깥에서 강제하는 6대 불변 보안 규칙

1. **Tool Allowlist & Action Gate**: `manifest.exposedTools`에 없거나 `rule.actions`에 포함되지 않은 `action`(`write`) 호출은 어댑터 진입 전 Core가 즉시 차단.
2. **Upstream Transport Gate**: `ScopedUpstreamInvoker.invoke(name, args)`는 `manifest.upstreamAllowlist`에 등록되고 현재 허용된 `action`에 부합하는 업스트림 도구명만 통과. _(원시 토큰은 Core Vault 내부에서만 주입)_
3. **Zero-Cache Live Enforcement**: Core는 본문·판정 결과를 캐시하지 않으며 매 호출마다 어댑터의 실시간 검증을 실행.
4. **Opaque Error Normalization**: `decision === 'DENY'`이거나 업스트림 오류 발생 시 Core가 일괄적으로 단일 불투명 오류(`ACCESS_DENIED_OR_NOT_FOUND`)로 변환해 존재 오라클과 업스트림 메타데이터(`integration_id`, `request_id`, `spaceId`)를 원천 제거.
5. **Metadata-Only Audit Logging**: Core가 모든 `ALLOW`/`DENY`/`PENDING`/`APPROVED`/`REVOKED` 이벤트를 `audit_logs`에 자동 기록(원문·제목·스니펫·토큰 배제). `target_id`는 출처가 증명된 값만 그대로 저장한다. UUID(Notion)는 그대로, 검색처럼 대상이 없으면 `NULL`로 저장한다. UUID가 아닌 Drive ID는 같은 호출에서 업스트림 응답이 그 ID를 명시한 `ALLOW`와 라이브 `get_file_metadata`로 확인된 `REVOKED`에서만 그대로 저장한다. 이때도 10자 미만이거나 토큰 형식(`root`, `scp_`, `smcp_*`, `ya29`, `1//`, JWT, base64url JSON, 긴 16진수)이면 저장하지 않는다. 그 밖의 `DENY`·`PENDING`·`APPROVED`·검증 불가 대상은 `<adapterId>:sha256:<16hex>`로 저장한다.
6. **Cross-Service Masking**: 혼합 세션에서 Core(`runAdapterTool`)가 어댑터 출력 속 다른 서비스 링크(Notion 본문의 Drive 링크, Drive 본문의 Notion 링크)를 검사한다. 세션이 그 정확한 리소스를 명시적으로 허용한 경우에만 남기고, 나머지는 라벨까지 `[masked]`로 치환한다. 각 어댑터에는 자기 규칙만 전달하고, 마스킹 허용 목록은 응답 전달 시점에 설정·활성 상태 어댑터의 규칙으로만 다시 읽는다.

---

## 4. 프로토콜·세션·어댑터별 세부 설계

### 4.1 Front-Door Protocol Layer (`OAuth21Module` + `McpProtocolHandler`)

- **OAuth 2.1 서버 규격** (Spike A에서 Claude.ai 실측 통과):
  - `GET /.well-known/oauth-protected-resource` (및 `/mcp` 하위 경로) — RFC 9728
  - `GET /.well-known/oauth-authorization-server` — RFC 8414
  - `POST /register` — RFC 7591 DCR (허용 redirect host 화이트리스트: `claude.ai`, `chatgpt.com`, `chat.openai.com`, `localhost`/`127.0.0.1`)
  - `GET /authorize` + `POST /authorize/approve` — PKCE `S256` 필수, RFC 8707 `resource` 검증, Human Cookie + CSRF 확인 후 단일 사용 `code` 발급
  - `POST /token` — `authorization_code` + `refresh_token` 회전(재사용 시 패밀리 전체 폐기)
  - CORS `Access-Control-Expose-Headers: Mcp-Session-Id, WWW-Authenticate` 필수
- **Stateless MCP 핸들러**:
  - `server/discover` 정식 구현 + `initialize` 호환 지원.
  - 서버 재시작 후 이전 `Mcp-Session-Id`로 `tools/call`이 들어와도 OAuth Bearer와 세션 바인딩이 유효하면 정상 처리(404 미반환).
  - `tools/list`는 공통 도구 3종(`scope_setup`, `scope_status`, `scope_request_expansion`) + **서버에 설정되고 사용자가 연동·활성화한 어댑터의 `exposedTools`**만 동적 반환한다. 활성 어댑터가 하나도 없으면 `scope_status`만 노출한다.
  - `scope_request_expansion`의 입력 스키마는 `anyOf`/`oneOf` 없는 평면 스키마(`adapterId` enum + 통합 `selector` + `reason`)이며, 활성 어댑터 조합에 따라 `adapterId` enum과 `resourceType`·`resourceId` 패턴을 동적으로 만든다. 어댑터별 selector 검증은 서버가 다시 수행한다.

### 4.2 Session Resolution Layer (`SessionResolver`)

| 우선순위 | 식별 소스 | 대상 | 비고 |
| :---: | :--- | :--- | :--- |
| **1순위** | 엔드포인트 URL `/mcp/p/:profileSlug` | 반복 작업 프로파일 / CLI | URL에 정책 고정. 호스트 `_meta` 키가 하나 또는 둘 모두 있어도 무시하며, `session_token` 인자는 `SESSION_HOPPING_DETECTED`로 거부한다. |
| **2순위** | `/mcp`의 `_meta["com.anthropic/session"]` / `_meta["openai/session"]` | Claude.ai / ChatGPT | 별도의 코드를 붙여넣을 필요가 없다. 두 키가 함께 오면 `AMBIGUOUS_SESSION_META`, 호스트 키와 세션 코드가 함께 오면 `SESSION_HOPPING_DETECTED`로 거부한다. |
| **3순위** | `/mcp`의 도구 인자 `session_token` (`scp_<sid>_<hmac>`) | 호스트 세션 미지원 클라이언트 | `(userId, sessionId)`를 HMAC-SHA256으로 서명한다. VaultKeyring의 키에서 HKDF-SHA256으로 서명용 키를 파생하며, `VAULT_PREVIOUS_KEYS`에 포함된 이전 키로도 검증한다. |

- 슬러그별 RFC 9728 보호 리소스 메타데이터 경로는 `/.well-known/oauth-protected-resource/mcp/p/:slug`이며, 메타데이터 요청에서는 슬러그의 형식만 검증한다.
- 접근 토큰은 RFC 8707의 정확한 리소스 URL에 바인딩된다. `resource`를 생략하면 `/mcp`에만 바인딩되며, 해당 토큰으로 `/mcp/p/:slug`에 요청하면 HTTP 401을 반환한다.
- 인증된 요청의 프로파일 슬러그를 찾을 수 없으면 `PROFILE_NOT_FOUND`를 반환한다. 프로파일은 웹 UI에서 생성한다.
- 서명 세션 코드는 인증된 제어 평면 웹 UI에서만 발급한다. 첫 사용 시 OAuth `client_id`를 `external_key = '<sessionId>:<clientId>'` 형식으로 저장한다. 같은 `Mcp-Session-Id`에서 코드를 바꾸면 요청을 거부한다. 이 전송 단위 상태는 메모리에 유지되며 재시작 시 초기화된다.
- 사용자는 쿠키 인증과 CSRF 검증을 거쳐 `POST /api/sessions/:id/reset-client`로 클라이언트 연결을 초기화할 수 있다. 세션 철회 시에도 연결이 초기화된다.
- `/mcp`에 바인딩 정보 없이 요청하면 `SESSION_REQUIRED`를 반환하고 서명 세션이나 프로파일 URL 설정 방법을 안내한다. 호스트 세션의 범위를 설정할 때는 15분 동안 유효한 `bind_ticket`으로 웹 UI를 연다.

### 4.3 `adapter-notion` (Stage 1a — 라이브 Spike B 실측 반영)

- **업스트림 허용 도구 (`upstreamAllowlist`)**: `notion-fetch`, `notion-search`, `notion-query-data-sources`(`mode: 'rows'` 강제) 3개만 선언.
- **노출 도구**: `notion_search`, `notion_fetch`, `notion_query_database`.
- **계층 판정 (Fail-Closed)**:
  1. Direct Root 일치 → 0-hop 허용.
  2. DB/DB Row의 `<ancestor-path>` UUID 체인 일치 → 0-hop 허용.
  3. `<ancestor-path>`가 비어 있는 일반 하위 페이지 → `"path"`를 힌트로만 사용해 허용 루트부터 `<content>...</content>` 내부의 `<page url="...">` / `<database url="...">` 태그를 추적하는 **Path-Guided Top-Down 구조 증명** (`maxDepth = 10`, `maxHops = 20`).
  4. 페이지 소유 `Folder`는 라이브 실측상 부모 본문·`<ancestor-path>` 모두 누락되므로, 1a에서는 Folder 자체 URL을 직접 루트로 추가하는 방식만 허용(실측 완료).
- **다중 루트 검색 (`notion_search`)**: 중복 하위 루트 축약 + 동시성 풀(max 4) + `page_url` 푸시다운 + 철회 루트(`validation_error`) 격리 + 로컬 재랭킹.
- **0-Leak 마스킹**: `<content>` 한정 자식 마스킹(`includeDescendants=false`), 멀티라인 `<synced-block-reference>`·`<mention>`·Markdown 링크·**프로토콜 없는 베어 URL(`app.notion.com/p/...`)**·`"path"`/`<ancestor-path>` 루트 경계 절단·`<parent-data-source-schema>`·`database_preview.rows` 전수 정제.

### 4.4 `adapter-gdrive` (Stage 2)

- 패키지 `@scopemcp/adapter-gdrive`, 어댑터 ID `gdrive`, `authSpec` `oauth2_gcp`(`drive.readonly`, `openid`). 게이트웨이(`apps/server`)에 Notion 어댑터와 함께 등록되며, 연결·바인딩·승인은 4.5의 게이트웨이 통합 규칙을 따른다.
- `drivemcp.googleapis.com/mcp/v1` 대상 읽기 전용 3개 도구(`get_file_metadata`, `read_file_content`, `search_files`)만 선언한다. 노출 도구는 `gdrive_search`, `gdrive_read` 2개이며 `includeComments` 인자는 노출하지 않는다.
- 규칙 Selector: `resourceId`(대소문자 구분, `^[A-Za-z0-9_-]{1,128}$`, 리터럴 `root` 거부), `resourceType`(`file`·`folder`), `includeDescendants`. `browseScope`는 `root`·My Drive URL을 실제 루트 폴더 ID로 변환하고 휴지통 항목·바로가기를 거부한다.
- `gdrive_search`: `includeDescendants: true` 폴더마다 `'<folderId>' in ancestors and trashed = false and fullText contains '<escaped>'` 푸시다운(동시성 max 4). 직접 파일 규칙은 라이브 제목과 로컬 비교하며 형제 항목을 나열하지 않는다. 모든 결과를 라이브 재검증한다.
- `gdrive_read`: 조기 중단(Early-Stop) 조상 탐색 + 병렬 투기적 읽기(`read_file_content({ fileId, includeComments: false })`, 거부 시 본문 폐기). 본문은 `fileContent`만 사용하고 `commentThreads`는 버린다.
- Shared Drive: `parentId`가 실제로 없을 때만 `sharedDriveId`(또는 `driveId`)로 대체하며, 해당 Shared Drive 루트가 승인된 경우에만 허용한다. 승인된 하위 폴더의 형제 폴더나 접근 불가한 중간 조상을 건너뛰지 않는다.
- 바로가기(`application/vnd.google-apps.shortcut`): 바로가기 자체와 `shortcutDetails.targetId`(또는 `targetFileId`) 대상이 모두 범위 안에 있어야 한다. 체인·순환·폴더 대상은 거부한다. 탐색 한도는 `maxDepth = 10`, 후보당 `maxHops = 20`.
- 0-Leak: 경로는 승인 경계부터만 표시하고, 증명되지 않은 Drive·Docs·Sheets·Slides 링크(라벨 포함)와 베어 URL을 `[masked]`로 치환한다.
- 거부 정규화: 없는 파일, 접근 불가, 형식이 잘못된 메타데이터, 범위 밖으로 이동한 파일, 휴지통 항목, 범위 밖을 가리키는 바로가기, 업스트림 오류(HTTP 5xx 포함)는 모두 같은 `ACCESS_DENIED_OR_NOT_FOUND` 오류가 된다.

### 4.5 Google Drive 게이트웨이 통합 (Stage 2)

- **개인 GCP OAuth 설정**: 운영자는 자기 GCP 프로젝트에서 `drive.googleapis.com`과 `drivemcp.googleapis.com`을 사용 설정하고 웹 애플리케이션 유형의 OAuth 클라이언트를 만든다. 리디렉션 URI는 `${PUBLIC_BASE_URL}/api/adapters/gdrive/callback`이다. 서버는 `GOOGLE_CLIENT_ID`·`GOOGLE_CLIENT_SECRET`(둘 다 또는 둘 다 생략), 선택 값 `GOOGLE_CLOUD_PROJECT`(Drive MCP 요청에만 `x-goog-user-project` 헤더로 전송), `GDRIVE_MCP_URL`(로컬 목 테스트용)을 환경 변수로 읽는다. Docker Compose는 `.env`를 선택적으로 읽은 뒤 컨테이너용 `HOST`·`PORT`·`DATABASE_PATH`·`WEB_DIST`를 고정해 덮어쓴다.
- **설정·활성 게이팅**: 어댑터는 서버에 설정되어 있고(`configured`) 사용자 자격 증명이 `active`일 때만 사용할 수 있다. Google 설정이 없으면 SQLite에 이전 자격 증명이 남아 있어도 상태는 `not_configured`이고, Drive 관련 연결·탐색·저장·호출에서 Google 네트워크 요청을 전혀 보내지 않는다. 대시보드는 설정 방법을 안내하고 연결 버튼을 비활성화한다.
- **휴면 권한(Dormant Grants)**: 설정되지 않았거나 다시 로그인이 필요한 어댑터의 기존 규칙은 SQLite에 그대로 두되, MCP 출력(`scope_status` 규칙, `tools/list`, `tools/call`)과 서비스 간 마스킹 허용 목록에서 완전히 제외한다. 웹 UI에서는 다른 서비스를 편집하면서 휴면 규칙을 그대로 유지하거나 명시적으로 제거할 수 있지만, 새 Drive 규칙은 추가할 수 없다. 그대로 유지하는 휴면 규칙은 업스트림 호출 없이 저장된 행 그대로 보존한다.
- **계정 고정(Account Pinning)과 트랜잭션 무효화**: 연결 시 검증된 OIDC `sub`의 해시(`accountKeyHash`)를 저장한다. 같은 계정으로 다시 연결하면 Drive 규칙과 대기 중인 승인을 유지한다. 다른 계정으로 다시 연결하거나 연결을 해제하면, 자격 증명 변경과 같은 DB 트랜잭션에서 그 사용자의 모든 `gdrive` 규칙을 삭제하고 대기 중인 `gdrive` 승인을 만료한다. 진행 중인 Drive 호출은 시작 시점의 계정을 고정하므로, 호출 도중 계정이 바뀌면 실패 처리되어 새 계정의 콘텐츠를 이전 권한으로 반환하지 않는다.
- **라이브 검증**: `/api/bind`, `/api/profiles`, `/api/signed-sessions`, `/api/sessions/:id/rules`, `/api/approvals/:id/approve`로 새 Drive 규칙을 저장하기 전에 `get_file_metadata`로 ID 일치(대소문자 구분), 파일·폴더 유형 일치, 휴지통·바로가기 아님을 확인한다. 검증에 실패하면 DB를 바꾸지 않고 바인드 티켓도 소비하지 않는다. 제목·라벨·요청 데이터는 증거로 쓰지 않는다. 리터럴 `root`는 규칙으로 저장하지 않으며, `browseScope`만 이를 실제 폴더 ID로 바꾼다.
- **통합 저장(Unified Save)**: 한 화면에서 Notion과 Drive 범위를 함께 고르고 `{ rules: [{ adapterId, selector, displayLabel }] }`를 한 번 저장하면 세션 전체를 교체하고 그 세션의 대기 중인 승인을 모두 만료한다. 기존 단일 어댑터 형식 `{ adapterId, rules }`는 그 어댑터의 규칙과 승인만 교체한다. `GET /api/bind`는 `(userId, bindingKind, externalKey)`가 정확히 일치하는 세션의 기존 규칙(휴면 규칙 포함)을 미리 불러온다. 중복은 `(adapterId, resourceId)` 단위로 판정하므로 서비스 간 같은 ID와 대소문자만 다른 Drive ID를 함께 저장할 수 있다.
- **오류 구분**: 설정·활성 Drive 규칙이 있는 세션에서 리소스가 거부되면 `ACCESS_DENIED_OR_NOT_FOUND`를 반환한다. 해당 어댑터의 규칙이 하나도 없거나 세션이 철회되었으면 `SCOPE_NOT_CONFIGURED`를 반환한다. 호스트 세션에는 새 설정 링크(`setupUrl`)를, 폴백 세션에는 관리 주소(`manageUrl`)를 함께 보낸다.

---

## 5. 핵심 시퀀스 다이어그램

### Flow A: Claude.ai Zero-Paste 첫 대화 바인딩 & 어댑터 경유 조회

```mermaid
sequenceDiagram
    actor User as 사용자 (Claude.ai / 브라우저)
    participant Claude as Claude.ai Backend
    participant Core as ScopeMCP Core
    participant Adapter as adapter-notion
    participant Transport as Core Upstream Transport
    participant Notion as mcp.notion.com

    User->>Claude: "강의 노트 범위로 ScopeMCP 설정해줘"
    Claude->>Core: POST /mcp tools/call(scope_setup)<br/>Bearer + _meta["com.anthropic/session"]="v1.e1d3..."
    Core-->>Claude: 1클릭 설정 링크 반환 (/ui/bind?ticket=...)
    Claude-->>User: 설정 링크 안내

    User->>Core: 브라우저 로그인 → 서비스 전환(Notion / Google Drive) → 주소 입력 → 하위 트리 선택 → [저장] 1회
    Core->>Core: 새 Drive 규칙 라이브 검증(get_file_metadata, 계정 고정)
    Core->>Core: work_sessions + session_scope_rules(adapterId별 selector_json, actions=["read"]) 한 트랜잭션으로 저장

    User->>Claude: "다익스트라 내용 찾아서 읽어줘"
    Claude->>Core: tools/call(notion_fetch, id=ChildPage)<br/>_meta["com.anthropic/session"]="v1.e1d3..."
    Core->>Core: SessionResolver + Action Gate("read") 통과
    Core->>Adapter: executeTool("notion_fetch", rules, scopedInvoker)
    Adapter->>Transport: invoke("notion-fetch", {id: ChildPage})
    Transport->>Transport: Allowlist 검증 + AES-256-GCM Vault 토큰 주입
    Transport->>Notion: POST /mcp notion-fetch
    Notion-->>Transport: Raw Page XML
    Adapter->>Transport: Top-Down <page> 구조 증명 (Root → ... → ChildPage)
    Adapter-->>Core: {decision: "ALLOW", sanitizedPayload}
    Core->>Core: Audit Log 기록 (메타데이터 전용)
    Core->>Core: 서비스 간 링크 마스킹 (명시 허용되지 않은 Drive 링크 → [masked])
    Core-->>Claude: 0-Leak 정제된 본문 반환
```

### Flow B: 프롬프트 인젝션 방어 & Out-of-Band 승인 (범위 확장 / 향후 쓰기 승인 공용)

```mermaid
sequenceDiagram
    actor User as 사용자
    participant Claude as Claude.ai
    participant Core as ScopeMCP Core
    participant UI as Control Plane Web UI

    Claude->>Core: tools/call(scope_request_expansion, adapterId="gdrive", selector={...}, reason=...)
    Core->>Core: approval_requests(kind="scope_expansion", status="PENDING", csrf_nonce) 저장
    Core-->>Claude: status=PENDING_USER_APPROVAL + approvalUrl (/ui/approvals/:id)

    Note over Claude,Core: MCP Bearer로 POST /api/approvals/:id/approve 호출 시 403 차단

    User->>UI: approvalUrl 접속 (Human Cookie 확인) → 대상·세션 확인 → [승인]
    UI->>Core: POST /api/approvals/:id/approve (CSRF + csrfNonce)
    Core->>Core: Drive 대상 라이브 검증(get_file_metadata) → 지정 세션에만 ScopeRule 추가 + Audit Log 기록
    Core-->>UI: APPROVED (타 동시 세션 무영향)
```

---

## 6. 범용 SQLite 스키마 (Drizzle ORM 기반, PostgreSQL 이식 대비)

```sql
-- 1. 사용자 및 Human Control Plane 세션 (초기 1인 셀프호스팅 + 멀티유저 확장 대비)
CREATE TABLE users (
  id                 TEXT PRIMARY KEY,
  email              TEXT UNIQUE,
  password_hash      TEXT,
  notion_user_id_hash TEXT UNIQUE,
  created_at         INTEGER NOT NULL
);

CREATE TABLE web_ui_sessions (
  session_hash       TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_secret        TEXT NOT NULL,
  expires_at         INTEGER NOT NULL
);

-- 2. Front-Door OAuth 2.1 서버
CREATE TABLE oauth_clients (
  client_id          TEXT PRIMARY KEY,
  client_secret_hash TEXT,
  client_name        TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL,
  auth_method        TEXT NOT NULL,
  created_at         INTEGER NOT NULL
);

CREATE TABLE oauth_tokens (
  token_hash         TEXT PRIMARY KEY,
  token_type         TEXT NOT NULL,         -- 'access' | 'refresh'
  family_id          TEXT NOT NULL,         -- refresh rotation reuse 탐지
  client_id          TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resource           TEXT NOT NULL,         -- RFC 8707 audience
  scope              TEXT NOT NULL,
  revoked_at         INTEGER,
  expires_at         INTEGER NOT NULL
);

-- 3. 암호화 Upstream Token Vault (버전·키 ID 헤더 포함)
CREATE TABLE upstream_credentials (
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  adapter_id         TEXT NOT NULL,         -- 'notion' | 'gdrive' | ...
  key_id             TEXT NOT NULL,         -- 마스터키 로테이션 식별자
  encrypted_blob     TEXT NOT NULL,         -- JSON {v:1, alg:'aes-256-gcm', key_id, iv, tag, data}
  status             TEXT NOT NULL,         -- 'active' | 'reauth_required' (서버 미설정 어댑터는 API에서 'not_configured'로 보고)
  updated_at         INTEGER NOT NULL,
  PRIMARY KEY (user_id, adapter_id)
);

-- 4. 클라이언트 무관 작업 세션 추상화
CREATE TABLE work_sessions (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label              TEXT NOT NULL,
  binding_kind       TEXT NOT NULL,         -- 'anthropic_session' | 'openai_session' | 'profile_url' | 'signed_token'
  external_key       TEXT,
  status             TEXT NOT NULL DEFAULT 'active',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  UNIQUE (user_id, binding_kind, external_key)
);

CREATE TABLE bind_tickets (
  ticket_hash        TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  binding_kind       TEXT NOT NULL,
  external_key       TEXT NOT NULL,
  used_at            INTEGER,
  expires_at         INTEGER NOT NULL
);

-- 5. 범용 접근 제어 규칙 (계층형·비계층형·읽기/쓰기 확장 수용)
CREATE TABLE session_scope_rules (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id         TEXT NOT NULL REFERENCES work_sessions(id) ON DELETE CASCADE,
  adapter_id         TEXT NOT NULL,         -- 'notion' | 'gdrive' | ...
  selector_type      TEXT NOT NULL,         -- 'hierarchy' | 'container' | 'filter' | ...
  selector_json      TEXT NOT NULL,         -- 예: {"resourceId":"...","resourceType":"page","includeDescendants":true}
  actions_json       TEXT NOT NULL,         -- MVP: '["read"]'
  display_label      TEXT NOT NULL,         -- UI 표시 전용 (판정 미사용)
  added_via          TEXT NOT NULL,         -- 'initial_bind' | 'ui_edit' | 'expansion_approval'
  created_at         INTEGER NOT NULL
);
CREATE INDEX idx_rules_session_adapter ON session_scope_rules (session_id, adapter_id);

-- 6. 통합 Out-of-Band 승인 요청 (범위 확장 + 향후 쓰기 승인 공용)
CREATE TABLE approval_requests (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id         TEXT NOT NULL REFERENCES work_sessions(id) ON DELETE CASCADE,
  adapter_id         TEXT NOT NULL,
  kind               TEXT NOT NULL,         -- 'scope_expansion' | 'write_action'
  payload_json       TEXT NOT NULL,         -- 승인 대상 selector 또는 action 상세
  reason             TEXT NOT NULL,
  csrf_nonce         TEXT NOT NULL,         -- Web UI 전용 (MCP 응답 미노출)
  status             TEXT NOT NULL,         -- 'PENDING' | 'APPROVED' | 'DENIED' | 'EXPIRED'
  created_at         INTEGER NOT NULL,
  decided_at         INTEGER,
  expires_at         INTEGER NOT NULL
);

-- 7. 메타데이터 전용 감사 로그 (원문·제목·스니펫·토큰 미저장)
CREATE TABLE audit_logs (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                 INTEGER NOT NULL,
  user_id            TEXT NOT NULL,
  session_id         TEXT,
  adapter_id         TEXT NOT NULL,         -- 'gateway' | 'notion' | 'gdrive' | ...
  tool               TEXT NOT NULL,
  action             TEXT NOT NULL,         -- 'read' | 'write' | 'admin'
  target_id          TEXT,                  -- UUID·증명된 Drive ID는 원문, 그 밖에는 '<adapterId>:sha256:<16hex>', 대상 없음은 NULL
  decision           TEXT NOT NULL,         -- 'ALLOW' | 'DENY' | 'PENDING' | 'APPROVED' | 'REVOKED'
  reason_code        TEXT NOT NULL,
  latency_ms         INTEGER
);
CREATE INDEX idx_audit_user_ts ON audit_logs (user_id, ts DESC);
CREATE INDEX idx_audit_session_ts ON audit_logs (session_id, ts DESC);
```

---

## 7. 권장 스택 및 pnpm 모노레포 디렉터리 구조

> 스택(Hono, React/Vite, Drizzle)은 추후 교체 가능한 Two-Way Door이며, 패키지 경계(`adapter-sdk` ↔ `core` ↔ `adapter-*`)가 핵심 불변 경계다.

```text
scopemcp/
├── pnpm-workspace.yaml
├── package.json
├── Dockerfile                        # 단일 컨테이너 (server + 정적 번들 web)
├── docker-compose.yml
├── packages/
│   ├── adapter-sdk/                  # ScopeAdapter 인터페이스, ScopeRule/Manifest 타입, 0-Leak 헬퍼, 적합성 테스트 스위트
│   ├── core/                         # OAuth 2.1, Stateless MCP, SessionResolver, Action Gate, Approval, Audit, Vault, Drizzle DB
│   ├── adapter-notion/               # Stage 1a 공식 Notion MCP 어댑터 (Top-Down Proof, Fan-out, 0-Leak Sanitizer)
│   └── adapter-gdrive/               # Stage 2 공식 Drive MCP 어댑터 (Early-Stop, Parallel Read, Shortcut 이중 검증)
├── apps/
│   ├── web/                          # React + Vite Control Plane UI (Notion + Drive 통합 Selector, 휴면 권한 표시, 승인, 감사 로그, 온보딩 체크리스트)
│   └── server/                       # Hono 런타임 (Core + Notion·Drive 어댑터 등록 + Google OAuth + OAuth SSR 동의 화면 + apps/web 정적 서빙)
└── docs/
    ├── SPEC_DRAFT.md                 # Notion 기획서 동기화본
    └── ARCHITECTURE.md               # 본 설계서
```

---

## 8. 위협 모델 및 보호 경계 요약

| 위협 벡터                                                                                               | 아키텍처 방어 계층                                                                                       |        상태         |
| :------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------- | :-----------------: |
| 쓰기 도구 오호출 / 외부 어댑터 버그                                                                     | **Core Upstream Transport**가 `upstreamAllowlist` + `rule.actions` 강제 (어댑터는 토큰/범용 호출 미보유) |     구조적 차단     |
| 업스트림 내부 우회 도구 (`connector_search`, `memory_search`, `get_context`, `list_pages`, `backlinks`) | 미노출 + Core Allowlist 거부                                                                             |     구조적 차단     |
| 동명 페이지 `"path"` 스푸핑                                                                             | `"path"` 신뢰 금지, `<ancestor-path>` UUID 또는 Top-Down `<page url>` 구조 증명                          |     구조적 차단     |
| 외부 참조 탈출 (`<mention>`, 링크, `<synced-block-reference>`, DB `relation`/`rollup`, Drive Shortcut)  | 직접 조회 차단 + 응답/하이라이트/베어 URL/`database_preview` 0-Leak 마스킹                               |     구조적 차단     |
| 존재 오라클 & 업스트림 메타데이터 유출                                                                  | Core 단일 불투명 오류 정규화 (`integration_id`/`request_id` 제거)                                        |     구조적 차단     |
| 원본 이동·삭제·권한 철회 후 캐시 부활                                                                   | 본문·ACL 무캐시 실시간 재검증                                                                            |     구조적 차단     |
| 프롬프트 인젝션 자가 승인                                                                               | MCP Plane은 `PENDING`만 생성, 승인은 Control Plane(Human Cookie + CSRF) 전용                             |     구조적 차단     |
| 교차 대화 세션 혼용 / 재접속 손실                                                                       | 서버 주입 `_meta["com.anthropic/session"]`·`_meta["openai/session"]` Stateless 바인딩                    | Claude.ai 실측 완료 |
| 서비스 간 링크로 범위 밖 리소스 노출 (Notion ↔ Drive)                                                   | Core 서비스 간 마스킹: 명시 허용된 정확한 리소스 링크만 유지, 나머지는 라벨까지 `[masked]`              |     구조적 차단     |
| Google 계정 전환 후 이전 권한 재사용                                                                    | `accountKeyHash` 계정 고정 + 재연결·해제 시 같은 트랜잭션에서 Drive 규칙 무효화, 진행 중 호출 실패 처리 |     구조적 차단     |
| Google 설정 제거·재인증 필요 상태의 잔존 권한                                                           | 휴면 권한: MCP 출력·마스킹 허용 목록에서 제외, 설정 전 Google 네트워크 요청 0건                          |     구조적 차단     |
| 감사 로그에 토큰·제목이 Drive ID로 기록                                                                 | 증거 기반 `target_id`: 업스트림 응답·라이브 메타데이터로 증명된 ID만 원문, 나머지는 해시                 |     구조적 차단     |
| 호스트 내장 커넥터(Notion·Google Drive)·통합 검색·교차 채팅 메모리                                      | 원격 MCP 서버 제어 불가 → Web UI 온보딩 체크리스트(v3)로 비활성화 안내                                   |      운영 경계      |
| 이미 대화·메모리에 출력된 과거 정보 회수                                                                | 플랫폼 구조상 회수 불가 → 신규 조회만 즉시 차단                                                          |      운영 경계      |
