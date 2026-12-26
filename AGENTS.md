# Repository Guide for Agents

全局硬约束与执行门禁。目录、构建与校验命令见 [CONTRIBUTING.zh.md](docs/CONTRIBUTING.zh.md)，专题见 [docs/README.md](docs/README.md)；清单、跟踪产物、locale 同步与静态隔离/白名单由 CI 门禁执行。

## 任务完成门禁

按「理解约束 → 修改代码 → 本地验证 → 提交 → CI 验证 → 修复闭环」执行。验证命令复用 [CONTRIBUTING.zh.md](docs/CONTRIBUTING.zh.md) 与 `.github/workflows/`，按影响范围选择最小充分验证，不要求每次全仓构建：

1. **改前核对**：按文末「修改前必读文档」先读对应专题规范，识别受影响的包、平台与依赖。
2. **改后验证**：按影响范围执行契约检查、类型检查、相关测试、lint 与必要构建；涉及插件或共享包时确认生成产物同步更新；涉及移动端时区分 Node 单测与真实原生验证。
3. **提交前复核**：检查最终 `git diff`，排除无关修改、遗漏文件与意外生成产物；不得忽略已知失败，亦不得通过删除测试、跳过测试或放宽检查使 CI 通过。
4. **PR 与 CI 闭环**：PR 创建后核查 CI 结果，定位并修复本次改动引起的失败，避免重复提交未经验证的补丁；无法执行的检查必须明确说明原因与未验证范围，不得虚报验证结果。

## 范围与构建陷阱

- 自部署 Server（`apps/server`）**每个实例仅支持一个 Web 登录账号**，支持[多设备扫码配对](docs/device-pairing-v1.md)。Host 与 Client 至少一端须已登记在部署者配置的 `DSH_SERVER_ACCOUNT` 下且未被撤销。禁止创建独立的 `device_only` 账号或接管其他账号的设备。每次配对仅授权本次确认的 Host 与 Client。
- 禁实现 Remote Web 会话 UI 与 Admin。[docs/server.md](docs/server.md) 仅作完整站点设计。
- 不硬编码版本或构建号，以各包 manifest 与 lockfile 为准。
- `pnpm --filter` 对 `packages/plugin`、`packages/tui`、`packages/tui-plugin` 须用路径（与根包或彼此重名）。
- Fresh clone 或改共享包后先跑 `pnpm --filter './packages/**' -r build`；全仓生产构建必加 `--workspace-concurrency=1`；改插件或共享包后同步重编并提交 `packages/plugin/dist/{index,client.github}.js`。
- npm 发布仅在 `packages/plugin` 执行，禁根目录 `npm publish`；外部原生 WebRTC 探测必带 `ELECTRON_RUN_AS_NODE=1` 并拒 Electron。

## 安全、加密、身份与权限不变量

