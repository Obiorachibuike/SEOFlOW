import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const scriptPath = "scripts/run-migrations.mjs";

async function runRelease(env: Partial<NodeJS.ProcessEnv>) {
  try {
    const result = await execFileAsync(process.execPath, [scriptPath, "--vercel-release"], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      timeout: 10_000
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string };
    return { code: Number(failure.code), stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

describe("Vercel migration release gate", () => {
  it("skips preview builds without opening a database connection", async () => {
    const result = await runRelease({ VERCEL_ENV: "preview", DATABASE_URL: "" });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, skipped: true });
    expect(result.stdout).not.toContain("postgres://");
  });

  it("fails closed for production when DATABASE_URL is absent", async () => {
    const result = await runRelease({ VERCEL_ENV: "production", DATABASE_URL: "" });
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, code: "DATABASE_CONFIGURATION_ERROR" });
    expect(result.stderr).not.toContain("postgres://");
  });

  it("fails closed when Vercel has not identified the deployment environment", async () => {
    const result = await runRelease({ VERCEL_ENV: "", DATABASE_URL: "" });
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, code: "DATABASE_CONFIGURATION_ERROR" });
  });
});
