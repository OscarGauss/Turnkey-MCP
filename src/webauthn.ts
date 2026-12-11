// WebAuthn details Turnkey keeps for a passkey: who provides it, and whether it syncs.

/**
 * Passkey providers by AAGUID (the authenticator model the passkey declares).
 * `synced` is the provider's default: a passkey it holds is copied to the
 * user's other devices. The BE flag of the passkey's own attestation, when
 * Turnkey still has it, overrides this.
 */
export const PROVIDERS: Record<string, { name: string; synced: boolean }> = {
  "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4": { name: "Google Password Manager", synced: true },
  "adce0002-35bc-c60a-648b-0b25f1f05503": { name: "Chrome on Mac", synced: false },
  "fbfc3007-154e-4ecc-8c0b-6e020557d7bd": { name: "iCloud Keychain", synced: true },
  "dd4ec289-e01d-41c9-bb89-70fa845d4bf2": { name: "iCloud Keychain (managed)", synced: true },
  "08987058-cadc-4b81-b6e1-30de50dcbe96": { name: "Windows Hello", synced: false },
  "9ddd1817-af5a-4672-a2b9-3e3dd95000a9": { name: "Windows Hello", synced: false },
  "6028b017-b1d4-4c02-b4b3-afcdafc96bb2": { name: "Windows Hello", synced: false },
  "bada5566-a7aa-401f-bd96-45619a55120d": { name: "1Password", synced: true },
  "d548826e-79b4-db40-a3d8-11116f7e8349": { name: "Bitwarden", synced: true },
  "531126d6-e717-415c-9320-3d9aa6981239": { name: "Dashlane", synced: true },
  "53414d53-554e-4700-0000-000000000000": { name: "Samsung Pass", synced: true },
  "50726f74-6f6e-5061-7373-50726f746f6e": { name: "Proton Pass", synced: true },
  "fdb141b2-5d84-443e-8a35-4698c205a502": { name: "KeePassXC", synced: true },
  "b5397666-4885-aa6b-cebf-e52262a439a2": { name: "NordPass", synced: true },
};

const ZERO_AAGUID = "00000000-0000-0000-0000-000000000000";

export function b64urlToBytes(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
}

/** Turnkey stores the AAGUID base64url-encoded; this is its UUID form. */
export function aaguidUuid(value: string): string {
  if (/^[0-9a-f]{8}-/i.test(value)) return value.toLowerCase();
  const hex = Buffer.from(b64urlToBytes(value)).toString("hex").padEnd(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function providerOf(aaguid: string): string {
  const uuid = aaguidUuid(aaguid);
  if (uuid === ZERO_AAGUID) return "not identified (the provider sent no AAGUID, as iCloud and some browsers do)";
  return PROVIDERS[uuid]?.name ?? `unknown (${uuid})`;
}

/**
 * The backup flags of a WebAuthn attestation object: BE (the passkey may be
 * synced to other devices) and BS (it is synced now). Read from `authData`, the
 * byte string after the CBOR key "authData"; flags are its byte 32.
 */
export function attestationFlags(attestationObject: string): { backupEligible: boolean; backedUp: boolean } | null {
  const bytes = b64urlToBytes(attestationObject);
  const key = Buffer.from("authData");
  const at = Buffer.from(bytes).indexOf(key);
  if (at < 0) return null;
  let i = at + key.length;
  const head = bytes[i];
  let length: number;
  if (head === 0x58) {
    length = bytes[i + 1]!;
    i += 2;
  } else if (head === 0x59) {
    length = (bytes[i + 1]! << 8) | bytes[i + 2]!;
    i += 3;
  } else if (head !== undefined && head >= 0x40 && head <= 0x57) {
    length = head - 0x40;
    i += 1;
  } else return null;
  if (length < 33 || i + 33 > bytes.length) return null;
  const flags = bytes[i + 32]!;
  return { backupEligible: (flags & 0x08) !== 0, backedUp: (flags & 0x10) !== 0 };
}