- **加密与零明文**：线协议以 [docs/protocol.md](docs/protocol.md)、`packages/protocol` 与 `packages/protocol/fixtures/` 为准，变更同步 schema、`packages/protocol/fixtures/` 与消费端。业务仅经 `Noise_IK_25519_ChaChaPoly_SHA256` 传输；明文、未知 `connection`、错 target、重放与 identity 不匹配均 fail-closed，Server membership 与 Host 本地 trusted peer 须同时成立。
- **Server 盲转发**：`apps/server` 零解密盲转发，refresh 丢响应恢复不落明文 bearer、拒祖先且不撤现凭据。
- **禁重放与脱敏**：`AdaptiveTransport` 仅重试精确 `4001 / CONNECTION_FAILED` 并重握 Noise；Client GET 遇 `401` 至多刷新一次，严禁重放 mutation、Prompt、审批或终端输入；`/compact` 遇 `unconfirmed` 与 `remote_download_file` 遇 `unknown` 禁重提。Token、私钥、配对码、二维码、Prompt、源码、隐私路径与工具/终端输出禁写日志。
- **身份隔离与锁**：凭据按 Server origin 与 Host/Client 角色隔离，迁移禁静默覆盖或另建身份；V2 硬链接刷新锁不按时间抢锁（升/降级前停全部 Harness）；`4003` 停抢占。DSH-Go 扫码配对新建的 Host 仅限 `inbound-only`，禁止在该 Host 安装实例中创建 Client 身份。
- **监听与自身保护**：Plugin 禁公网监听，仅受限 loopback / RFC1918 / 同链路 IPv6 临时监听，凭一次性票据并随父连接回收；出站预览禁公网、CONNECT 与通用 TCP 转发。Host 控制路由限 loopback `/ds-harness-remote`；远程通道严禁修改、停用、卸载或更新 Remote 自身及所属 bundle，启动禁误禁他人 `dsh-remote`。
- **数据面与受限写入**：Harness 仅用官方 `TypertGateway`（禁重开 ApiProxy），`harness.transport.describe` 仅认 `gateway/arguments-invalid`；审批限单次允许/拒绝（禁 `allow_session` / `allow-always`）。禁通用 fs 写与远程桌面 RPC（仅登记的七类受限写入）。CodeX/ACP 保持独立数据面与纯内存投影，禁写 DSH `SessionStore`/Workspace/Harness 日志，禁猜 adapter 或降级；共享终端受 `terminal.enabled` 控制并绑设备归属与单连接输入权。

## Test Policy

- 预算聚焦协议、加密/身份/重放、鉴权/锁/迁移、fail-closed/allowlist/异步压缩与传输状态机；禁纯展示 UI、文案或源码字符串匹配单测，多变体用 `scripts/test-scenarios.mjs` 矩阵。

## 修改前必读文档

修改下列领域前，必须先阅读对应规范文档：

- **线协议 / Schema / `packages/protocol/fixtures/`**：[docs/protocol.md](docs/protocol.md)
- **传输 / 网络 / 加密 / 控制面恢复 / DSH Web**：[docs/network.md](docs/network.md)、[docs/end-to-end-encryption.md](docs/end-to-end-encryption.md)、[docs/design/control-recovery.md](docs/design/control-recovery.md)、[docs/design/dsh-web-lan.md](docs/design/dsh-web-lan.md)、[docs/dsh-web-client.zh.md](docs/dsh-web-client.zh.md)
- **Host 插件 / 路由白名单 / 受限写入 / 自升级 / `/compact` / 终端 / 会话传输 / Remote Tools**：[docs/design/plugin/functional-design.md](docs/design/plugin/functional-design.md)、[docs/session-transfer.md](docs/session-transfer.md)、[docs/remote-tools.md](docs/remote-tools.md)
- **凭据 / 迁移 / V2 刷新锁 / 设备配对**：[docs/plugin-integration.md](docs/plugin-integration.md)、[docs/device-pairing-v1.md](docs/device-pairing-v1.md)
- **ACP / CodeX 后端**：[docs/acp-remote.md](docs/acp-remote.md)、[docs/codex-remote.md](docs/codex-remote.md)
- **移动端（Android / iOS / HarmonyOS）**：[packages/app-core/AGENTS.md](packages/app-core/AGENTS.md)、[apps/android/AGENTS.md](apps/android/AGENTS.md)、[apps/ios/AGENTS.md](apps/ios/AGENTS.md)、[docs/harmony-client.md](docs/harmony-client.md)、[docs/ios-build-and-release.md](docs/ios-build-and-release.md)、[docs/intelligent-ui-android.md](docs/intelligent-ui-android.md)、[docs/design/DESIGN.md](docs/design/DESIGN.md)
- **自部署 Server / TUI / 浏览器扩展 / 安装脚本 / 兼容基线**：[apps/server/README.zh.md](apps/server/README.zh.md)、[packages/tui/README.md](packages/tui/README.md)、[docs/PRIVACY.md](docs/PRIVACY.md)、[docs/installation.zh.md](docs/installation.zh.md)、[docs/compatibility.zh.md](docs/compatibility.zh.md)（完整索引见 [docs/README.md](docs/README.md)）
- **文档卫生与 TODO 约束**：临时验收、地址、日志、构建哈希与调试截图禁入库或堆入文档；[docs/TODO.md](docs/TODO.md) 仅记待办与已知限制（保留未修的 Metro `@noble/hashes/crypto.js` fallback 待办）。

