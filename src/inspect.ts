// Live, per-sub-org views: credentials, recovery, activities. Each tool call reads
// a handful of Turnkey query endpoints through the same throttle as the scanner.

import {
  findSubOrgIds,
  getActivitiesPage,
  getActivity,
  getAllWalletAccounts,
  getOrganization,
  tsMs,
  type Activity,
  type Organization,
  type SubOrgFilter,
} from "./turnkey.js";
import { PROVIDERS, aaguidUuid, attestationFlags, b64urlToBytes, providerOf } from "./webauthn.js";

/** Every attestation an activity's intent carries, by credential id. */
function attestationsOf(activity: Activity): Map<string, { attestationObject: string; clientDataJson?: string }> {
  const out = new Map<string, { attestationObject: string; clientDataJson?: string }>();
  const walk = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const v = value as Record<string, unknown>;
    if (typeof v.credentialId === "string" && typeof v.attestationObject === "string") {
      out.set(v.credentialId, {
        attestationObject: v.attestationObject,
        ...(typeof v.clientDataJson === "string" ? { clientDataJson: v.clientDataJson } : {}),
      });
    }
    for (const child of Object.values(v)) walk(child);
  };
  walk(activity.intent);
  return out;
}

function originOf(clientDataJson?: string): string | undefined {
  if (!clientDataJson) return undefined;
  try {
    return (JSON.parse(Buffer.from(b64urlToBytes(clientDataJson)).toString("utf8")) as { origin?: string }).origin;
  } catch {
    return undefined;
  }
}

const iso = (t?: { seconds: string; nanos?: string }) => (t ? new Date(tsMs(t)).toISOString() : undefined);
const short = (key: string) => (key.length > 16 ? `${key.slice(0, 8)}...${key.slice(-4)}` : key);

const AUTHENTICATOR_TYPES = ["ACTIVITY_TYPE_CREATE_AUTHENTICATORS_V2", "ACTIVITY_TYPE_CREATE_AUTHENTICATORS"] as const;

type User = NonNullable<Organization["users"]>[number];

function userView(user: User, attestations: Map<string, { attestationObject: string; clientDataJson?: string }>) {
  return {
    userId: user.userId,
    userName: user.userName,
    email: user.userEmail ?? null,
    phone: user.userPhoneNumber ?? null,
    passkeys: user.authenticators.map((a) => {
      const att = attestations.get(a.credentialId);
      const flags = att ? attestationFlags(att.attestationObject) : null;
      const known = PROVIDERS[aaguidUuid(a.aaguid)];
      return {
        name: a.authenticatorName,
        provider: providerOf(a.aaguid),
        aaguid: aaguidUuid(a.aaguid),
        model: a.model,
        transports: a.transports,
        synced: flags ? flags.backupEligible : (known?.synced ?? null),
        syncedSource: flags ? "attestation BE flag" : known ? "provider default" : "unknown",
        ...(flags && { backedUpNow: flags.backedUp }),
        ...(att && { origin: originOf(att.clientDataJson) }),
        credentialId: a.credentialId,
        createdAt: iso(a.createdAt),
      };
    }),
    apiKeys: user.apiKeys.map((k) => ({
      name: k.apiKeyName,
      publicKey: short(k.credential.publicKey),
      session: Boolean(k.expirationSeconds),
      createdAt: iso(k.createdAt),
    })),
    oauthProviders: user.oauthProviders.map((p) => ({ name: p.providerName, issuer: p.issuer })),
  };
}

async function authenticatorAttestations(subOrgId: string) {
  const activities = await getActivitiesPage(subOrgId, { types: [...AUTHENTICATOR_TYPES] });
  const all = new Map<string, { attestationObject: string; clientDataJson?: string }>();
  for (const activity of activities) for (const [id, att] of attestationsOf(activity)) all.set(id, att);
  return all;
}

/** The approver users Pollar adds to every sub-org; everyone else is the end user's. */
const isApprover = (user: User) => user.userName.startsWith("pollar-approver");

export async function findSubOrg(by: SubOrgFilter, value: string) {
  const ids = await findSubOrgIds(by, value);
  return { by, value, subOrgIds: ids, count: ids.length };
}

