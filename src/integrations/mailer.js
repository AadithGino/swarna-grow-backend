/**
 * Outgoing email via Nodemailer.
 *
 * Live: SMTP from SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS, sender MAIL_FROM.
 * PROVIDER_MODE=mock (dev, tests): messages are built but captured in memory, never sent.
 */
import nodemailer from "nodemailer";
import { env } from "../config/env.js";
import { AppError } from "../lib/app-error.js";

let transport;
let transportKey;
const captured = [];

function mockMode() {
  return env.PROVIDER_MODE === "mock";
}

export function mailerConfigured() {
  return mockMode() || Boolean(env.SMTP_HOST && env.MAIL_FROM);
}

function transportFor() {
  const key = mockMode() ? "mock" : `${env.SMTP_HOST}:${env.SMTP_PORT}:${env.SMTP_USER}`;
  if (transport && transportKey === key) return transport;
  transport = mockMode()
    ? nodemailer.createTransport({ jsonTransport: true })
    : nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
      socketTimeout: 120_000,
    });
  transportKey = key;
  return transport;
}

/**
 * @param {{ to: string[]; subject: string; text: string; html?: string; attachments?: Array<{ filename: string; path?: string; content?: Buffer; contentType?: string }> }} message
 */
export async function sendMail({ to, subject, text, html, attachments = [] }) {
  if (!mailerConfigured()) {
    throw new AppError("MAIL_NOT_CONFIGURED", "Email is not set up on the server (SMTP settings missing).", 503);
  }
  const info = await transportFor().sendMail({
    from: env.MAIL_FROM || "Swarna Grow <no-reply@swarnagrow.com>",
    replyTo: env.MAIL_REPLY_TO || undefined,
    to,
    subject,
    text,
    html,
    attachments,
  });
  if (mockMode()) {
    captured.push({
      to,
      subject,
      text,
      html,
      attachments: attachments.map((row) => ({ filename: row.filename, contentType: row.contentType, path: row.path })),
      messageId: info.messageId,
    });
  }
  return { messageId: info.messageId ?? null };
}

/** Test and dev helpers: messages "sent" in mock mode. */
export function capturedMails() {
  return [...captured];
}

export function clearCapturedMails() {
  captured.length = 0;
}
