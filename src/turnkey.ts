// Thin, READ-ONLY wrapper around the Turnkey public API.
// Only /public/v1/query/* endpoints are used. Nothing here submits activities.

import { TurnkeyClient } from "@turnkey/http";
import { ApiKeyStamper } from "@turnkey/api-key-stamper";
import { config } from "./config.js";

export const client = new TurnkeyClient(
  { baseUrl: config.turnkeyBaseUrl },
  new ApiKeyStamper({ apiPublicKey: config.apiPublicKey, apiPrivateKey: config.apiPrivateKey }),
);

export type Activity = Awaited<ReturnType<typeof client.getActivities>>["activities"][number];
export type Wallet = Awaited<ReturnType<typeof client.getWallets>>["wallets"][number];
export type WalletAccount = Awaited<ReturnType<typeof client.getWalletAccounts>>["accounts"][number];
type ActivityType = NonNullable<Parameters<typeof client.getActivities>[0]["filterByType"]>[number];

const PAGE = 100;

export const tsMs = (t?: { seconds: string; nanos?: string }): number =>
  t ? Number(t.seconds) * 1000 + Math.floor(Number(t.nanos ?? 0) / 1e6) : 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type SignedRequest = Awaited<ReturnType<typeof client.stampGetWallets>>;

/**
 * Turnkey's rate limit belongs to the organization, so it is shared with the production services
 * that sign through it. The scanner gives way: the first rate limit ends the scan, and nothing
 * retries it until someone asks for data again.
 */
export class RateLimitedError extends Error {
  constructor(label: string, message: string) {
    super(`${label}: ${message}`);
    this.name = "RateLimitedError";
  }
}

// Requests start at most SCAN_MAX_REQUESTS_PER_SECOND apart, however many are in flight.
const minGapMs = 1000 / config.scanMaxRequestsPerSecond;
let nextStartAt = 0;

async function throttle() {
  const t = Date.now();
  const at = Math.max(t, nextStartAt);
  nextStartAt = at + minGapMs;
  if (at > t) await sleep(at - t);
}

// @turnkey/http sends through node-fetch 2, which fails reading Turnkey's responses on some
// hosts ("Premature close") while Node's own fetch reads the same signed request fine.
// The client only signs; the request goes out with the native fetch.
async function send<T>(signed: Promise<SignedRequest>): Promise<T> {
  await throttle();
  const s = await signed;
  const res = await fetch(s.url, {
    method: "POST",
    body: s.body,
    headers: { "content-type": "application/json", [s.stamp.stampHeaderName]: s.stamp.stampHeaderValue },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 300);
    try {
      const j = JSON.parse(text);
      msg = `Turnkey error ${j.code}: ${j.message}`;
    } catch {
      /* not JSON: keep the raw text */
    }
    throw new Error(`${res.status} ${msg}`);
  }
  return JSON.parse(text) as T;
}

/** Retries transient errors with exponential backoff; a rate limit throws {@link RateLimitedError} at once. */
async function withRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
  let delay = 500;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      const rateLimited = /^429 |rate.?limit|too many|resource exhausted/i.test(msg);
      const transient = /^50[0-4] |timeout|aborted|premature close|ECONNRESET|fetch failed/i.test(msg);
      if (rateLimited) throw new RateLimitedError(label, msg);
      if (!transient || attempt >= 6) throw new Error(`${label}: ${msg}`);
      await sleep(delay + Math.random() * 250);
      delay *= 2;
    }
  }
}

export async function listSubOrgIds(): Promise<string[]> {
  const ids: string[] = [];
  let after: string | undefined;
  while (true) {
    const res = await withRetry(
      () =>
        send<Awaited<ReturnType<typeof client.getSubOrgIds>>>(
          client.stampGetSubOrgIds({
            organizationId: config.organizationId,
            paginationOptions: { limit: String(PAGE), ...(after ? { after } : {}) },
          }),
        ),
      "list_suborgs",
    );
    const page = res.organizationIds ?? [];
    ids.push(...page);
    if (page.length < PAGE || ids.length >= config.maxSubOrgs) break;
    after = page[page.length - 1];
  }
  return [...new Set(ids)];
}

export async function getWallets(organizationId: string): Promise<Wallet[]> {
  const res = await withRetry(
    () => send<Awaited<ReturnType<typeof client.getWallets>>>(client.stampGetWallets({ organizationId })),
    `list_wallets ${organizationId}`,
  );
  return res.wallets ?? [];
}

export async function getAllWalletAccounts(organizationId: string): Promise<WalletAccount[]> {
  const out: WalletAccount[] = [];
  let after: string | undefined;
  while (true) {
    const res = await withRetry(
      () =>
        send<Awaited<ReturnType<typeof client.getWalletAccounts>>>(
          client.stampGetWalletAccounts({
            organizationId,
            paginationOptions: { limit: String(PAGE), ...(after ? { after } : {}) },
          }),
        ),
      `list_wallet_accounts ${organizationId}`,
    );
    const page = res.accounts ?? [];
    out.push(...page);
    if (page.length < PAGE || out.length > 50_000) break;
    after = page[page.length - 1].walletAccountId;
  }
  return out;
}