export async function subOrgOverview(subOrgId: string, opts: { accounts: boolean }) {
  const org = await getOrganization(subOrgId);
  const users = org.users ?? [];
  const attestations = users.some((u) => u.authenticators.length > 0)
    ? await authenticatorAttestations(subOrgId)
    : new Map<string, { attestationObject: string; clientDataJson?: string }>();
  const accounts = opts.accounts ? await getAllWalletAccounts(subOrgId) : [];
  return {
    subOrgId,
    name: org.name,
    rootQuorum: org.rootQuorum
      ? {
          threshold: org.rootQuorum.threshold,
          users: (org.rootQuorum.userIds ?? []).map((id) => users.find((u) => u.userId === id)?.userName ?? id),
        }
      : null,
    users: users.map((u) => ({ ...userView(u, attestations), role: isApprover(u) ? "pollar approver" : "end user" })),
    policies: (org.policies ?? []).map((p) => ({ name: p.policyName, effect: p.effect, notes: p.notes })),
    wallets: (org.wallets ?? []).map((w) => ({
      walletId: w.walletId,
      name: w.walletName,
      ...(opts.accounts && {
        accounts: accounts
          .filter((a) => a.walletId === w.walletId)
          .map((a) => ({ address: a.address, format: a.addressFormat, path: a.path })),
      }),
    })),
  };
}

/**
 * How the end user of each sub-org can get back in without the device that
 * holds their key. A passkey that is not synced lives on one device only, so
 * on its own it is no better than the device key.
 */
export async function recoveryReport(subOrgIds: string[]) {
  const rows = [];
  for (const subOrgId of subOrgIds) {
    try {
      const org = await getOrganization(subOrgId);
      const endUsers = (org.users ?? []).filter((u) => !isApprover(u));
      const attestations = endUsers.some((u) => u.authenticators.length > 0)
        ? await authenticatorAttestations(subOrgId)
        : new Map<string, { attestationObject: string; clientDataJson?: string }>();
      const views = endUsers.map((u) => userView(u, attestations));
      const passkeys = views.flatMap((v) => v.passkeys);
      const synced = passkeys.filter((p) => p.synced === true);
      const deviceBound = passkeys.filter((p) => p.synced === false);
      const unknown = passkeys.filter((p) => p.synced === null);
      const devices = views.flatMap((v) => v.apiKeys).filter((k) => !k.session);
      const emails = views.map((v) => v.email).filter(Boolean);
      const oauth = views.flatMap((v) => v.oauthProviders);
      const methods = [
        ...synced.map((p) => `synced passkey (${p.provider})`),
        ...emails.map(() => "email"),
        ...oauth.map((p) => `oauth (${p.issuer})`),
        ...(devices.length >= 2 ? [`${devices.length} devices`] : []),
      ];
      const status =
        methods.length > 0
          ? "recoverable"
          : deviceBound.length > 0 || unknown.length > 0
            ? "only a passkey that lives on one device"
            : "no recovery";
      rows.push({
        subOrgId,
        name: org.name,
        status,
        methods,
        deviceBoundPasskeys: deviceBound.map((p) => p.provider),
        unknownPasskeys: unknown.map((p) => p.provider),
        devices: devices.length,
      });
    } catch (error) {
      rows.push({ subOrgId, status: "error", error: error instanceof Error ? error.message : String(error) });
    }
  }
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return { counts, subOrgs: rows };
}

function activitySummary(a: Activity) {
  return {
    id: a.id,
    type: a.type,
    status: a.status,
    createdAt: iso(a.createdAt),
    updatedAt: iso(a.updatedAt),
    votes: (a.votes ?? []).map((v) => ({ user: v.user?.userName ?? v.userId, selection: v.selection, at: iso(v.createdAt) })),
    ...(a.failure && { failure: a.failure }),
  };
}

export async function subOrgActivities(subOrgId: string, opts: { limit: number; types?: string[] }) {
  const activities = await getActivitiesPage(subOrgId, {
    limit: opts.limit,
    ...(opts.types?.length ? { types: opts.types as never } : {}),
  });
  return { subOrgId, count: activities.length, activities: activities.map(activitySummary) };
}

export async function activityDetail(subOrgId: string, activityId: string) {
  const a = await getActivity(subOrgId, activityId);
  const passkeys = [...attestationsOf(a)].map(([credentialId, att]) => {
    const bytes = b64urlToBytes(att.attestationObject);
    const at = Buffer.from(bytes).indexOf(Buffer.from("authData"));
    const flags = attestationFlags(att.attestationObject);
    // authData: rpIdHash(32) flags(1) signCount(4) aaguid(16); the byte string header is 2 or 3 bytes.
    const start = at < 0 ? -1 : at + 8 + (bytes[at + 8] === 0x59 ? 3 : 2);
    const aaguidHex = start < 0 ? null : Buffer.from(bytes.slice(start + 37, start + 53)).toString("hex");
    const aaguid = aaguidHex ? aaguidUuid(Buffer.from(aaguidHex, "hex").toString("base64url")) : null;
    return {
      credentialId,
      origin: originOf(att.clientDataJson),
      aaguid,
      provider: aaguid ? providerOf(aaguid) : null,
      ...(flags && { synced: flags.backupEligible, backedUpNow: flags.backedUp }),
    };
  });
  return {
    ...activitySummary(a),
    organizationId: a.organizationId,
    ...(passkeys.length > 0 && { passkeys }),
    intent: a.intent,
    result: a.result,
  };
}
