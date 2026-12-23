import type { Pool } from "pg";
import { readSiteGateway, type GatewayGap } from "../db/email-settings";
import type { MailFailure } from "../../modules/settings/domain/email";
import { decryptMail, mailAAD, type MailKeys } from "./crypto";
import {
  createSmtpSender,
  SmtpFailure,
  type MailMessage,
  type MailSender,
  type SmtpConfig,
} from "./smtp";

type Claim = {
  id: string;
  token_id: string;
  key_id: string;
  ciphertext: string;
  fence: number;
  attempts: number;
};

/**
 * What one run did. `waiting` is there only when the queue could not move: the
 * email settings are missing or unreadable, or the gateway refuses everyone,
 * and then it names the class, never the gateway's words.
 */
export type MailRun = {
  processed: number;
  sent: number;
  waiting?: GatewayGap | MailFailure;
};

/**
 * One run of the mail worker through the gateway saved on the Settings page
 * (ticket 9), read now so a save needs no restart. Without usable settings the
 * queue waits: expired mail is still cleaned up, but nothing is claimed, so no
 * email loses a try.
 */
export async function runSiteMail(
  pool: Pool,
  keys: MailKeys,
  limit?: number,
  senderFor: (gateway: SmtpConfig) => MailSender = createSmtpSender,
): Promise<MailRun> {
  const site = await readSiteGateway(pool, keys);
  if ("gateway" in site)
    return new MailOutbox(pool, keys, senderFor(site.gateway)).run(limit);
  await new MailOutbox(pool, keys, () =>
    Promise.reject(new Error("No email settings")),
  ).sweep();
  return { processed: 0, sent: 0, waiting: site.waiting };
}

export class MailOutbox {
  constructor(
    private readonly pool: Pool,
    private readonly keys: MailKeys,
    private readonly sender: MailSender,
  ) {}

