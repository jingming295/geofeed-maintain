import type { Readable } from "node:stream";
import type { ConnectionOptions } from "node:tls";
import nodemailer, { type NodemailerError } from "nodemailer";
import { PostgresConfigError } from "../db/config";
import { normalizeEmail } from "../../modules/identity/application/password";
import type { MailFailure } from "../../modules/settings/domain/email";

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
/**
 * Why one email did not go out: the class the site has words for, and whose
 * fault it is. `gateway` means the next email would fail the same way (its
 * address, encryption, login or sender, or it refuses everyone right now);
 * `mail` means only this one did. The gateway's own words and the settings are
 * left out on purpose: whatever this error reaches may be logged.
 */
export class SmtpFailure extends Error {
  constructor(
    readonly kind: MailFailure,
    readonly fault: "gateway" | "mail",
  ) {
    super(`SMTP delivery failed (${kind})`);
    this.name = "SmtpFailure";
  }
}

// What a socket reports when there is no connection. Its other errors come from
// the TLS layer: a certificate, a protocol version, a port that does not speak it.
const networkCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EHOSTDOWN",
  "ENETDOWN",
  "ETIMEDOUT",
  "EPIPE",
  "EADDRNOTAVAIL",
]);

// Whether a gateway's answer names this address, not a longer one around it.
const names = (answer: string, address: string) =>
  new RegExp(
    `(?<![\\w.+-])${address.replace(/[^a-z0-9@]/g, "\\$&")}(?![\\w-]|\\.\\w)`,
    "i",
  ).test(answer);

/**
 * The class of what nodemailer threw. A lost connection looks the same to it
 * before and after the content went out, so `contentRead` says which it was:
 * only a failure before the content was read proves that nothing was sent.
 */
function smtpFailure(
  error: Partial<NodemailerError>,
  { from, to, contentRead }: { from: string; to: string; contentRead: boolean },
): SmtpFailure {
  const { code, command, response = "", responseCode = 0 } = error;
  const refused = responseCode >= 400;
  if (code === "EAUTH") return new SmtpFailure("login", "gateway");
  // Postfix and others answer their sender check when the recipient is named,
  // some services only after the content: the address they name is what tells.
  if (refused && names(response, from) && !names(response, to))
    return new SmtpFailure("sender", "gateway");
  if (code === "EENVELOPE" && command === "MAIL FROM")
    return new SmtpFailure("sender", "gateway");
  if (code === "EENVELOPE" && command === "RCPT TO")
    return new SmtpFailure("recipient", "mail");
  // An address nodemailer cannot read as one is refused before the gateway is
  // contacted, and only refused recipients are listed: no list, the sender.
  if (code === "EENVELOPE" && command === "API")
    return error.rejected?.length
      ? new SmtpFailure("recipient", "mail")
      : new SmtpFailure("sender", "gateway");
  if (contentRead)
    // An answer is an answer; silence may mean that it arrived.
    return new SmtpFailure(refused ? "rejected" : "unknown", "mail");
  if (
    code === "ETLS" ||
    error.timeoutType === "UPGRADE_TIMEOUT" ||
    (code === "ESOCKET" && !networkCodes.has(error.originalCode ?? ""))
  )
    return new SmtpFailure("encryption", "gateway");
  switch (code) {
    case "ECONNECTION":
    case "EPROTOCOL":
      // It answered and turned the connection away, or it is no mail server.
      return new SmtpFailure(refused ? "rejected" : "unreachable", "gateway");
    case "EDNS":
    case "ESOCKET":
    case "ETIMEDOUT":
    case "EABORT":
      return new SmtpFailure("unreachable", "gateway");
    default:
      return new SmtpFailure("rejected", "mail");
  }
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
      // Log in even where the gateway does not offer to: never send without.
      forceAuth: true,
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
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    // The content as the connection will read it, once it starts to send.
    let content: Readable | undefined;
    transport.use("stream", (mail, done) => {
      mail.message.processFunc((input) => (content = input));
      done();
    });
    try {
      const result = await transport.sendMail({
        from: config.from,
        ...message,
        signal: AbortSignal.timeout(30000),
      });
      if (result.rejected.length || result.accepted.length !== 1)
        throw new Error("SMTP delivery rejected");
    } catch (error) {
      throw smtpFailure((error ?? {}) as Partial<NodemailerError>, {
        from: config.from,
        to: message.to,
        contentRead: content?.readableDidRead ?? false,
      });
    } finally {
      transport.close();
    }
  };
}
