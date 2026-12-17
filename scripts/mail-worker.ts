import { createPostgresPool } from "../src/infra/db/client";
import { readPostgresConfig } from "../src/infra/db/config";
import { readMailKeys } from "../src/infra/mail/crypto";
import { runSiteMail } from "../src/infra/mail/outbox";

// One run of the mail queue. The gateway comes from the Settings page, so the
// environment holds only the database, the mail keys and the batch size. While
// the settings are missing or wrong the mail waits: the line then says which
// (`waiting`) and the run ends normally, because nothing here needs an operator
// to restart it.
async function main() {
  const config = readPostgresConfig();
  const keys = readMailKeys();
  const limit = Number(process.env.IDENTITY_MAIL_BATCH_SIZE ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error();
  const pool = createPostgresPool(config);
  try {
    const result = await runSiteMail(pool, keys, limit);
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
