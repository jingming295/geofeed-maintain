import { createPostgresPool } from "../src/infra/db/client";
import { readPostgresConfig } from "../src/infra/db/config";
import { readMailKeys } from "../src/infra/mail/crypto";
import { createSmtpSender, readSmtpConfig } from "../src/infra/mail/smtp";
import { MailOutbox } from "../src/infra/mail/outbox";

async function main() {
  const config = readPostgresConfig();
  const keys = readMailKeys();
  const smtp = readSmtpConfig();
  const limit = Number(process.env.IDENTITY_MAIL_BATCH_SIZE ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error();
  const pool = createPostgresPool(config);
  try {
    const worker = new MailOutbox(pool, keys, createSmtpSender(smtp));
    const result = await worker.run(limit);
    const states = await pool.query(
      "SELECT state,count(*)::int AS count FROM mail_outbox GROUP BY state ORDER BY state",
    );
    console.log(JSON.stringify({ ...result, states: states.rows }));
  } finally {
    await pool.end();
  }
}
main().catch(() => {
  console.error(
    "Identity mail worker failed. Check configuration, schema and connectivity; details suppressed.",
  );
  process.exitCode = 1;
});
