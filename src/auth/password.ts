import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const SCRYPT_N = 16_384;
const SCRYPT_R = 16;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SALT_BYTES = 16;
const MAX_MEM = 128 * SCRYPT_N * SCRYPT_R * 2;
const NORMALIZATION_FORM = "NFKC" as const;

function deriveKey(plaintext: string, salt: string): Promise<Buffer> {
  const normalized = plaintext.normalize(NORMALIZATION_FORM);
  return new Promise((resolve, reject) => {
    scrypt(
      normalized,
      salt,
      KEY_LENGTH,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: MAX_MEM },
      (error, derivedKey) => {
        if (error) reject(error);
        else resolve(derivedKey);
      }
    );
  });
}

/**
 * Hash a plaintext password with Node's built-in scrypt KDF and a unique
 * 16-byte cryptographic salt. Stored format: `<saltHex>:<derivedKeyHex>`.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES).toString("hex");
  const key = await deriveKey(password, salt);
  return `${salt}:${key.toString("hex")}`;
}

/**
 * Verify a plaintext password against a stored `<saltHex>:<derivedKeyHex>` hash
 * using constant-time comparison.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex || !/^[a-f0-9]+$/i.test(salt) || !/^[a-f0-9]{128}$/i.test(expectedHex)) {
    return false;
  }
  const expected = Buffer.from(expectedHex, "hex");
  const derived = await deriveKey(password, salt);
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

/**
 * Execute an scrypt derivation against a dummy salt so invalid-email logins
 * take comparable time to wrong-password logins.
 */
export async function verifyDummyPassword(password: string): Promise<void> {
  const salt = randomBytes(SALT_BYTES).toString("hex");
  await deriveKey(password, salt);
}
