# Changelog

All notable changes to VANNY MANAGER PRO are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/); versions follow
the phase system in `docs/ROADMAP.md`.

## [Security] — Audit F1: organization creation without approval (2026-12-04)

### Security
- **`POST /api/auth/organization/create` (Better Auth raw endpoint) now requires
  email VERIFIED or MANUALLY APPROVED**, the same rule as `/api/onboarding`
  (`allowUserToCreateOrganization` → `canUserCreateOrganization`, read from the
  database so a revocation applies immediately). Previously an inert phone
  sign-up or an unverified email account could create an organization there,
  become its owner and use the product without ever being approved.

### Compatibility
- Legitimate journeys are unchanged: verified email → onboarding; phone sign-up
  → operator approval → onboarding; verified users keep the raw endpoint
  (multi-activity, `organizationLimit: 5` unchanged).
- The owner exemption in `authorize()` is deliberately kept so that owners
  created before the server-side gates are not locked out by the deploy.
  Review them with `docs/runbooks/f1-unapproved-owners.md`.

### Tests
- `tests/integration/org-creation-gate.test.ts` (7, real PostgreSQL, real HTTP
  handler, suite `org-gate`). Mutation-checked: removing the gate fails 5/7.

## [Security] — Audit F2: stored XSS via SVG images (2026-12-04)

### Security
- **Product photos and logos: raster only (PNG, JPEG, WebP).** New SVG uploads
  are refused (`INVALID_IMAGE` / `INVALID_LOGO`), including SVG bytes smuggled
  under a raster MIME label.
- **Declared MIME must match the detected bytes**; the stored and served
  `Content-Type` is always the detected one (`src/server/images.ts`).
- **`GET /api/products/[id]/image`** now answers with
  `Content-Security-Policy: default-src 'none'; sandbox`, `nosniff`,
  `Cross-Origin-Resource-Policy: same-origin` and `Content-Disposition: inline`.
  A dedicated rule in `next.config.ts` keeps the global CSP from overwriting it.

### Compatibility
- Images stored before this change (including SVG) keep rendering in `<img>`
  and are served sandboxed. An organization with a legacy SVG logo can still
  save its name and colour: an unchanged logo re-sent by the branding panel is
  not re-validated. Replacing it requires PNG, JPEG or WebP.

### Tests
- `tests/unit/images.test.ts` (16) and `tests/integration/image-xss.test.ts`
  (10, real PostgreSQL, suite `images`).

## [Unreleased] — Phase 1b: identity, onboarding, RBAC (branch `phase-1b/auth-rbac`)

### Added
- **Real identity stack (Better Auth 1.7.27)** — email+password sign-up/sign-in,
  httpOnly signed session cookies, and the **organization plugin** mapped onto
  our `organizations`/`member`/`invitation` tables (ADR-0012). Organization ids
  are **UUIDv7** (supplied via `beforeCreateOrganization`).
- **Email verification with a documented transport split** (ADR-0013):
  the org plugin's verified-email gate is enforced (unverified emails cannot
  list or accept invitations); transports are `capture` (tests), `log` (dev),
  `smtp` (production — throws until implemented). A **dev-only**
  `GET /api/dev/verification-link` completes the flow in sandboxes without SMTP
  (404 in production and with any non-`log` transport).
- **Onboarding** — `POST /api/onboarding` + `/onboarding` UI (FR): creates the
  organization with **sector**, **base currency (USD/CDF)** and **timezone**,
  the first branch, and the owner's branch access, in one flow.
  `ALREADY_ONBOARDED` (409) prevents duplicate orgs per account.
- **Branches** — `GET/POST /api/branches`, branch-access grants
  (`POST /api/branches/access`, member+branch both validated RLS-scoped), and
  the `/admin` UI section.
- **Members & invitations** — `GET /api/members` (with user info),
  `POST /api/invitations` (role + branch ids; `owner` ungrantable),
  `POST /api/invitations/accept` / `.../cancel`, `GET /api/invitations/org`.
  Accepting materializes `branch_access` from the invitation (scoped to the
  org). Role changes via `POST /api/members/role` with a **last-owner guard**
  (`400 LAST_OWNER`).
- **Business permission matrix + `authorize()`** — `src/server/rbac/permissions.ts`
  (33 permissions, 7 roles, branch-scoped set) as the SOLE business
  authorization source; `authorize()` runs inside `withTenantDb` so every
  check is RLS-scoped. Org-management powers live in a **separate layer**
  (Better Auth access control, `org-roles.ts`).
- **HTTP layer** — `src/server/http.ts` (uniform error envelope, 5xx logged
  server-side only) + 11 API routes under `src/app/api/**`, including the
  Better Auth handler (`/api/auth/[...all]`) and `GET /api/me`.
- **UI (FR, mobile-first, white/electric-blue/red)** — `/auth`
  (connexion/inscription), `/post-auth` (vérification → invitation →
  onboarding), `/onboarding`, `/admin` (membres, rôles, invitations,
  succursales, accès), refreshed landing page. TanStack Query provider.
- **Dev database bootstrap** — `scripts/bootstrap-dev-db.mts` (real embedded
  PostgreSQL on 55432, migrations as owner, `tenant_app` NOBYPASSRLS role).
