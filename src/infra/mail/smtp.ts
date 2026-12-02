import nodemailer from "nodemailer";
import type { ConnectionOptions } from "node:tls";
import { PostgresConfigError } from "../db/config";
import { normalizeEmail } from "../../modules/identity/application/password";

export type MailMessage = {
  to: string;
  subject: string;
  text: string;
  messageId: string;
};
export type MailSender = (message: MailMessage) => Promise<void>;
export type SmtpConfig = {
  host: string;
  port: number;
  mode: "tls" | "starttls";
  user: string;
  password: string;
  from: string;
};
export function readSmtpConfig(
  env: Record<string, string | undefined> = process.env,
): SmtpConfig {
  const host = env.IDENTITY_SMTP_HOST ?? "";
  const mode = env.IDENTITY_SMTP_MODE;
  const port = Number(env.IDENTITY_SMTP_PORT || (mode === "tls" ? 465 : 587));
  const user = env.IDENTITY_SMTP_USER ?? "",
    password = env.IDENTITY_SMTP_PASSWORD ?? "";
  let from: string;
  try {
    from = normalizeEmail(env.IDENTITY_SMTP_FROM);
  } catch {
    throw new PostgresConfigError(
      "IDENTITY_SMTP_FROM must be an email address.",
    );
  }
  if (
    !host ||
    /[\s/]/.test(host) ||
    !["tls", "starttls"].includes(mode ?? "") ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    (mode === "starttls" && port === 465) ||
    (mode === "tls" && port === 587) ||
    !user ||
    !password
  )
    throw new PostgresConfigError(
      "IDENTITY_SMTP_HOST, MODE (tls/starttls), compatible PORT, USER and PASSWORD are required.",
    );
  return { host, port, mode: mode as SmtpConfig["mode"], user, password, from };
}
// Optional CA is for an explicitly trusted private CA/test fixture; verification
// can never be disabled. SMTP protocol errors and message contents are not logged.
export function createSmtpSender(
  config: SmtpConfig,
  ca?: ConnectionOptions["ca"],
): MailSender {
  return async (message) => {
    const transport = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.mode === "tls",
      requireTLS: true,
      opportunisticTLS: false,
      ignoreTLS: false,
      auth: { user: config.user, pass: config.password },
      tls: {
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
        ...(ca ? { ca } : {}),
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 10000,
      dnsTimeout: 5000,
      logger: false,
      debug: false,
      pool: true,
      maxConnections: 1,
      maxMessages: 1,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        transport.sendMail({ from: config.from, ...message }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            transport.close();
            reject(new Error("SMTP deadline exceeded"));
          }, 30000);
        }),
      ]);
      if (result.rejected.length || result.accepted.length !== 1)
        throw new Error("SMTP delivery rejected");
    } finally {
      clearTimeout(timer);
      transport.close();
    }
  };
}
