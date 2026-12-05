// Collects everything the analytics need and keeps it in memory. Tools read from this snapshot.
// Nothing scans on a schedule: a tool call starts a scan when the snapshot is missing or older
// than SNAPSHOT_MAX_AGE_HOURS. A scan after the first is incremental: an org whose latest activity
// has not changed costs one request, and the rest only read what is new since their last scan.

import { config } from "./config.js";
import {
  getAllWalletAccounts, getWallets, listActivitiesSince, listSubOrgIds, mapLimit, RateLimitedError, tsMs, type Activity,
} from "./turnkey.js";
import { classifyActivity, signatureCount, type NetworkClass } from "./networks.js";

export const SIGNING_TYPES = [
  "ACTIVITY_TYPE_SIGN_RAW_PAYLOAD",
  "ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2",
  "ACTIVITY_TYPE_SIGN_RAW_PAYLOADS",
  "ACTIVITY_TYPE_SIGN_TRANSACTION",
  "ACTIVITY_TYPE_SIGN_TRANSACTION_V2",
  "ACTIVITY_TYPE_ETH_SEND_TRANSACTION",
  "ACTIVITY_TYPE_ETH_SEND_TRANSACTION_V2",
  "ACTIVITY_TYPE_ETH_SEND_RAW_TRANSACTION",
  "ACTIVITY_TYPE_SOL_SEND_TRANSACTION",
  "ACTIVITY_TYPE_SOL_SEND_TRANSACTION_V2",
] as const;

const CREATE_SUB_ORG_TYPES = [
  "ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION",
  "ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V2",
  "ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V3",
  "ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V4",
  "ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V5",
  "ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V6",
  "ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V7",
  "ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V8",
] as const;

export interface SignatureEvent {
  id: string;
  atMs: number;
  type: string;
  count: number;
  network: NetworkClass;
  networkLabel: string;
}

export interface OrgSnapshot {
  organizationId: string;
  isParent: boolean;
  createdAtMs?: number; // from the parent's CREATE_SUB_ORGANIZATION activity, else earliest wallet
  createdAtSource?: "activity" | "earliest_wallet";
  wallets: number;
  accounts: number;
  addressFormats: Record<string, number>;
  lastActivityMs?: number;
  /** When this org's last successful read started: the cursor of the next incremental read. */
  scannedAtMs?: number;
  signatures: SignatureEvent[];
  error?: string;
}

export interface Snapshot {
  startedAt: string;
  finishedAt: string;
  windowDays: number;
  windowStartMs: number;
  parent: OrgSnapshot;
  subOrgs: OrgSnapshot[];
  errors: number;
}

let current: Snapshot | undefined;
let running: Promise<Snapshot> | undefined;
let progress = { done: 0, total: 0, phase: "idle" as string, lastError: undefined as string | undefined };

// Every org's last successful read, kept across scans (and across a scan cut short) so the next
// one only reads what changed. Lost on restart, when the first scan reads everything again.
const orgCache = new Map<string, OrgSnapshot>();
const creationDates = new Map<string, number>();
let creationsReadAtMs: number | undefined;

// A 2-of-2 activity completes when the second vote lands, after it was created. Incremental reads
// start this far before the previous read so those are counted, deduplicated by activity id.
const OVERLAP_MS = 86_400_000;

export const getSnapshot = () => current;
export const getProgress = () => ({ ...progress, running: Boolean(running) });

function findSubOrgId(a: Activity): string | undefined {
  const r: any = a.result ?? {};
  for (const v of Object.values(r)) {
    const id = (v as any)?.subOrganizationId;
    if (typeof id === "string") return id;
  }
  return undefined;
}

async function scanOrg(orgId: string, isParent: boolean, windowStartMs: number): Promise<OrgSnapshot> {
  const startedMs = Date.now();
  const prev = orgCache.get(orgId);
  const snap: OrgSnapshot = { organizationId: orgId, isParent, wallets: 0, accounts: 0, addressFormats: {}, signatures: [] };
  try {
    // One request at a time per org: SCAN_CONCURRENCY is then the number of requests in flight.
    const latest = await listActivitiesSince(orgId, 0, { stopAtFirst: true });
    const latestMs = Math.max(0, ...latest.map((a) => tsMs(a.createdAt))) || undefined;
    // Wallets, accounts and signatures all come from activities: no new activity, nothing changed.
    if (prev && prev.lastActivityMs === latestMs) {
      const kept = { ...prev, signatures: prev.signatures.filter((e) => e.atMs >= windowStartMs) };
      orgCache.set(orgId, kept);
      return kept;
    }
    const sinceMs = prev?.scannedAtMs ? Math.max(windowStartMs, prev.scannedAtMs - OVERLAP_MS) : windowStartMs;
    const wallets = await getWallets(orgId);
    const accounts = await getAllWalletAccounts(orgId);
    const signing = await listActivitiesSince(orgId, sinceMs, { types: [...SIGNING_TYPES], completedOnly: true });
    snap.wallets = wallets.length;
    snap.accounts = accounts.length;
    for (const acc of accounts) {
      const f = String(acc.addressFormat).replace("ADDRESS_FORMAT_", "");
      snap.addressFormats[f] = (snap.addressFormats[f] ?? 0) + 1;
    }
    const walletDates = wallets.map((w) => tsMs(w.createdAt)).filter(Boolean);
    if (walletDates.length) {
      snap.createdAtMs = Math.min(...walletDates);
      snap.createdAtSource = "earliest_wallet";
    }
    snap.lastActivityMs = Math.max(0, ...latest.map((a) => tsMs(a.createdAt)), ...signing.map((a) => tsMs(a.createdAt))) || undefined;
    const read = signing.map((a): SignatureEvent => {
      const net = classifyActivity(a);
      return { id: a.id, atMs: tsMs(a.createdAt), type: String(a.type).replace("ACTIVITY_TYPE_", ""), count: signatureCount(a), network: net.class, networkLabel: net.label };
    });
    const readIds = new Set(read.map((e) => e.id));
    const kept = (prev?.signatures ?? []).filter((e) => e.atMs >= windowStartMs && !readIds.has(e.id));
    snap.signatures = [...kept, ...read];
    snap.lastActivityMs = Math.max(snap.lastActivityMs ?? 0, prev?.lastActivityMs ?? 0) || undefined;
    snap.scannedAtMs = startedMs;
    orgCache.set(orgId, snap);
  } catch (err: any) {
    if (err instanceof RateLimitedError) throw err;
    snap.error = String(err?.message ?? err);
    progress.lastError = snap.error;
  }
  return snap;
}

