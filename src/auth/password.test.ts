import { describe, expect, it } from "vitest";
import { hashPassword, verifyDummyPassword, verifyPassword } from "./password";

describe("password hashing (Node scrypt)", () => {
  it("hashes a password with a unique random salt and verifies it", async () => {
    const first = await hashPassword("correct horse battery staple");
    const second = await hashPassword("correct horse battery staple");

    expect(first).not.toBe(second);
    expect(first).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
    expect(await verifyPassword("correct horse battery staple", first)).toBe(true);
    expect(await verifyPassword("correct horse battery staple", second)).toBe(true);
  });

  it("rejects wrong passwords and malformed stored hashes safely", async () => {
    const hash = await hashPassword("my-strong-password-123");
    expect(await verifyPassword("wrong-password", hash)).toBe(false);
    expect(await verifyPassword("my-strong-password-123", "")).toBe(false);
    expect(await verifyPassword("my-strong-password-123", "not-a-valid-hash")).toBe(false);
    expect(await verifyPassword("my-strong-password-123", "zzzz:zzzz")).toBe(false);
  });

  it("normalizes Unicode passwords consistently", async () => {
    const hash = await hashPassword("caf\u00e9-password-99");
    expect(await verifyPassword("cafe\u0301-password-99", hash)).toBe(true);
  });

  it("completes dummy password verification without throwing", async () => {
    await expect(verifyDummyPassword("any-password")).resolves.toBeUndefined();
  });
});