- **Tests** — `tests/integration/auth-tenancy.test.ts` (14 tests on real PG:
  UUIDv7 org, unverified-email gate, invitation→accept→branch_access, RBAC
  positives/negatives, role-change live, last-owner guard, cross-tenant
  isolation) and unit suites for the permission matrix (13) and UUIDv7 (6).
  Total: **61/61** (34 unit + 27 real-DB).

### Changed
- `session` table gains `active_organization_id` (uuid FK → organizations,
  `ON DELETE SET NULL`) — required by the org plugin (session-level active
  org). Migration regenerated (now 14 tables, 10 RLS policies).
- `organizations` gains `logo` + `metadata` (plugin additional fields).
- `member` / `invitation` are now **RLS-scoped** tenant views for the
  application role; the Better Auth connection (owner role) manages them
  directly (ADR-0012).
- `pg-harness` supports two parallel suites (ports 55433/55434).

### Fixed
- **UUIDv7 `format()` dropped the lowest nibble 25% of the time** (a 62-bit
  `rand_b` needs 16 hex digits when bit 60/61 is set; the 32-char layout then
  overflowed and `slice` silently truncated). The top two `rand_b` bits now
  live in the variant digit, per RFC 9562 §5.7. Caught by the new unit tests
  (monotonicity + 20 000-sample uniqueness).

### Test evidence
`pnpm typecheck` ✅ · `pnpm lint` ✅ · `pnpm test` **61/61**
(34 unit + 13 isolation + 14 auth/tenancy on real PostgreSQL) ·
`pnpm build` ✅ (17 routes). **End-to-end HTTP walk** on `next dev` + real PG:
signup → verified → onboard → invite → accept → role change → last-owner guard
→ branch access → 401 unauthenticated (see ADR-0012).

---

## [Phase 1a] — Tenancy & row-level security (committed `f912a0d`)

### Added
- **Row-Level Security on every tenant table** — one `tenant_isolation` policy per
  table generated by `src/db/schema/rls.ts`, comparing rows against
  `current_setting('app.org_id', true)` (fail-closed: an unscoped session sees nothing).
- **`withTenantDb(orgId, fn)`** (`src/db/tenant.ts`) — the only sanctioned tenant
  data-access path. Validates the org id, wraps work in one transaction, applies
  `SET LOCAL` (via `set_config(..., false)`) so the scope reverts at commit.
- **Real-PostgreSQL integration suite** (`tests/integration/`, ADR-0011) — 13 tests
  on a live server started by `embedded-postgres`. Proves, not assumes:
  - read isolation, including reading another tenant by exact id (0 rows);
  - unscoped app role sees 0 rows on **all** tenant tables (fail-closed);
  - cross-tenant INSERT rejected (SQLSTATE 42501);
  - cross-tenant UPDATE and DELETE affect 0 rows, data untouched;
  - composite FK `product_prices → products(id, org_id)` rejects a foreign-tenant price;
  - one open session per (register, currency); CDF/USD coexist; handover after close.
- **CI job `test-integration`**, wired into the `ci-ok` gate.
- ADR-0011 (real-DB integration tests); ADR-0001 updated to reflect the implemented
  `withTenantDb` and the SQLSTATE 42501 / FK-ordering findings.

### Changed
- `products(id, org_id)` is now a UNIQUE **constraint** (not a unique index) so the
  generated migration orders the constraint before the composite FK that references it.
- Migration regenerated (`0000_daffy_arachne.sql`) — still 7 tables, 12 FKs, now with
  7 RLS policies and 1 inlined unique constraint.
- `client.ts` clarified as platform/migration-only; tenant access goes through `tenant.ts`.
- `.env.example` documents the optional tenant-pool tuning keys (commented, no values).
- `package.json` — dev deps `embedded-postgres`, `pg`, `@types/pg`; `engines.node >= 20.9`.

### Fixed
- Generated migration would have failed on a fresh database (FK emitted before its
  backing unique index). Now passes on a clean server.

### Test evidence
`pnpm typecheck` ✅ · `pnpm lint` ✅ · `pnpm test` **28/28** (15 unit + 13 real-DB)
· `pnpm build` + `pnpm pwa:guard` — re-verified with the full gate below.

---

## [Phase 0] — Foundations and verification (committed `df4afaf`)

### Added
- Next 16 App Router + TypeScript 5.9.3 (strict) + Tailwind 4 + ESLint 9 scaffold.
- Drizzle schema: 7 tables (organizations, branches, categories, products,
  product_prices, cash_registers, cash_sessions), 5 enums, normalized dual-currency
  pricing (ADR-0005), cash-register/session model (ADR-0006).
- `src/lib/money.ts` (exact minor-unit arithmetic) and `src/lib/prices.ts`
  (`resolvePrice` / `findMissingPrice`, `PriceMissingError`) with 15 unit tests.
- PWA scaffold: Serwist service worker, manifest, icons, `pwa:guard` byte check.
- CI workflow (typecheck, lint, secrets-guard, test-unit, build, `ci-ok`),
  CODEOWNERS, and the documentation set under `docs/` + ADRs 0001–0010.