<!-- SDKWORK-INT64-WIRE-STANDARD: v1 -->
## Int64/LONG Values Cross the JSON Boundary as Decimal Strings (API_SPEC §13.6)

Every 64-bit integer value — Rust `i64`/`u64`, Java `long`, Go `int64`/`uint64`, C# `long`/`ulong` —
MUST cross the HTTP JSON boundary as a decimal string. Native numeric types stay numeric
inside the server, the database, and domain code; only the wire representation is a string.
The rule is decided by the type's range, never by today's sample values: ids currently below
`Number.MAX_SAFE_INTEGER` (2^53) are still strings, because the next allocated id may pass 2^53
and silently round in every JavaScript client, replaying wrong ids into lookups. No frontend
change can recover digits already lost to JSON number parsing, so the backend owns this rule.

- OpenAPI `int64` properties and parameters MUST be `type: string`, `format: int64`, a decimal
  `pattern`, and `x-sdkwork-int64-string: true`. `type: integer, format: int64` is a contract
  violation: generated TypeScript SDKs then emit `number` and browsers round past 2^53.
- Generated TypeScript SDKs MUST keep `int64` as `string` (request bodies, responses, path and
  query parameters, arrays, maps). Frontend code MUST NOT convert ids, snowflake ids, versions,
  sequence numbers, byte counters, or monetary minor units to `number` for storage, comparison,
  formatting, or submission — round-tripping a string through `Number` is a violation even when
  the current sample survives it.
- Rust response DTOs MUST serialize 64-bit wire fields with
  `#[serde(with = "sdkwork_utils_rust::serde_int64")]` (`i64`) or
  `#[serde(with = "sdkwork_utils_rust::serde_uint64")]` (`u64`), or the `::option` variant; other
  languages' HTTP adapters MUST write the same decimal strings. Request boundaries MUST parse
  inbound int64 strings (accepting the legacy numeric form only where a lenient reader is
  documented) and pass native numerics into domain and database code.
- The only exemption is a document declared `x-sdkwork-int64-openai-compat: true` mirroring a
  third-party wire protocol whose values stay below 2^53 (API_SPEC §13.6); the marker MUST be
  present on the authority and every derived mirror.

Authority: `../sdkwork-specs/API_SPEC.md` section 13.6, `../sdkwork-specs/SDK_SPEC.md` (generated SDK int64 mapping).

Verification (from the repository root):

```bash
node ../sdkwork-specs/tools/check-api-operation-patterns.mjs --workspace .
node ../sdkwork-specs/tools/sync-agent-int64-wire-standard.mjs --root . --check
```

The first fails when a contract declares `type: integer, format: int64` or omits the int64-string
marker; the second fails when this block is out of date.
<!-- /SDKWORK-INT64-WIRE-STANDARD: v1 -->

<!-- SDKWORK-OEM-DEPLOYMENT-STANDARD: v1 -->
## OEM Deployment And Release (Progressive Loading)

An OEM/white-label build selects exactly one binding from `etc/oem/oem.catalog.json` and
`etc/oem/<key>/oem.json` by its registrable domain. `--oem-domain <domain>` and
`SDKWORK_OEM_DOMAIN` are the only OEM selection inputs on every user-facing entrypoint
(authoring, development, build, registration, gates, and deployment). The binding key and the
recorded `SDKWORK_OEM` value are provenance, never selectors; there is no `--oem <key>` alias.
Load the following authority sections only when the current task touches OEM binding, domain
selection, release/packaging, access-token generation, operator credentials, or deployment.
Do not eagerly load them for unrelated work.

