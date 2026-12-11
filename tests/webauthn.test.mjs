// Runs against the build: `npm test` compiles first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { aaguidUuid, attestationFlags, providerOf } from "../dist/webauthn.js";

const WINDOWS_HELLO = "08987058-cadc-4b81-b6e1-30de50dcbe96";

/** A "none" attestation object whose authData carries `flags` and `aaguid`. */
function attestation(flags, aaguid) {
  const authData = Buffer.concat([
    Buffer.alloc(32),
    Buffer.from([flags]),
    Buffer.alloc(4),
    Buffer.from(aaguid.replace(/-/g, ""), "hex"),
    Buffer.alloc(18),
  ]);
  const cbor = Buffer.concat([
    Buffer.from([0xa3, 0x63]), Buffer.from("fmt"), Buffer.from([0x64]), Buffer.from("none"),
    Buffer.from([0x67]), Buffer.from("attStmt"), Buffer.from([0xa0]),
    Buffer.from([0x68]), Buffer.from("authData"), Buffer.from([0x58, authData.length]), authData,
  ]);
  return cbor.toString("base64url");
}

test("Turnkey's base64url AAGUID reads as its UUID and names the provider", () => {
  const stored = Buffer.from(WINDOWS_HELLO.replace(/-/g, ""), "hex").toString("base64url");
  assert.equal(aaguidUuid(stored), WINDOWS_HELLO);
  assert.equal(providerOf(stored), "Windows Hello");
});

test("a passkey that lives on one device is not backup eligible", () => {
  assert.deepEqual(attestationFlags(attestation(0x45, WINDOWS_HELLO)), { backupEligible: false, backedUp: false });
});

test("a synced passkey is backup eligible and backed up", () => {
  assert.deepEqual(attestationFlags(attestation(0x5d, WINDOWS_HELLO)), { backupEligible: true, backedUp: true });
});

test("an all-zero AAGUID is reported as not identified", () => {
  assert.match(providerOf("00000000-0000-0000-0000-000000000000"), /not identified/);
});