async function doScan(): Promise<Snapshot> {
  const started = new Date();
  const windowStartMs = started.getTime() - config.scanWindowDays * 86_400_000;
  progress = { done: 0, total: 0, phase: "listing sub-organizations", lastError: undefined };

  const subOrgIds = await listSubOrgIds();

  progress.phase = "reading sub-organization creation history";
  try {
    const readStartMs = Date.now();
    const sinceMs = creationsReadAtMs ? creationsReadAtMs - OVERLAP_MS : 0;
    const creations = await listActivitiesSince(config.organizationId, sinceMs, { types: [...CREATE_SUB_ORG_TYPES], completedOnly: true, maxPages: 2000 });
    for (const a of creations) {
      const id = findSubOrgId(a);
      if (id) creationDates.set(id, tsMs(a.createdAt));
    }
    creationsReadAtMs = readStartMs;
  } catch (err: any) {
    if (err instanceof RateLimitedError) throw err;
    progress.lastError = `creation history: ${err?.message ?? err}`;
  }

  progress.phase = "scanning organizations";
  progress.total = subOrgIds.length + 1;
  const parent = await scanOrg(config.organizationId, true, windowStartMs);
  progress.done = 1;

  const subOrgs = await mapLimit(subOrgIds, config.scanConcurrency, async (id) => {
    const s = await scanOrg(id, false, windowStartMs);
    const c = creationDates.get(id);
    if (c) {
      s.createdAtMs = c;
      s.createdAtSource = "activity";
    }
    progress.done++;
    return s;
  });

  const snap: Snapshot = {
    startedAt: started.toISOString(),
    finishedAt: new Date().toISOString(),
    windowDays: config.scanWindowDays,
    windowStartMs,
    parent,
    subOrgs,
    errors: [parent, ...subOrgs].filter((s) => s.error).length,
  };
  progress.phase = "idle";
  return snap;
}

// A scan spends Turnkey's rate limit, which production shares, so a new one waits this long
// after the last one started (refresh_data) or after one failed (any tool call).
const ON_DEMAND_MIN_AGE_MINUTES = 60;
const FAILURE_COOLDOWN_MINUTES = 15;
let lastStartMs = 0;
let lastFailureMs = 0;

function failureCooldownMs(): number {
  return lastFailureMs ? Math.max(0, lastFailureMs + FAILURE_COOLDOWN_MINUTES * 60_000 - Date.now()) : 0;
}

/** Milliseconds until refresh_data may start a scan (0 = now). */
export function onDemandScanAllowedInMs(): number {
  const sinceStart = current ? Math.max(0, lastStartMs + ON_DEMAND_MIN_AGE_MINUTES * 60_000 - Date.now()) : 0;
  return Math.max(sinceStart, failureCooldownMs());
}

/** Starts a scan unless one is already running. Returns the in-flight promise. */
export function startScan(): Promise<Snapshot> {
  if (!running) {
    lastStartMs = Date.now();
    running = doScan()
      .then((s) => {
        current = s;
        lastFailureMs = 0;
        console.log(`[scan] done: ${s.subOrgs.length} sub-orgs, ${s.errors} errors, ${s.startedAt} → ${s.finishedAt}`);
        return s;
      })
      .catch((err) => {
        lastFailureMs = Date.now();
        progress.phase = "failed";
        progress.lastError =
          err instanceof RateLimitedError
            ? `Turnkey rate limit reached, scan stopped to leave the quota to production (${err.message})`
            : String(err?.message ?? err);
        console.error("[scan] failed:", progress.lastError);
        throw err;
      })
      .finally(() => {
        running = undefined;
      });
  }
  return running;
}

/** Starts a scan when the snapshot is missing or older than SNAPSHOT_MAX_AGE_HOURS, unless a failed one is cooling down. */
export function refreshIfStale(): void {
  if (running || failureCooldownMs() > 0) return;
  const stale = !current || Date.now() - Date.parse(current.startedAt) > config.snapshotMaxAgeHours * 3_600_000;
  if (stale) startScan().catch(() => undefined);
}

/** The snapshot, waiting up to `ms` for a scan in flight when there is none yet. */
export async function snapshotWithin(ms: number): Promise<Snapshot | undefined> {
  refreshIfStale();
  if (current || !running) return current;
  const p = running.catch(() => undefined);
  return Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
}