1. `../sdkwork-specs/OEM_DEPLOYMENT_SPEC.md` §2-§9 — catalog/binding, selection, lifecycle origins,
   surface anchors and set validation.
2. `../sdkwork-specs/OEM_SURFACE_CONFIG_SPEC.md` §2-§7 — explicit `--oem-domain`, domain-named
   surface-config sets, build context and artifact readback.
3. `../sdkwork-specs/APP_ACCESS_TOKEN_SPEC.md` §2.1, §8 — OEM token matrix and runtime API refresh.
4. `../sdkwork-specs/IAM_APPLICATION_BOOTSTRAP_SPEC.md` §5.2 — domain-isolated local operator profile.
5. `../sdkwork-specs/PACKAGING_SPEC.md` §4.0, `../sdkwork-specs/RELEASE_SPEC.md` §4, and
   `../sdkwork-specs/GITHUB_WORKFLOW_SPEC.md` §4 — access-token env hook, artifact identity, and
   release preflight.
6. `../sdkwork-specs/SDKWORK_DEPLOY_SPEC.md` §16 — OEM deployment and remote access.
7. `../sdkwork-specs/OEM_BRANDING_SPEC.md` — only when installed/desktop brand identity is touched.

Rules (the linked specs remain authoritative):

- Every OEM-resolving entrypoint MUST accept `--oem-domain <domain>` or
  `SDKWORK_OEM_DOMAIN` and MUST NOT accept a binding key as a selection (no `--oem <key>`
  compatibility alias and no selection from a recorded `SDKWORK_OEM` value). Release, package,
  and public-token generation MUST pass the domain explicitly; the catalog default is never a
  release input.
- For a client architecture build, materialize/verify the selected domain's build context:
  `node ../sdkwork-specs/tools/oem-build-context.mjs --root . --oem-domain <domain>`
  (add `--check` in a read-only gate). This writes the canonical carriers and the
  domain-named OEM env set `etc/oem/<key>/config/<domain>/<domain>.<surfaceId>.<profileId>.<env|json>`.
- For a server/container release, do not switch OEMs by rewriting tracked topology carriers. Use
  `oem-release-env.mjs --root . --oem-domain <domain>` to render binding-owned runtime env into
  isolated package inputs and run the binding gate with `--release-context`. The canonical
  container image is OEM-neutral; the domain-isolated install bundle carries and verifies the OEM
  identity.
- OEM-hosting container modules expose one idempotent release command:
  `bin/docker-release.sh --environment <env> --oem-domain <domain> [--version <v>] --yes`.
  The explicit domain selects one binding for preflight, image/package identity, backup, deploy,
  and health verification. Repeated execution for the same healthy identity reuses verified
  artifacts and is a no-op; mismatched source/OEM under an existing tag fails closed.
- OEM container pre-change backups contain Docker installer packages only, with no database dump
  or runtime volume archive, and retain the newest five verified packages.
- The OEM env file is the build input. It carries the selected binding's API base URL, application
  entry base URL, and public application token. Build, package, and deploy MUST use the file for
  the same domain; never build from the canonical default-brand env and rewrite its base URL or
  token after compilation. That pairs another brand's token with the customer IAM and fails with
  `40103 invalid or expired IAM access token`.
- Build and package wrappers MUST accept/forward `--oem-domain <domain>` (or export
  `SDKWORK_OEM_DOMAIN` to every child tool), including `sdkwork-app build`, browser/app builds,
  `bin/apps-build.sh`, `bin/apps-package.sh`, `bin/apps-pkg-installer.sh`, and
  `bin/docker-image.sh build`. A missing domain for an OEM-hosting module fails before output and
  names the OEM env path to use.
- The GitHub packaging entrypoint MUST pass the `oem_domain` input to the reusable
  `sdkwork-package.yml` workflow (falling back to the repository variable
  `SDKWORK_OEM_DOMAIN`). A reusable workflow run for a module with `etc/oem/oem.catalog.json`
  and no domain fails at the release-token preflight.
