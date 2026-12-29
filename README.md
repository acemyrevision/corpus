# Pustaka

**Pustaka** is the standalone authored educational corpus, `content-tree` compiler, cryptographic contract authority, and Convex publisher for **SME Clone**, modeled on Nakafa's `aksara` architecture (ADR 0001, ADR 0002, ADR 0018, Decision 37).

SME Clone owns product presentation, authentication, billing, try-out state, and React renderer implementations. Pustaka owns the authored multi-qualification corpus, `@acemyrevision/corpus-contracts`, strict ESTree/MDX compilation into signed `content-tree` payloads, and recoverable publication. Neither repository keeps a second editable copy of what the other repository owns.

## Workspaces

- `packages/contracts` (`@acemyrevision/corpus-contracts`): Canonical `ContentTreeElement` (`$node: "element"`), UTF-8 byte ceilings, domain-separated Ed25519 signature contracts (`nakafa.aksara.content-artifact`, `nakafa.aksara.content-release`), reviewed SPKI public key registry (`TRUSTED_CONTENT_KEYS`), renderer manifest contract, and corpus authoring types. Compiled to `dist/*.js` + `dist/*.d.ts` and published to **npm** with a matching `contracts-v<version>` GitHub Release.
- `packages/compiler` (`@acemyrevision/corpus-compiler`): Strict ADR 0001 ESTree policy linter (zero body imports, zero `new Function`, executable policy enforcement) and publish-time `content-tree` evaluator producing zero-runtime-`eval` JSON trees and line-per-block `plainText`.
- `packages/corpus` (`@acemyrevision/corpus`): Multi-qualification authored corpus (`qualifications/imat/`, `qualifications/igcse/`, `qualifications/a-level/`) with study notes, try-out questions, worked solutions, and chapter/topic definitions.
- `packages/publisher` (`@acemyrevision/corpus-publisher`): Authenticated Convex staged release uploader, fail-closed live renderer compatibility verifier & Next.js cache invalidator (CI/`--prod` require `SITE_URL` + `CONTENT_RUNTIME_TOKEN`), atomic 3-slot activator, forward recovery operator, parity checker, and retention cleanup.
- `apps/cli` (`@acemyrevision/corpus-cli`): Operator CLI (`check`, `release`, `status`, `accept`, `recover`, `abort`, `cleanup`, `parity`, `keygen`, `dev`).
- `apps/service` (`@acemyrevision/corpus-service`): Stateless Bun HTTP compiler/validator microservice (`GET /v1/health`, `POST /v1/compile`) for `smeclone/apps/authoring`. Holds **zero** signing keys or publication tokens.

## Commands

```bash
bun install
bun run build             # Compile @acemyrevision/corpus-contracts to dist/*.js and dist/*.d.ts
bun run typecheck         # Zero-error TypeScript check across workspaces, corpus & NodeNext contracts
bun run test              # Vitest contract and compiler security suite
bun run check             # Offline compile, content-tree evaluation, and Ed25519 verification
bun run service           # Start the stateless compiler/validator microservice on :3003
bun run verify:consumer   # Build, audit, pack & verify @acemyrevision/corpus-contracts in isolated Node ESM + tsc
bun run keygen            # Generate a fresh Ed25519 key pair for key rotation
bun run release           # Stage, verify, and activate a new release in Convex
bun run status            # Read-only inspection of active, candidate, and recovery slots
bun run accept            # Retire the recovery slot after confirming active release health
bun run recover           # Forward recovery to the retained recovery release
bun run abort             # Abort an unactivated candidate release and delete staged rows
bun run cleanup           # Delete unreachable archived/aborted artifacts
bun run parity            # Compare active development and production releases
```

The compiler service authenticates every `POST /v1/compile` request with `Authorization: Bearer <CORPUS_SERVICE_TOKEN>`. Set `CORPUS_SERVICE_TOKEN` before starting it; for the local Node/Bun server, `PORT` (default `3003`) and `HOST` (default `127.0.0.1`) are optional.

## Deploying the compiler service to Cloudflare Workers

`apps/service` runs natively as a stateless Cloudflare Worker (`acemyrevision-corpus-service`, custom domain `https://compiler.acemyrevision.com`) with zero `eval()` / `new Function()` usage, no database, no signing keys, and no Convex or GitHub credentials. Configuration lives in `apps/service/wrangler.jsonc` and deploys automatically on pushes to `main` via `.github/workflows/deploy-service.yml`.

1. **Local Worker development (`workerd`):**
   ```bash
   bun run --cwd apps/service dev:worker
   ```
2. **Manual deploy & secret upload:**
   ```bash
   bun run --cwd apps/service deploy:worker
   printf '%s' "$CORPUS_SERVICE_TOKEN" | bunx wrangler secret put CORPUS_SERVICE_TOKEN --config apps/service/wrangler.jsonc
   ```
