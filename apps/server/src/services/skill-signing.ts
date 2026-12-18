import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  buildSkillBundleSigningPayload,
  buildSkillManifestSigningPayload,
  computeSigningKeyIdFromPublicKeyPem,
  computeSigningKeyIdFromSpkiDer,
  normalizePublicKeyPem,
  type SkillBundleSigningInput,
  type SkillManifestSignature,
  type SkillManifestSigningInput,
  type SkillSigningPublicKey,
} from '@tboat/protocol';
import type { ServerConfig } from '../config.js';
import type { Database } from '../db/index.js';
import { serverState } from '../db/schema.js';
import {
  SKILL_SIGNING_KEY_HKDF_INFO,
  decryptSecretValue,
  encryptSecretValue,
} from '../lib/crypto.js';

export const SKILL_SIGNING_LOCK_ID = 7281903;
const MAX_RETIRED_SIGNING_KEYS = 10;

export function deriveSkillSigningKeyId(publicKey: crypto.KeyObject): string {
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  return computeSigningKeyIdFromSpkiDer(new Uint8Array(spkiDer));
}

function decodeSignatureBytes(value: string): Buffer {
  // Accept both standard base64 and base64url cleanly during verification.
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64');
}

function normalizeRetiredKeys(
  raw: SkillSigningPublicKey[] | null | undefined,
  activeKeyId: string,
): SkillSigningPublicKey[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>([activeKeyId]);
  const out: SkillSigningPublicKey[] = [];
  for (const item of raw) {
    if (!item || typeof item.keyId !== 'string' || typeof item.publicKeyPem !== 'string') {
      continue;
    }
    const derivedKeyId = computeSigningKeyIdFromPublicKeyPem(item.publicKeyPem);
    if (!derivedKeyId || derivedKeyId !== item.keyId) {
      continue;
    }
    if (seen.has(item.keyId)) continue;
    seen.add(item.keyId);
    out.push({
      keyId: item.keyId,
      algorithm: 'ed25519',
      publicKeyPem: normalizePublicKeyPem(item.publicKeyPem),
      createdAt: item.createdAt || new Date().toISOString(),
      active: false,
    });
    if (out.length >= MAX_RETIRED_SIGNING_KEYS) break;
  }
  return out;
}

export class SkillSigningService {
  private privateKey: crypto.KeyObject;
  private activeKey: SkillSigningPublicKey;
  private retiredKeys: SkillSigningPublicKey[];
  private readonly rawDb: Database;
  private readonly config: ServerConfig;

  constructor(params: {
    privateKey: crypto.KeyObject;
    activeKey: SkillSigningPublicKey;
    retiredKeys: SkillSigningPublicKey[];
    rawDb: Database;
    config: ServerConfig;
  }) {
    this.privateKey = params.privateKey;
    this.activeKey = params.activeKey;
    this.retiredKeys = params.retiredKeys;
    this.rawDb = params.rawDb;
    this.config = params.config;
  }

  getActiveKeyId(): string {
    return this.activeKey.keyId;
  }

  getPublicKeys(): SkillSigningPublicKey[] {
    return [
      { ...this.activeKey, active: true },
      ...this.retiredKeys.map((k) => ({ ...k, active: false })),
    ];
  }