- Public application tokens are generated locally but require the OEM domain. A signed runtime
  token refresh MUST call the selected binding's `environments.<environment>.iamBaseUrl` at
  `appAccessTokens.create`; a missing local operator fails closed.
- Local operator profiles live only at `~/.sdkwork/iam-bootstrap/<domain>/<profile>.json`;
  issued credential bundles live only at
  `~/.sdkwork/oem/<domain>/<application-code>/credentials/<profile-id>.json`. Never read the
  flat/legacy profile or a sibling domain's credential.
- Packaging of every application architecture/OS runs `../sdkwork-specs/tools/release-access-token-hook.mjs`
  (or the reusable workflow's release-token preflight) before build, with anchor enforcement;
  a missing, stale, foreign or placeholder token env file blocks the run.
- Remote deployment for a selected OEM domain uses key-based non-interactive
  `ssh ubuntu@api.<brand.primaryDomain>` (production API role host; tier hosts use
  `api-<tier>.<brand.primaryDomain>`). Never deploy to another OEM's host, prompt for a password,
  or fall back when the key/operator is missing.
- Deployment entrypoints (`bin/apps-deploy.sh`, `bin/docker-deploy.sh`, and the bundle
  `deploy.sh`) MUST require `--oem-domain <domain>` for an OEM-hosting module, verify the built
  artifact/runtime document records that OEM key, binding digest, API origin, and application
  origin (and, for browser artifacts, that the dist embeds the selected OEM env token), and print
  the OEM env configuration paths they verified. A deployment without a domain or with an
  artifact from a sibling/default OEM fails before SSH or mutation.
- The server's default invite-free login (`login_required=false`) never substitutes for the
  domain-local operator credential.

Do not hand-edit this block; edit the owning sync tool or authority spec and rerun:
`node ../sdkwork-specs/tools/sync-agent-oem-standard.mjs --root . --apply`.
<!-- /SDKWORK-OEM-DEPLOYMENT-STANDARD: v1 -->

<!-- SDKWORK-TENANT-IDENTITY-STANDARD: v4 -->
## Tenant And Organization Login Scope Is Server-Resolved (API_SPEC §10.4, IAM_SPEC §5.1)

The caller's login scope, tenant, and organization are resolved by the server from the verified
credential. Two login scopes exist; every protected page and endpoint reachable under a scope
MUST behave correctly for it. An application MAY be organization-only by IAM login policy
(`requiredLoginScope`), enforced server-side rather than by a hard-coded client assumption:

| Login scope | Verified token claims | Resolved `organization_id` | Data rule |
| --- | --- | --- | --- |
| `TENANT` | `login_scope = "TENANT"`, organization absent or `0` | sentinel `0` (tenant-global bucket shared by every user of the tenant) | tenant-global rows (`organization_id = 0`) only; never every organization — except an explicitly declared cross-scope analytics read model (API_SPEC §10.4.1) |
| `ORGANIZATION` | `login_scope = "ORGANIZATION"`, positive `organization_id` bound to tenant/user membership | that organization id | only that organization's rows inside the verified tenant by default; tenant-global `0` rows only through an explicitly declared, allowlisted fallback (API_SPEC §10.4.2); never another organization |

- The verified `auth_token` decides whether this is a `TENANT` or an `ORGANIZATION` login; the
  matching `access_token` MUST carry the same `login_scope`, `organization_id`, `tenant_id`,
  subject, and session. Missing, unsupported, or contradictory claims fail `40103`. Never infer scope
  from the route, host, application mode, membership list, a request field, or a deployment default.
- Server: project the resolved scope once into
  `WebRequestContext.tenancy.organization_id` — `0` for a `TENANT` login and the positive claim
  id for an `ORGANIZATION` login. Every read, write, uniqueness check, join/CTE/subquery, aggregate,
  cache/idempotency/rate-limit key, queue partition, object-storage prefix, audit record, and
  database seed/initialization MUST bind both `tenant_id` and this organization scope. A
  NULL-optional predicate, a widening to all organizations, or an implicit fallback to a
  default organization or the tenant-global bucket is a defect. A target organization id in a
  path/body is a resource identifier
  authorized against the resolved scope, never an ambient selector; mismatches fail `40304`.
- A `TENANT` login is tenant-level isolation, not an unscoped admin credential. An operation
  contractually bound to one non-zero organization MUST reject a `TENANT` request with `40304`
  instead of degrading to tenant-level data or selecting an organization.
- The only exception to the tenant-level sentinel is a read-only analytics operation that the
  owning API contract explicitly declares as a cross-scope read model and registers in
  `API_SPEC.md` §10.4.1. For such an operation a `TENANT` login aggregates every organization
  row of its verified tenant while an `ORGANIZATION` login still binds only its own organization;
  the tenant predicate is always bound and no other operation inherits the exception. Any read or
  write not registered there follows the sentinel rule above.
- Tenant-global sharing and fallback: `organization_id = 0` is the tenant-global bucket shared by
  all users of the verified tenant, not a private scope for a `TENANT` login. An `ORGANIZATION`
  login MUST NOT include `0` rows (`IN (:organization_id, 0)`, `= :organization_id OR = 0`,
  or any equivalent predicate) unless the owning module/API contract explicitly declares the
  fallback in an allowlisted domain under `API_SPEC.md` §10.4.2: payment, storage, SMS, email,
  model pricing, base data, system role catalog. The system role catalog fallback covers only
  platform-defined system role definitions read through an organization-scoped binding; role
  bindings, grants, and assignments never fall back. Routing resources (account groups, upstream
  accounts, credentials, membership, quotas) are never fallback domains. Absence of a declaration
  means no fallback.
- Frontend: when the application login policy permits both scopes, the same page/service MUST work
  in both without sending its own tenant or organization as request context. A client MUST NOT
  decode a JWT to obtain scope, hard-code an organization id, pick the first membership, or append
  the caller's own id to make a request pass. An organization-only application relies on the
  server-enforced IAM login policy and MUST NOT emulate a tenant-level view.
  A server-projected `loginScope`/`organizationId` MAY drive display, copy, and cache namespacing
  only; it is not a credential. On `40304` under `TENANT`, render an honest organization-login-
  required/unavailable state — never silently fall back to tenant-level data, choose an
  organization, or render an empty list as success.
- A tenant/organization switch or a `40304` scope response MUST invalidate organization-derived
  caches and state and use only the newly issued token pair. The same rules apply to app-api,
  backend-api, and open-api credential records.
- The only permitted client-supplied tenant and organization ids are **target** ids of a
  `backend-admin` or platform-scoped administration operation (tenant/organization CRUD,
  cross-tenant membership, installation or application provisioning) verified server-side; a
  caller lacking the permission is rejected with `40301`/`40303`, never defaulted to a scope.
- When the client cannot resolve a tenant projection it MUST still send the request with its
  credential and let the server resolve or reject it. A client-side throw before dispatch is a
  defect.

Authority (load only the section the current task reaches):
`../sdkwork-specs/API_SPEC.md` §10.4-10.6 (including §10.4.1 and §10.4.2), `../sdkwork-specs/IAM_SPEC.md` §5.1,
`../sdkwork-specs/DATABASE_SPEC.md` §16, `../sdkwork-specs/FRONTEND_SPEC.md` §6.

Verification (from the repository root):

```bash
node ../sdkwork-specs/tools/check-api-operation-patterns.mjs --workspace .
node ../sdkwork-specs/tools/check-tenant-isolation-sql.mjs --root .
node ../sdkwork-specs/tools/sync-agent-tenant-identity-standard.mjs --root . --check
```

The first fails when a protected contract declares a current-tenant selector, the second when an
executable SQL predicate makes tenant/organization scope optional or nullable, and the third when
this block is out of date.
<!-- /SDKWORK-TENANT-IDENTITY-STANDARD: v4 -->