3. **Verify the live deployment:**
   ```bash
   export CORPUS_SERVICE_URL=https://compiler.acemyrevision.com

   curl -sS "$CORPUS_SERVICE_URL/v1/health"
   # {"status":"ok","compilerVersion":"...","rendererManifestHash":"...",...}

   curl -sS -X POST "$CORPUS_SERVICE_URL/v1/compile" \
     -H "Authorization: Bearer $CORPUS_SERVICE_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"contentKey":"igcse/biology/cie/notes/cells/membranes","locale":"en","rendererDomain":"materials","rawMdx":"## Phospholipid Bilayer\n\nWater <InlineMath math=\"H_2O\" /> moves."}'
   # HTTP 200: {"ok":true,"sourceHash":"...","contentTree":{...},"diagnostics":[]}

   curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$CORPUS_SERVICE_URL/v1/compile" \
     -H "Content-Type: application/json" \
     -d '{"contentKey":"igcse/biology/cie/notes/cells/membranes","locale":"en","rendererDomain":"materials","rawMdx":"## Hello"}'
   # 401
   ```

Wire the consumer (`acemyrevision/apps/authoring`) with `CORPUS_SERVICE_URL=https://compiler.acemyrevision.com` and `CORPUS_SERVICE_TOKEN` synced via Doppler (`acemyrevision-authoring/{dev,prd}`). Never expose the token as `NEXT_PUBLIC_*`.

Then point the consumer at Railway exactly as for Render: in the `smeclone` authoring Vercel project set `PUSTAKA_SERVICE_URL=https://<service>.up.railway.app` (no trailing slash) and `PUSTAKA_SERVICE_TOKEN` to the same secret, and redeploy. Do not keep both the Render and Railway services configured at once.

## Automated Content Releases (`.github/workflows/publish-release.yml`)

Pustaka (`shokstar/pustaka`) publishes corpus updates automatically through GitHub Actions:

- **On pull requests touching `packages/corpus/**`:** runs `validate` (`bun run typecheck && bun run test && bun run check`) under per-PR concurrency (`validate-corpus-<pr>`).
- **On validated same-repo non-draft `authoring/*` PRs targeting `main`:** `auto-merge-and-publish` (serialized under `publish-content-release`) verifies fail-closed that 100% of changed files are static authored files under `packages/corpus/qualifications/**`, squash-merges with `--match-head-commit`, re-verifies the merged commit diff, and runs `check → accept → release`.
- **On direct push/merge to `main` touching `packages/corpus/**` (or manual `workflow_dispatch`):** `publish` runs `bun run check`, retires any prior recovery slot (`bun run accept`), and runs `bun run release` to compile, Ed25519-sign, verify live renderer compatibility, activate the new release in Convex, and invalidate `smeclone`'s Next.js cache (`/api/internal/content/cache`).

Required GitHub Actions secrets on `shokstar/pustaka`: `CONVEX_URL`, `CONTENT_PUBLICATION_TOKEN`, `CONTENT_SIGNING_KEY_ID`, `CONTENT_SIGNING_PRIVATE_KEY`, `SITE_URL`, and `CONTENT_RUNTIME_TOKEN`. Both `bun run release` and `bun run recover` fail closed in CI and `--prod` if `SITE_URL` or `CONTENT_RUNTIME_TOKEN` is missing (local dev without a running web consumer must explicitly pass `-- --allow-skip-consumer-checks`). If a mid-flight release failure leaves `candidateReleaseId` occupied, clear it with `bun run abort` before re-running the workflow (see `docs/PRODUCTION_RUNBOOK.md`).

## Publishing `@acemyrevision/corpus-contracts`

1. Bump `version` in `packages/contracts/package.json` and run `bun run typecheck && bun run test && bun run check && bun run verify:consumer`.
2. Push to `main` and trigger **Actions -> Release contracts -> Run workflow** (`.github/workflows/contracts.yml`), which uses the `npm-production` GitHub environment (paired with npm Trusted Publishing for `shokstar/pustaka` or an `NPM_TOKEN` environment secret), attests the archive, publishes to npm with `--provenance`, and creates the `contracts-v<version>` GitHub Release.
3. Update the exact `@acemyrevision/corpus-contracts` version across all consuming workspaces in `smeclone` (`apps/web/package.json`, `apps/authoring/package.json`, `packages/content-renderer/package.json`, `packages/contents/package.json`, and `packages/authoring-contracts/package.json`) and run `bun install` so `smeclone/bun.lock` pins the exact npm `sha512` integrity.

## Production Runbook

For full end-to-end production setup, secret ownership, `--prod` cutover, npm OIDC Trusted Publishing setup, and recovery procedures, see [docs/PRODUCTION_RUNBOOK.md](./docs/PRODUCTION_RUNBOOK.md).