  async sweep(): Promise<void> {
    // This operation locks only outbox rows and never subsequently locks users or
    // tokens. Other identity mutations lock users -> tokens -> outbox.
    //
    // The recipient-status gates (`disabled`, soft-deleted) exist so an
    // actionable link is never delivered to an account that cannot use it. A
    // `mfa_reset_notice` is exempt from those two gates only: it carries no link
    // and no plaintext token, so it can never become authority, and the reset is
    // explicitly allowed to act on a disabled or soft-deleted target, which must
    // still be told. Every other gate (expiry, consumed, auth_version) applies
    // to it unchanged.
    await this.pool.query(`UPDATE mail_outbox m SET
      state=CASE WHEN m.expires_at<=clock_timestamp() THEN 'expired' WHEN m.attempts>=5 THEN 'failed' ELSE 'cancelled' END,
      ciphertext=NULL,finished_at=clock_timestamp(),lease_until=NULL,fence=m.fence+1,
      failure_code=CASE WHEN m.attempts>=5 THEN 'attempt_limit' ELSE NULL END
      WHERE m.state IN ('queued','running') AND (
        m.expires_at<=clock_timestamp() OR (m.attempts>=5 AND (m.state='queued' OR m.lease_until<=clock_timestamp())) OR
        EXISTS (SELECT 1 FROM identity_tokens t JOIN users u ON u.id=t.user_id WHERE t.id=m.token_id AND
          (t.consumed_at IS NOT NULL OR t.auth_version<>u.auth_version OR t.expires_at<=clock_timestamp() OR
            (t.purpose<>'mfa_reset_notice' AND (u.deleted_at IS NOT NULL OR u.status='disabled')))))`);
    await this.pool.query(
      "DELETE FROM identity_rate_counters WHERE expires_at<=clock_timestamp()",
    );
    // Retention (red-team E6-F3/F6): terminal rows keep no value once their
    // window has long passed, but nothing else ever removed them, so an
    // attacker's low-rate writes accumulated without bound. Every deletion is
    // batched and runs inside the worker's 30-second sweep, so the steady
    // state costs one cheap indexed statement per table per sweep and a burst
    // drains a few hundred rows at a time. Keep-times: sessions 30 days past
    // their own expiry, tokens 30 days past consumption or expiry, outbox 30
    // days past its terminal stamp, feed jobs 90 days past completion. Audit
    // events are deliberately never swept here. Challenges go before sessions
    // because they hold the sessions foreign key, and a token waits for its
    // mail: one marked long after its link expired outlives it by that long.
    await this.pool.query(
      `DELETE FROM mfa_challenges WHERE id IN (
         SELECT id FROM mfa_challenges
          WHERE expires_at <= clock_timestamp() - interval '30 days' LIMIT 500)`,
    );
    await this.pool.query(
      `DELETE FROM sessions WHERE id IN (
         SELECT id FROM sessions
          WHERE expires_at <= clock_timestamp() - interval '30 days' LIMIT 500)`,
    );
    await this.pool.query(
      `DELETE FROM mail_outbox WHERE id IN (
         SELECT id FROM mail_outbox
          WHERE state IN ('succeeded','failed','expired','cancelled')
            AND finished_at <= clock_timestamp() - interval '30 days' LIMIT 500)`,
    );
    await this.pool.query(
      `DELETE FROM identity_tokens WHERE id IN (
         SELECT t.id FROM identity_tokens t
          WHERE (t.consumed_at <= clock_timestamp() - interval '30 days'
             OR t.expires_at <= clock_timestamp() - interval '30 days')
            AND NOT EXISTS (SELECT 1 FROM mail_outbox m WHERE m.token_id = t.id)
          LIMIT 500)`,
    );
    await this.pool.query(
      `DELETE FROM feed_jobs WHERE id IN (
         SELECT id FROM feed_jobs
          WHERE state IN ('succeeded','failed')
            AND finished_at IS NOT NULL
            AND finished_at <= clock_timestamp() - interval '90 days' LIMIT 500)`,
    );
  }
  async claim(): Promise<Claim | null> {
    await this.sweep();
    // A single statement commits the claim before any network activity.
    const result = await this.pool.query<Claim>(`WITH candidate AS (
      SELECT id FROM mail_outbox WHERE expires_at>clock_timestamp() AND attempts<5
      AND ((state='queued' AND available_at<=clock_timestamp()) OR (state='running' AND lease_until<=clock_timestamp()))
      ORDER BY available_at,id FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE mail_outbox m SET state='running',attempts=m.attempts+1,fence=m.fence+1,
      lease_until=clock_timestamp()+interval '60 seconds'
      FROM candidate c WHERE m.id=c.id RETURNING m.*`);
    return result.rows[0] ?? null;
  }
  async deliver(claim: Claim): Promise<boolean> {
    return (await this.attempt(claim)) === true;
  }
  /**
   * Whether one claimed email went out, or the class of the gateway's failure
   * when no other email would fare better: that one then goes back into the
   * queue as it was, its try returned.
   */
  private async attempt(claim: Claim): Promise<boolean | MailFailure> {
    // Check immediately before SMTP. Concurrent consumption after this check can
    // still deliver an unusable link; delivery is at least once, never authority.
    // The reset notice is the one payload that is not a link, so the
    // recipient-status gates do not apply to it: a disabled or soft-deleted
    // account still needs to learn that its factors were reset. Expiry,
    // consumption, version and lease checks stay identical for every purpose.
    const valid = await this.pool.query(
      `SELECT m.id FROM mail_outbox m JOIN identity_tokens t ON t.id=m.token_id JOIN users u ON u.id=t.user_id
      WHERE m.id=$1 AND m.fence=$2 AND m.state='running' AND m.lease_until>clock_timestamp()
      AND m.expires_at>clock_timestamp() AND t.expires_at>clock_timestamp() AND t.consumed_at IS NULL
      AND t.auth_version=u.auth_version
      AND (t.purpose='mfa_reset_notice' OR (u.deleted_at IS NULL AND u.status<>'disabled'))`,
      [claim.id, claim.fence],
    );
    if (!valid.rowCount) {
      await this.sweep();
      return false;
    }
    let succeeded = false;
    try {
      const payload = decryptMail(
        this.keys,
        claim.key_id,
        mailAAD(claim.id, claim.token_id),
        claim.ciphertext,
      ) as Partial<MailMessage>;
      if (
        typeof payload.to !== "string" ||
        typeof payload.subject !== "string" ||
        typeof payload.text !== "string"
      )
        throw new Error("Invalid mail payload");
      await this.sender({
        to: payload.to,
        subject: payload.subject,
        text: payload.text,
        messageId: `<${claim.id}@geofeed-maintain>`,
      });
      succeeded = true;
    } catch (error) {
      /* Record a bounded code, never SMTP errors or bearer material. */
      if (error instanceof SmtpFailure && error.fault === "gateway") {
        await this.giveBack(claim);
        return error.kind;
      }
    }
    const result = await this.pool.query(
      `UPDATE mail_outbox SET
      state=CASE WHEN expires_at<=clock_timestamp() THEN 'expired' WHEN $3 THEN 'succeeded' WHEN attempts>=5 THEN 'failed' ELSE 'queued' END,
      ciphertext=CASE WHEN $3 OR attempts>=5 OR expires_at<=clock_timestamp() THEN NULL ELSE ciphertext END,
      finished_at=CASE WHEN $3 OR attempts>=5 OR expires_at<=clock_timestamp() THEN clock_timestamp() ELSE NULL END,
      failure_code=CASE WHEN $3 THEN NULL ELSE 'delivery_failed' END,lease_until=NULL,
      available_at=clock_timestamp()+make_interval(secs=>least(900,30*power(2,attempts-1)::int))
      WHERE id=$1 AND fence=$2 AND state='running' AND lease_until>clock_timestamp()`,
      [claim.id, claim.fence, succeeded],
    );
    return result.rowCount === 1 && succeeded;
  }
  // Undoes the claim: the try it took is returned, and the email joins the back
  // of the queue, so one the gateway dislikes cannot hold up the rest. Its
  // expiry stands; like every completion, it counts only while the lease does.
  private async giveBack(claim: Claim): Promise<void> {
    await this.pool.query(
      `UPDATE mail_outbox SET
      state=CASE WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE 'queued' END,
      ciphertext=CASE WHEN expires_at<=clock_timestamp() THEN NULL ELSE ciphertext END,
      finished_at=CASE WHEN expires_at<=clock_timestamp() THEN clock_timestamp() ELSE NULL END,
      attempts=attempts-1,lease_until=NULL,available_at=clock_timestamp()
      WHERE id=$1 AND fence=$2 AND state='running' AND lease_until>clock_timestamp()`,
      [claim.id, claim.fence],
    );
  }
  /**
   * Sends up to `limit` emails. One failed contact with the gateway ends the
   * run: the rest would fail the same way, and the next run, 30 seconds later,
   * tries again. The email it was trying is not counted as processed.
   */
  async run(limit = 20): Promise<MailRun> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new Error("Mail batch must be 1..100");
    let processed = 0,
      sent = 0;
    for (; processed < limit; processed++) {
      const claim = await this.claim();
      if (!claim) break;
      const outcome = await this.attempt(claim);
      if (typeof outcome === "string")
        return { processed, sent, waiting: outcome };
      if (outcome) sent++;
    }
    return { processed, sent };
  }
}