/**
 * Lists activities created at or after `sinceMs`. Works whether the API returns pages
 * newest-first or oldest-first (it detects the order from the first page).
 */
export async function listActivitiesSince(
  organizationId: string,
  sinceMs: number,
  opts: { types?: ActivityType[]; completedOnly?: boolean; stopAtFirst?: boolean; maxPages?: number } = {},
): Promise<Activity[]> {
  const out: Activity[] = [];
  let after: string | undefined;
  let order: "desc" | "asc" | undefined;
  const maxPages = opts.maxPages ?? 500;

  for (let pageNo = 0; pageNo < maxPages; pageNo++) {
    const res = await withRetry(
      () =>
        send<Awaited<ReturnType<typeof client.getActivities>>>(
          client.stampGetActivities({
            organizationId,
            ...(opts.types ? { filterByType: opts.types } : {}),
            ...(opts.completedOnly ? { filterByStatus: ["ACTIVITY_STATUS_COMPLETED" as const] } : {}),
            paginationOptions: { limit: String(PAGE), ...(after ? { after } : {}) },
          }),
        ),
      `list_activities ${organizationId}`,
    );
    const page = res.activities ?? [];
    if (page.length === 0) break;

    if (!order && page.length > 1) {
      order = tsMs(page[0].createdAt) >= tsMs(page[page.length - 1].createdAt) ? "desc" : "asc";
    }
    const inWindow = page.filter((a) => tsMs(a.createdAt) >= sinceMs);
    out.push(...inWindow);

    // Oldest-first pages hold the latest activity on the last page, so they are walked to the end.
    if (opts.stopAtFirst && out.length > 0 && order !== "asc") break;
    if (page.length < PAGE) break;
    // Newest-first: once a page reaches past the window, older pages are all outside it.
    if (order !== "asc" && inWindow.length < page.length) break;
    after = page[page.length - 1].id;
  }
  return out;
}

/** Runs `fn` over `items` with at most `limit` in flight. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, i: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !failed) {
      const i = next++;
      try {
        results[i] = await fn(items[i], i);
      } catch (err) {
        failed = true; // the other workers stop at their next item
        throw err;
      }
    }
  });
  await Promise.all(workers);
  return results;
}

// ── Live reads for one sub-org: each is one request through the same throttle and retries. ──

export type Organization = Awaited<ReturnType<typeof client.getOrganization>>["organizationData"];

export async function getOrganization(organizationId: string): Promise<Organization> {
  const res = await withRetry(
    () => send<Awaited<ReturnType<typeof client.getOrganization>>>(client.stampGetOrganization({ organizationId })),
    `get_organization ${organizationId}`,
  );
  return res.organizationData;
}

export async function getActivity(organizationId: string, activityId: string): Promise<Activity> {
  const res = await withRetry(
    () => send<Awaited<ReturnType<typeof client.getActivity>>>(client.stampGetActivity({ organizationId, activityId })),
    `get_activity ${activityId}`,
  );
  return res.activity;
}

/** One page of a sub-org's activities, newest first, optionally of some types only. */
export async function getActivitiesPage(
  organizationId: string,
  opts: { types?: ActivityType[]; limit?: number } = {},
): Promise<Activity[]> {
  const res = await withRetry(
    () =>
      send<Awaited<ReturnType<typeof client.getActivities>>>(
        client.stampGetActivities({
          organizationId,
          ...(opts.types ? { filterByType: opts.types } : {}),
          paginationOptions: { limit: String(Math.min(opts.limit ?? PAGE, PAGE)) },
        }),
      ),
    `list_activities ${organizationId}`,
  );
  return (res.activities ?? []).sort((a, b) => tsMs(b.createdAt) - tsMs(a.createdAt));
}

export type SubOrgFilter = "NAME" | "EMAIL" | "PUBLIC_KEY" | "CREDENTIAL_ID" | "WALLET_ACCOUNT_ADDRESS";

/** The parent's sub-orgs matching one filter, at most one page. */
export async function findSubOrgIds(filterType: SubOrgFilter, filterValue: string): Promise<string[]> {
  const res = await withRetry(
    () =>
      send<Awaited<ReturnType<typeof client.getSubOrgIds>>>(
        client.stampGetSubOrgIds({
          organizationId: config.organizationId,
          filterType,
          filterValue,
          paginationOptions: { limit: String(PAGE) },
        }),
      ),
    `find_suborgs ${filterType}`,
  );
  return res.organizationIds ?? [];
}
