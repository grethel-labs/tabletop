// Foundry's password scheme: pbkdf2(password, salt, 1000, 64, sha512) as hex, salt used as text.
import { pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";

export function randomString(length = 16) {
  return randomBytes(length).toString("hex").slice(0, length);
}

export function hashPassword(password, salt) {
  return pbkdf2Sync(password, salt, 1000, 64, "sha512").toString("hex");
}

export function createPassword(password) {
  const salt = randomString(64);
  return { hash: hashPassword(password, salt), salt };
}

// Throws, like Foundry's, when password is not a string; callers treat that as a wrong password.
export function testPassword(password, hash, salt) {
  const given = pbkdf2Sync(password, salt, 1000, 64, "sha512");
  const stored = Buffer.from(hash, "hex");
  return given.length === stored.length && timingSafeEqual(given, stored);
}
