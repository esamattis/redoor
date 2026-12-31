/**
 * Identities of the agents that tests start themselves.
 *
 * A server only lets in agents a user approved. Most tests are not about that, so their
 * servers start with a stored decision file, the same file the server writes itself, that
 * approves a fixed set of identities, and the agents they start use those identities. The
 * server is not told in any way that it runs in a test.
 */

import {
    createHash,
    createPrivateKey,
    createPublicKey,
    sign,
} from "node:crypto";
import type { KeyObject } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/** RFC 4648 base32 alphabet in lowercase, the character set of device ids. */
const DEVICE_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** DER bytes in front of an ed25519 seed in a PKCS #8 private key. */
const PKCS8_ED25519_PREFIX = Buffer.from(
    "302e020100300506032b657004220420",
    "hex",
);

/** Approved identities per server; more than any test file starts agents. */
const APPROVED_IDENTITIES = 256;

/** File of the agent's identity key inside its data directory. */
const AGENT_KEY_FILE = "agent-identity-key";

/** An agent's device id and identity key. */
export type AgentIdentity = {
    agentId: string;
    /** Private key seed in hex, as the agent stores it. */
    seed: string;
    /** Public key in hex, as it travels in `hello`. */
    publicKey: string;
    /** `SHA256:…` form shown to users. */
    fingerprint: string;
    privateKey: KeyObject;
};

/** Turns random or hashed bytes into a device id in the format the router requires. */
export function deviceIdFrom(bytes: Uint8Array): string {
    const random = [...bytes.subarray(0, 20)]
        .map((byte) => DEVICE_ID_ALPHABET[byte % 32])
        .join("");

    return `dev_${random}`;
}

/** The `SHA256:…` fingerprint of a public key in hex. */
export function keyFingerprint(publicKey: string): string {
    const digest = createHash("sha256")
        .update(Buffer.from(publicKey, "hex"))
        .digest("base64");

    return `SHA256:${digest.replace(/=+$/, "")}`;
}

/** The ed25519 private key of a 32 byte seed. */
export function privateKeyFromSeed(seed: Buffer): KeyObject {
    return createPrivateKey({
        key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
        format: "der",
        type: "pkcs8",
    });
}

/** The raw public key of `privateKey` in hex, the form the protocol uses. */
export function publicKeyHex(privateKey: KeyObject): string {
    const jwk = createPublicKey(privateKey).export({ format: "jwk" });

    return Buffer.from(z.string().parse(jwk.x), "base64url").toString("hex");
}

/** The identity of device `agentId` whose key is derived from `keyName`, always the same. */
export function agentIdentity(agentId: string, keyName: string): AgentIdentity {
    const seed = createHash("sha256")
        .update(`redoor test agent key ${keyName}`)
        .digest();

    const privateKey = privateKeyFromSeed(seed);
    const publicKey = publicKeyHex(privateKey);

    return {
        agentId,
        seed: seed.toString("hex"),
        publicKey,
        fingerprint: keyFingerprint(publicKey),
        privateKey,
    };
}

/** One of the identities every seeded test server approves. */
export function approvedIdentity(index: number): AgentIdentity {
    const name = `approved ${index % APPROVED_IDENTITIES}`;

    return agentIdentity(
        deviceIdFrom(createHash("sha256").update(name).digest()),
        name,
    );
}

let nextIdentity = 0;

/** An approved identity no other agent of the running test file uses. */
export function takeApprovedIdentity(): AgentIdentity {
    return approvedIdentity(nextIdentity++);
}

/** Signs one handshake the way the real agent does; see `wire::identity_key`. */
export function signHandshake(
    identity: AgentIdentity,
    handshake: { agentNonce: string; serverNonce: string; serverKey: string },
): string {
    const message = [
        "redoor agent identity",
        handshake.agentNonce,
        handshake.serverNonce,
        handshake.serverKey,
        identity.agentId,
    ].join("\n");

    return sign(null, Buffer.from(message), identity.privateKey).toString(
        "hex",
    );
}

/** Stores only the key, for an agent that gets its device id from `--agent-id`. */
export function writeAgentKey(dataDir: string, identity: AgentIdentity): void {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, AGENT_KEY_FILE), `${identity.seed}\n`, {
        mode: 0o600,
    });
}

/**
 * Gives the standalone agent of `dataDir` an identity before its first start. An agent that
 * already has a device id keeps it, so a restart in a test stays a restart.
 */
export function writeAgentIdentity(
    dataDir: string,
    identity: AgentIdentity,
): void {
    if (existsSync(join(dataDir, "agent-id"))) {
        return;
    }

    writeAgentKey(dataDir, identity);
    writeFileSync(join(dataDir, "agent-id"), `${identity.agentId}\n`, {
        mode: 0o600,
    });
}

let approvalsDocument: string | undefined;

/** Content of a user's `agent-approvals.json` that approves every test identity. */
function approvedDecisions(): string {
    approvalsDocument ??= JSON.stringify({
        version: 1,
        decisions: Array.from({ length: APPROVED_IDENTITIES }, (_, index) => {
            const identity = approvedIdentity(index);

            return {
                agent_id: identity.agentId,
                public_key: identity.publicKey,
                agent_name: "test agent",
                hostname: "test host",
                decision: "approved",
                decided_at: 0,
            };
        }),
    });

    return approvalsDocument;
}

/** Approves every test identity for the user of `userDir`, before the server starts. */
export function writeApprovedDecisions(userDir: string): void {
    writeFileSync(join(userDir, "agent-approvals.json"), approvedDecisions(), {
        mode: 0o600,
    });
}
