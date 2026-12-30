# Handover Runbook

This runbook covers clean-machine takeover, token revocation, D1/R2 backup and restore rehearsal, and rollback for a `gateapp` fleet.

`gateapp` resolves app directories and `.instance/receipts/` relative to the manifest file, not to the current directory. The fleet repository must ignore `.instance/` in Git: receipts are operational records, and an untracked receipt would also make the working tree dirty and block the next `apply`.

## 1. Token Revocation & Rotation

For interactive local development across multiple client accounts, you can bind named OAuth profiles per directory (`cf auth create <client>` and `cf auth activate <client> <dir>` in `cf` 1.3+, GA; `wrangler auth create|activate` in `wrangler` 4.177+, `[experimental]`). `cf` and `wrangler` maintain separate credential stores. For automated releases and `gateapp apply`, always use a single-account `CLOUDFLARE_API_TOKEN`: `gateapp` isolates `HOME` and passes `--env-file /dev/null` so an active local profile cannot target another client's account.

1. Create a new Cloudflare API token scoped strictly to the single target account (`accountId` in `gateapp.fleet.json`).
   - `doctor --live` needs read access: Account Settings (Read), Workers Scripts (Read), Access: Apps and Policies (Read).
   - `apply` and `rollback` also need Workers Scripts (Edit), Workers Routes (Edit) for `custom-domain`, and D1 (Edit) only if apps use D1.
2. Verify the new token with a read-only check. `doctor --live` never builds, migrates, or deploys:

   ```sh
   CLOUDFLARE_API_TOKEN="<new-token>" gateapp doctor gateapp.fleet.json --live --output json
   ```

   | Exit code | Meaning                                                                                      |
   | --------- | -------------------------------------------------------------------------------------------- |
   | `0`       | The token sees exactly the manifest account, and every hosted app was checked and is healthy |
   | `2`       | `CLOUDFLARE_API_TOKEN` is not set                                                            |
   | `3`       | The token was rejected, sees more than one account, or sees the wrong account                |
   | `5`       | The token is accepted, but at least one app has drifted or could not be fully checked        |

   A missing read permission shows up as status `unknown` with a collection error, never as healthy.
3. Do not use `apply` to test a token. Only a real deploy exercises the edit permissions, so confirm them with the next planned release of a low-risk app.
4. Revoke the previous API token in the Cloudflare dashboard.
5. Run the same `doctor --live` command with the revoked token and confirm it exits with code `3`.

### Compromised Device or Credential Response

If an operator workstation is lost, stolen, or a credential may have been exposed:

1. Immediately revoke every active `CLOUDFLARE_API_TOKEN` issued to that person or device in the Cloudflare dashboard.
2. Revoke local `cf` and `wrangler` OAuth sessions/authorizations in the Cloudflare dashboard (My Profile → Authentication / API Tokens).
3. Rotate any exposed Cloudflare Access service tokens (`Client ID` / `Client Secret`) and remove the old client IDs from each affected app's allowlist and Access policy.
4. Review the Cloudflare Account Audit Log for unexpected Worker deployments, route changes, Access policy edits, DNS changes, or D1 actions during the exposure window.
5. Require full-disk encryption (e.g., FileVault) and an automatic screen lock on every workstation with production Cloudflare access.

## 2. Clean-Machine Takeover Drill

1. Clone the fleet repository onto a clean workstation with Node `>=26 <27` and `pnpm`.
2. Run `pnpm install --frozen-lockfile`.
3. Validate the manifest offline:

   ```sh
   gateapp validate gateapp.fleet.json --output json
   ```
4. Restore the full `.instance/receipts/` directory from encrypted backup storage (both `<appId>.json` receipts and any `<appId>.migration-barrier.json` files). Receipts hold the last recorded `deployedVersion`, `previousVersion`, `migrationRisk`, `d1DatabaseId`, and `d1Bookmark`; barriers block rollback after a failed one-way release until reconciled. Never commit `.instance/` to Git.
5. Export a single-account `CLOUDFLARE_API_TOKEN` and check live drift across every app:

   ```sh
   gateapp doctor gateapp.fleet.json --live --output json
   ```

   Without `--live`, `doctor` only validates the manifest and reports `mode: "static-only"`, which says nothing about live health. Without a receipt, `doctor --live` cannot confirm the expected version and exits with code `5`.
6. Run `gateapp plan` on one low-risk `gated-static` app to compute its canonical digest from Git `HEAD`, then rehearse the release without changing anything:

   ```sh
   gateapp apply gateapp.fleet.json --app <appId> --digest <sha256> --account <accountId> --dry-run
   ```

   For gated apps, `apply` also needs credentials for the authenticated smoke check: `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` of a declared service token, or `CF_ACCESS_TOKEN`.

## 3. D1 Backup & Restore Rehearsal

`gateapp` captures a D1 Time Travel bookmark before every deploy on apps with `hasD1: true`. Automated smoke-failure recovery **never** auto-restores D1.

### Rehearsal Steps

1. Locate the latest receipt bookmark: `d1Bookmark` in `.instance/receipts/<appId>.json`.
2. Export the database before testing a restore into a **separate staging database** — D1 Time Travel restores in place and cannot clone to another database:

   ```sh
   wrangler d1 time-travel info <database-name>
   wrangler d1 export <database-name> --remote --output=backup.sql
   ```
3. Record the restore command, elapsed time, and row-count verification in your operations log.
4. Only after explicit incident sign-off, run `wrangler d1 time-travel restore <database-name> --bookmark <d1Bookmark>`.

## 4. R2 Backup & Restore Check

For apps storing blobs in R2:

1. Verify bucket lifecycle rules and versioning/replication settings outside `gateapp`.
2. Periodically restore a sampled object prefix into a temporary bucket and validate checksums against application metadata.

## 5. Emergency Rollback (Worker Code Only)

`apply` already rolls Worker code back by itself when the smoke check fails and the release is reversible. Use the manual command when a regression appears later:

```sh
gateapp rollback gateapp.fleet.json --app <appId> --dry-run
gateapp rollback gateapp.fleet.json --app <appId>
```

The target version and the migration risk come only from the app's receipt; no flag overrides either. The command runs `wrangler rollback`, re-reads the live version from Cloudflare, and records the real outcome in the receipt. It never restores D1.

It exits with code `3` and changes nothing in these cases:

- `receipt_missing`, `receipt_unreadable`, `receipt_corrupt`, or `receipt_mismatch`: there is no trustworthy record of the live release.
- `receipt_stale`: Cloudflare is serving a version the receipt does not describe.
- `no_previous_version`: the receipt has no earlier version, for example after a first deploy or an earlier rollback.
- `rollback_blocked`: the release risk is `one-way-do`, `one-way-sql`, or `one-way-unknown`. Fix forward with a new reviewed commit and an explicit recovery migration.

If the rollback fails with an unexpected or undetermined live version, the receipt records `deployedVersion` as the observed version (or `"unknown"`), sets `previousVersion: null` and `migrationRisk: "one-way-unknown"`, and blocks further rollbacks until reconciled. Run `gateapp doctor gateapp.fleet.json --app <appId> --live` to inspect what is serving.
