import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sendMailMock, createTransportMock } = vi.hoisted(() => ({
  sendMailMock: vi.fn(),
  createTransportMock: vi.fn()
}));

vi.mock("nodemailer", () => ({
  default: {
    createTransport: createTransportMock.mockImplementation(() => ({
      sendMail: sendMailMock
    }))
  }
}));

import { resetEmailTransporterForTests, sendAccountEmail } from "./email";

const KEYS = ["SMTP_FROM", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD"] as const;
const snapshot = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of KEYS) {
    snapshot.set(key, process.env[key]);
    delete process.env[key];
  }
  sendMailMock.mockReset();
  createTransportMock.mockClear();
  resetEmailTransporterForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const key of KEYS) {
    const original = snapshot.get(key);
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
  snapshot.clear();
  resetEmailTransporterForTests();
});

const message = {
  to: "user@example.com",
  subject: "Verify your SEOFlow email",
  url: "https://app.example.com/api/auth/verify-email?token=abc",
  action: "verify" as const
};

describe("sendAccountEmail (SMTP)", () => {
  it("logs links in non-production when SMTP is not configured", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await expect(sendAccountEmail(message)).resolves.toBeUndefined();
    expect(sendMailMock).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalled();
    infoSpy.mockRestore();
  });

  it("fails closed in production when SMTP is not configured", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await expect(sendAccountEmail(message)).rejects.toMatchObject({
      code: "EMAIL_DELIVERY_ERROR",
      retryable: false
    });
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it("sends email through SMTP when configured", async () => {
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.SMTP_PORT = "587";
    process.env.SMTP_USER = "mailer";
    process.env.SMTP_PASSWORD = "secret";
    process.env.SMTP_FROM = "SEOFlow <no-reply@example.com>";
    sendMailMock.mockResolvedValue({ messageId: "msg-1" });

    await expect(sendAccountEmail(message)).resolves.toBeUndefined();
    expect(createTransportMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "smtp.example.com",
        port: 587,
        secure: false,
        auth: { user: "mailer", pass: "secret" }
      })
    );
    expect(sendMailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "SEOFlow <no-reply@example.com>",
        to: "user@example.com",
        subject: "Verify your SEOFlow email"
      })
    );
  });

  it("wraps SMTP transport failures in a retryable EMAIL_DELIVERY_ERROR with referenceId", async () => {
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.SMTP_USER = "mailer";
    process.env.SMTP_PASSWORD = "secret";
    sendMailMock.mockRejectedValue(new Error("ECONNREFUSED"));

    const failure = (await sendAccountEmail(message).catch((error: unknown) => error)) as {
      code: string;
      retryable: boolean;
      referenceId: string;
    };
    expect(failure).toMatchObject({ code: "EMAIL_DELIVERY_ERROR", retryable: true });
    expect(failure.referenceId).toMatch(/^[0-9a-f-]{36}$/);
  });
});
