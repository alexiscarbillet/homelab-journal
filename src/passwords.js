import { randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);
const KEY_LENGTH = 64;
const SCRYPT_OPTIONS = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function encodeHash(salt, hash) {
  return `scrypt$${SCRYPT_OPTIONS.N}$${SCRYPT_OPTIONS.r}$${SCRYPT_OPTIONS.p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function normalizeUsername(value) {
  if (typeof value !== "string") {
    return null;
  }
  const username = value.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{2,31}$/.test(username) ? username : null;
}

export function validatePassword(value) {
  if (typeof value !== "string" || value.length < 12 || value.length > 256) {
    throw new Error("Passwords must be between 12 and 256 characters.");
  }
}

export async function hashPassword(password) {
  validatePassword(password);
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEY_LENGTH, SCRYPT_OPTIONS);
  return encodeHash(salt, hash);
}

export async function verifyPassword(password, encodedHash) {
  const [algorithm, n, r, p, saltValue, hashValue] = encodedHash.split("$");
  if (algorithm !== "scrypt" || Number(n) !== SCRYPT_OPTIONS.N ||
      Number(r) !== SCRYPT_OPTIONS.r || Number(p) !== SCRYPT_OPTIONS.p) {
    throw new Error("Stored password hash has an unsupported format.");
  }

  const salt = Buffer.from(saltValue, "base64url");
  const expected = Buffer.from(hashValue, "base64url");
  if (salt.length !== 16 || expected.length !== KEY_LENGTH) {
    throw new Error("Stored password hash is invalid.");
  }
  const actual = await scryptAsync(password, salt, KEY_LENGTH, SCRYPT_OPTIONS);
  return timingSafeEqual(actual, expected);
}

const dummySalt = Buffer.alloc(16);
export const DUMMY_PASSWORD_HASH = encodeHash(
  dummySalt,
  scryptSync("not-a-journal-password", dummySalt, KEY_LENGTH, SCRYPT_OPTIONS)
);