  signManifest(input: SkillManifestSigningInput): SkillManifestSignature {
    const payload = buildSkillManifestSigningPayload(input);
    const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), this.privateKey);
    return {
      algorithm: 'ed25519',
      keyId: this.activeKey.keyId,
      value: sig.toString('base64'),
      signedAt: new Date().toISOString(),
    };
  }

  signBundle(input: SkillBundleSigningInput): SkillManifestSignature {
    const payload = buildSkillBundleSigningPayload(input);
    const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), this.privateKey);
    return {
      algorithm: 'ed25519',
      keyId: this.activeKey.keyId,
      value: sig.toString('base64'),
      signedAt: new Date().toISOString(),
    };
  }

  verifyManifestSignature(
    input: SkillManifestSigningInput,
    signature: SkillManifestSignature,
  ): boolean {
    const keyEntry = this.findKeyById(signature.keyId);
    if (!keyEntry) return false;
    try {
      const pubKey = crypto.createPublicKey(keyEntry.publicKeyPem);
      const payload = buildSkillManifestSigningPayload(input);
      return crypto.verify(
        null,
        Buffer.from(payload, 'utf8'),
        pubKey,
        decodeSignatureBytes(signature.value),
      );
    } catch {
      return false;
    }
  }

  verifyBundleSignature(
    input: SkillBundleSigningInput,
    signature: SkillManifestSignature,
  ): boolean {
    const keyEntry = this.findKeyById(signature.keyId);
    if (!keyEntry) return false;
    try {
      const pubKey = crypto.createPublicKey(keyEntry.publicKeyPem);
      const payload = buildSkillBundleSigningPayload(input);
      return crypto.verify(
        null,
        Buffer.from(payload, 'utf8'),
        pubKey,
        decodeSignatureBytes(signature.value),
      );
    } catch {
      return false;
    }
  }

  /**
   * Generates and persists a fresh Ed25519 signing keypair into `server_state`,
   * preserving the previous active public key in `retiredKeys` for seamless Connector rollover.
   */
  async rotateKey(): Promise<SkillSigningPublicKey> {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
    const keyId = deriveSkillSigningKeyId(publicKey);
    const now = new Date();
    const nowIso = now.toISOString();
    const encryptedPrivateKey = encryptSecretValue(
      privateKeyPem,
      this.config.cookieSecret,
      SKILL_SIGNING_KEY_HKDF_INFO,
    );

    const nextRetired = normalizeRetiredKeys(
      [
        { ...this.activeKey, active: false },
        ...this.retiredKeys,
      ],
      keyId,
    );

    await this.rawDb.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${SKILL_SIGNING_LOCK_ID})`);
      await tx
        .insert(serverState)
        .values({
          id: 1,
          skillSigningKeyId: keyId,
          skillSigningPublicKeyPem: publicKeyPem,
          skillSigningPrivateKeyEnc: encryptedPrivateKey,
          skillSigningRetiredPublicKeys: nextRetired,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: serverState.id,
          set: {
            skillSigningKeyId: keyId,
            skillSigningPublicKeyPem: publicKeyPem,
            skillSigningPrivateKeyEnc: encryptedPrivateKey,
            skillSigningRetiredPublicKeys: nextRetired,
            updatedAt: now,
          },
        });
    });

    const nextActive: SkillSigningPublicKey = {
      keyId,
      algorithm: 'ed25519',
      publicKeyPem,
      createdAt: nowIso,
      active: true,
    };

    this.privateKey = privateKey;
    this.activeKey = nextActive;
    this.retiredKeys = nextRetired;
    return { ...nextActive };
  }

  private findKeyById(keyId: string): SkillSigningPublicKey | null {
    if (this.activeKey.keyId === keyId) return this.activeKey;
    return this.retiredKeys.find((k) => k.keyId === keyId) ?? null;
  }
}

/**
 * Initializes the server's Ed25519 Skill Bundle signing service on boot:
 * 1. If `TBOAT_SKILL_SIGNING_PRIVATE_KEY_PEM` is configured, uses that key directly.
 * 2. Otherwise loads (or lazily generates, AES-256-GCM encrypts via HKDF(COOKIE_SECRET),
 *    and persists) a keypair in `server_state` (id = 1).
 * The private key stays in memory only; tenant-scoped queries never access `server_state`.
 */
export async function initializeSkillSigning(
  rawDb: Database,
  config: ServerConfig,
): Promise<SkillSigningService> {
  if (config.skillSigningPrivateKeyPem) {
    const privateKey = crypto.createPrivateKey(config.skillSigningPrivateKeyPem);
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      throw new Error(
        `TBOAT_SKILL_SIGNING_PRIVATE_KEY_PEM must be an Ed25519 private key (got "${privateKey.asymmetricKeyType ?? 'unknown'}")`,
      );
    }
    const publicKey = crypto.createPublicKey(privateKey);
    const publicKeyPem = normalizePublicKeyPem(
      publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    );
    const derivedKeyId =
      computeSigningKeyIdFromPublicKeyPem(publicKeyPem) ??
      deriveSkillSigningKeyId(publicKey);
    if (config.skillSigningKeyId && config.skillSigningKeyId !== derivedKeyId) {
      throw new Error(
        `TBOAT_SKILL_SIGNING_KEY_ID ("${config.skillSigningKeyId}") does not match SPKI-derived keyId ("${derivedKeyId}") for TBOAT_SKILL_SIGNING_PRIVATE_KEY_PEM`,
      );
    }
    const keyId = derivedKeyId;

    let retiredKeys: SkillSigningPublicKey[] = [];
    const [existingState] = await rawDb
      .select({
        keyId: serverState.skillSigningKeyId,
        publicKeyPem: serverState.skillSigningPublicKeyPem,
        retired: serverState.skillSigningRetiredPublicKeys,
        updatedAt: serverState.updatedAt,
      })
      .from(serverState)
      .where(eq(serverState.id, 1))
      .limit(1);

    if (existingState) {
      const candidates: SkillSigningPublicKey[] = [];
      if (
        existingState.keyId &&
        existingState.publicKeyPem &&
        existingState.keyId !== keyId
      ) {
        candidates.push({
          keyId: existingState.keyId,
          algorithm: 'ed25519',
          publicKeyPem: existingState.publicKeyPem,
          createdAt: existingState.updatedAt?.toISOString() ?? new Date().toISOString(),
          active: false,
        });
      }
      if (Array.isArray(existingState.retired)) {
        candidates.push(...existingState.retired);
      }
      retiredKeys = normalizeRetiredKeys(candidates, keyId);
    }

    return new SkillSigningService({
      privateKey,
      activeKey: {
        keyId,
        algorithm: 'ed25519',
        publicKeyPem,
        createdAt: new Date().toISOString(),
        active: true,
      },
      retiredKeys,
      rawDb,
      config,
    });
  }

  return rawDb.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SKILL_SIGNING_LOCK_ID})`);

    const [existing] = await tx
      .select({
        keyId: serverState.skillSigningKeyId,
        publicKeyPem: serverState.skillSigningPublicKeyPem,
        privateKeyEnc: serverState.skillSigningPrivateKeyEnc,
        retired: serverState.skillSigningRetiredPublicKeys,
        updatedAt: serverState.updatedAt,
      })
      .from(serverState)
      .where(eq(serverState.id, 1))
      .limit(1);

    if (existing?.keyId && existing.publicKeyPem && existing.privateKeyEnc) {
      try {
        const privateKeyPem = decryptSecretValue(
          existing.privateKeyEnc,
          config.cookieSecret,
          SKILL_SIGNING_KEY_HKDF_INFO,
        );
        const privateKey = crypto.createPrivateKey(privateKeyPem);
        if (privateKey.asymmetricKeyType === 'ed25519') {
          const derivedPublicKey = crypto.createPublicKey(privateKey);
          const derivedKeyId = deriveSkillSigningKeyId(derivedPublicKey);
          const storedPemKeyId = computeSigningKeyIdFromPublicKeyPem(existing.publicKeyPem);
          if (existing.keyId === derivedKeyId && storedPemKeyId === derivedKeyId) {
            const retiredKeys = normalizeRetiredKeys(existing.retired, existing.keyId);
            return new SkillSigningService({
              privateKey,
              activeKey: {
                keyId: existing.keyId,
                algorithm: 'ed25519',
                publicKeyPem: normalizePublicKeyPem(existing.publicKeyPem),
                createdAt: existing.updatedAt?.toISOString() ?? new Date().toISOString(),
                active: true,
              },
              retiredKeys,
              rawDb,
              config,
            });
          }
        }
      } catch {
        // COOKIE_SECRET rotated or corrupted ciphertext: retire prior public key and generate fresh keypair
      }
    }

    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
    const keyId = deriveSkillSigningKeyId(publicKey);
    const now = new Date();
    const encryptedPrivateKey = encryptSecretValue(
      privateKeyPem,
      config.cookieSecret,
      SKILL_SIGNING_KEY_HKDF_INFO,
    );

    const priorRetired: SkillSigningPublicKey[] = [];
    if (existing?.keyId && existing.publicKeyPem && existing.keyId !== keyId) {
      priorRetired.push({
        keyId: existing.keyId,
        algorithm: 'ed25519',
        publicKeyPem: existing.publicKeyPem,
        createdAt: existing.updatedAt?.toISOString() ?? now.toISOString(),
        active: false,
      });
    }
    if (Array.isArray(existing?.retired)) {
      priorRetired.push(...existing.retired);
    }
    const retiredKeys = normalizeRetiredKeys(priorRetired, keyId);

    await tx
      .insert(serverState)
      .values({
        id: 1,
        skillSigningKeyId: keyId,
        skillSigningPublicKeyPem: publicKeyPem,
        skillSigningPrivateKeyEnc: encryptedPrivateKey,
        skillSigningRetiredPublicKeys: retiredKeys,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: serverState.id,
        set: {
          skillSigningKeyId: keyId,
          skillSigningPublicKeyPem: publicKeyPem,
          skillSigningPrivateKeyEnc: encryptedPrivateKey,
          skillSigningRetiredPublicKeys: retiredKeys,
          updatedAt: now,
        },
      });

    return new SkillSigningService({
      privateKey,
      activeKey: {
        keyId,
        algorithm: 'ed25519',
        publicKeyPem,
        createdAt: now.toISOString(),
        active: true,
      },
      retiredKeys,
      rawDb,
      config,
    });
  });
}
