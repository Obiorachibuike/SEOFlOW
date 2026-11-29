/**
 * Account email delivery for SEOFlow (verification, password reset, invitations).
 *
 * Uses SMTP via nodemailer (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
 * `SMTP_PASSWORD`, `SMTP_FROM`). In production without SMTP configured,
 * sending fails closed with `EMAIL_DELIVERY_ERROR`; in local development,
 * links are printed to the server log.
 */

import nodemailer, { type Transporter } from "nodemailer";
import { AppError, ERROR_CODES, PUBLIC_MESSAGES } from "@/lib/errors";

export type AccountEmailInput = { to: string; subject: string; url: string; action: "verify" | "reset" | "invite" };

let transporter: Transporter | null = null;
let transporterKey: string | null = null;

function getTransporter(): Transporter | null {
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASSWORD?.trim();
  const port = Number(process.env.SMTP_PORT ?? 587);
  if (!host || !user || !pass) return null;

  const key = `${host}:${port}:${user}`;
  if (!transporter || transporterKey !== key) {
    transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass }
    });
    transporterKey = key;
  }
  return transporter;
}

export function resetEmailTransporterForTests(): void {
  transporter = null;
  transporterKey = null;
}

function actionTextFor(action: AccountEmailInput["action"]): string {
  return action === "verify" ? "Verify your email" : action === "reset" ? "Reset your password" : "Accept your SEOFlow workspace invitation";
}

function buildMessage(input: AccountEmailInput) {
  const actionText = actionTextFor(input.action);
  const html = `<p>${actionText}.</p><p><a href="${escapeHtml(input.url)}">${actionText}</a></p><p>If you did not request this, you can safely ignore this email.</p>`;
  const text = `${actionText}: ${input.url}`;
  return { actionText, html, text };
}

export async function sendAccountEmail(input: AccountEmailInput): Promise<void> {
  const client = getTransporter();
  const { html, text } = buildMessage(input);

  if (!client) {
    if (process.env.NODE_ENV === "production") {
      throw new AppError(ERROR_CODES.EMAIL_DELIVERY_ERROR, PUBLIC_MESSAGES.EMAIL_DELIVERY_ERROR, {
        operation: "email.smtp-send",
        category: "configuration",
        retryable: false,
        details: { reason: "SMTP_HOST, SMTP_USER and SMTP_PASSWORD are required in production" }
      });
    }
    console.info(`[SEOFlow development email] ${input.action} link for ${input.to}: ${input.url}`);
    return;
  }

  try {
    await client.sendMail({
      from: process.env.SMTP_FROM ?? "SEOFlow <no-reply@example.com>",
      to: input.to,
      subject: input.subject,
      text,
      html
    });
  } catch (error) {
    throw new AppError(ERROR_CODES.EMAIL_DELIVERY_ERROR, PUBLIC_MESSAGES.EMAIL_DELIVERY_ERROR, {
      operation: "email.smtp-send",
      cause: error,
      retryable: true,
      details: { action: input.action }
    });
  }
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}
