import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { CliError, EXIT_CODES } from "./exit-codes.js";
import type { AppSpec, FleetManifest } from "./manifest.js";
import { DurableObjectSnapshotSchema } from "./wrangler-config.js";

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const ApplyReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  appId: z.string().min(1),
  workerName: z.string().min(1),
  hostname: z.string().min(1),
  accountId: z.string().min(1),
  accessAud: z.string().min(1).nullable(),
  commitSha: z.string().min(1),
  planDigest: Sha256,
  deployedVersion: z.string().min(1),
  previousVersion: z.string().min(1).nullable(),
  migrationRisk: z.enum(["none", "additive", "one-way-do", "one-way-sql", "one-way-unknown"]),
  d1DatabaseName: z.string().min(1).nullable(),
  d1DatabaseId: z.string().min(1).nullable().optional(),
  /** Every migration file present when this release applied, with its content hash. */
  migrations: z.array(z.object({ name: z.string().min(1), sha256: Sha256 })),
  /** Durable Object part of the deployed Wrangler config; the baseline for the next plan. */
  wranglerConfig: DurableObjectSnapshotSchema,
  gateVersion: z.string().min(1).nullable(),
  d1Bookmark: z.string().min(1).nullable(),
  d1Restored: z.literal(false),
  smokePassed: z.boolean(),
  smokeError: z.string().nullable(),
  rolledBack: z.boolean(),
  rollbackError: z.string().nullable(),
  appliedAt: z.string().min(1),
});

export type ApplyReceipt = z.infer<typeof ApplyReceiptSchema>;

export const MigrationBarrierSchema = z.object({
  schemaVersion: z.literal(1),
  appId: z.string().min(1),
  workerName: z.string().min(1),
  accountId: z.string().min(1),
  d1DatabaseName: z.string().min(1).nullable(),
  d1DatabaseId: z.string().min(1).nullable().optional(),
  planDigest: Sha256,
  migrationRisk: z.enum(["none", "additive", "one-way-do", "one-way-sql", "one-way-unknown"]),
  d1Bookmark: z.string().min(1).nullable(),
  migrations: z.array(z.string().min(1)),
  createdAt: z.string().min(1),
});

export type MigrationBarrier = z.infer<typeof MigrationBarrierSchema>;

function barrierPath(receiptDir: string, appId: string): string {
  return join(receiptDir, `${appId}.migration-barrier.json`);
}

/**
 * Reads and validates a pending migration barrier. Returns null only when no barrier file exists;
 * unreadable, malformed, or foreign barriers fail closed.
 */
export function readMigrationBarrier(
  receiptDir: string,
  app: AppSpec,
  manifest: FleetManifest,
): MigrationBarrier | null {
  const path = barrierPath(receiptDir, app.id);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CliError(
      "barrier_unreadable",
      `Unable to read migration barrier ${path}`,
      EXIT_CODES.FORBIDDEN,
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new CliError(
      "barrier_corrupt",
      `Migration barrier ${path} is not valid JSON`,
      EXIT_CODES.FORBIDDEN,
    );
  }
  const parsed = MigrationBarrierSchema.safeParse(json);
  if (!parsed.success) {
    throw new CliError(
      "barrier_corrupt",
      `Migration barrier ${path} does not match the barrier schema`,
      EXIT_CODES.FORBIDDEN,
      parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    );
  }

  const barrier = parsed.data;
  if (
    barrier.appId !== app.id ||
    barrier.workerName !== (app.workerName ?? app.id) ||
    barrier.accountId !== manifest.accountId
  ) {
    throw new CliError(
      "barrier_mismatch",
      `Migration barrier ${path} belongs to a different app, Worker, or account`,
      EXIT_CODES.FORBIDDEN,
    );
  }
  return barrier;
}

/** Writes a pending migration barrier atomically before starting a one-way mutation. */
export function writeMigrationBarrier(receiptDir: string, barrier: MigrationBarrier): string {
  mkdirSync(receiptDir, { recursive: true });
  const path = barrierPath(receiptDir, barrier.appId);
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(MigrationBarrierSchema.parse(barrier), null, 2)}\n`, "utf8");
  renameSync(temp, path);
  return path;
}

/** Clears a pending migration barrier after a receipt permanently records the release outcome. */
export function clearMigrationBarrier(receiptDir: string, appId: string): void {
  try {
    unlinkSync(barrierPath(receiptDir, appId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/** Receipts live next to the manifest so every command finds them regardless of the current directory. */
export function defaultReceiptDir(manifestPath: string): string {
  return join(dirname(resolve(manifestPath)), ".instance", "receipts");
}

/**
 * Reads and validates a receipt. Returns null only when the file does not exist; an unreadable,
 * malformed, or foreign receipt is an error, never "no receipt".
 */
export function readReceipt(receiptDir: string, app: AppSpec, manifest: FleetManifest): ApplyReceipt | null {
  const path = join(receiptDir, `${app.id}.json`);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CliError("receipt_unreadable", `Unable to read receipt ${path}`, EXIT_CODES.FORBIDDEN);
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new CliError("receipt_corrupt", `Receipt ${path} is not valid JSON`, EXIT_CODES.FORBIDDEN);
  }
  const parsed = ApplyReceiptSchema.safeParse(json);
  if (!parsed.success) {
    throw new CliError(
      "receipt_corrupt",
      `Receipt ${path} does not match the receipt schema`,
      EXIT_CODES.FORBIDDEN,
      parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    );
  }

  const receipt = parsed.data;
  if (
    receipt.appId !== app.id ||
    receipt.workerName !== (app.workerName ?? app.id) ||
    receipt.accountId !== manifest.accountId
  ) {
    throw new CliError(
      "receipt_mismatch",
      `Receipt ${path} belongs to a different app, Worker, or account`,
      EXIT_CODES.FORBIDDEN,
    );
  }
  return receipt;
}

/** Writes through a rename so an interrupted run never leaves a truncated receipt. */
export function writeReceipt(receiptDir: string, receipt: ApplyReceipt): string {
  mkdirSync(receiptDir, { recursive: true });
  const path = join(receiptDir, `${receipt.appId}.json`);
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(ApplyReceiptSchema.parse(receipt), null, 2)}\n`, "utf8");
  renameSync(temp, path);
  return path;
}
