# Handover Runbook

This runbook covers clean-machine takeover, token revocation, and D1/R2 backup & restore rehearsal for an `appsgate` fleet.

## 1. Token Revocation & Rotation

1. Create a new Cloudflare API token scoped strictly to the single target account (`accountId` in `appsgate.fleet.json`).
   - Required permissions: Workers Scripts (Edit), Workers Routes (Edit) for `custom-domain`, Access: Apps and Policies (Read), D1 (Edit) only if apps use D1.
2. Verify single-account isolation before storing:

   ```sh
   CLOUDFLARE_API_TOKEN="<new-token>" appsgate apply appsgate.fleet.json --app <app-id> --plan-digest <digest>
   ```
3. Revoke the previous API token in the Cloudflare dashboard.
4. Confirm the revoked token fails with exit code `3` (forbidden) or `2` (auth).

## 2. Clean-Machine Takeover Drill

1. Clone the fleet repository onto a clean workstation with Node `>=26 <27` and `pnpm`.
2. Run `pnpm install --frozen-lockfile`.
3. Validate the manifest offline:

   ```sh
   appsgate validate appsgate.fleet.json --output json
   ```
4. Export a single-account `CLOUDFLARE_API_TOKEN` and run drift checks across every app:

   ```sh
   appsgate doctor appsgate.fleet.json --output json
   ```
5. Inspect `.instance/receipts/<appId>.json` (stored locally or in encrypted backup storage, never committed to Git) to confirm the last known good `deployedVersion` and `d1Bookmark`.
6. Execute a test `appsgate plan` on one low-risk `gated-static` app to reproduce its canonical digest from Git `HEAD`.

## 3. D1 Backup & Restore Rehearsal

`appsgate` captures a D1 Time-Travel bookmark before every deploy on apps with `hasD1: true`. Automated smoke-failure recovery **never** auto-restores D1.

### Rehearsal Steps

1. Locate the latest receipt bookmark: `d1Bookmark` in `.instance/receipts/<appId>.json`.
2. Perform a dry-run export or restore into a **separate staging database** first — never overwrite production blindly.

   ```sh
   wrangler d1 time-travel info <database-name>
   ```
3. Record the restore command, elapsed time, and row-count verification in your operations log.
4. Only after explicit incident sign-off, run `wrangler d1 time-travel restore <database-name> --bookmark <d1Bookmark>`.

## 4. R2 Backup & Restore Check

For apps storing blobs in R2:

1. Verify bucket lifecycle rules and versioning/replication settings outside `appsgate`.
2. Periodically restore a sampled object prefix into a temporary bucket and validate checksums against application metadata.

## 5. Emergency Rollback (Worker Code Only)

If a release causes an application regression with no one-way migration:

```sh
appsgate rollback appsgate.fleet.json --app <appId> --to <previousVersion> --migration-risk none
wrangler rollback <previousVersion>
```

If `--migration-risk` is `one-way-do` or `one-way-sql`, `appsgate rollback` exits with code `3` and blocks automatic rollback. Fix forward with a new reviewed commit and explicit recovery migration.
