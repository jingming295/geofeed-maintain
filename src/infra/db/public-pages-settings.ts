import type { PostgresIdentityStore } from "./identity-store";
import type { Queryable } from "./rate-limit";

/** The audit row of one switch: `{after: "on" | "off"}`. */
export const publicPagesAuditAction = "set_public_pages";

/** Whether the public pages are open to everyone. No row yet is off. */
export async function readPublicPages(q: Queryable): Promise<boolean> {
  const { rows } = await q.query<{ enabled: boolean }>(
    "SELECT enabled FROM public_pages_settings WHERE key = 'global'",
  );
  return rows[0]?.enabled ?? false;
}

/*
 * Epic 11: the switch behind the public pages, read and set by a platform admin
 * on `/admin/settings`. A save says what the switch should be, never "the other
 * way round", so a repeated click does no harm; when two admins save at once,
 * the later commit is what stands, and each leaves an audit row.
 */
export class PostgresPublicPagesSettings {
  constructor(private readonly store: PostgresIdentityStore) {}

  read(token: string): Promise<boolean> {
    return this.store.authorizedRead(token, { administrative: true }, (tx) =>
      readPublicPages(tx),
    );
  }

  /** Answers what is stored now. */
  save(token: string, enabled: boolean): Promise<boolean> {
    const audit = {
      action: publicPagesAuditAction,
      metadata: { after: enabled ? "on" : "off" },
    };
    return this.store.authorizedWrite(
      token,
      { administrative: true, audit },
      async (tx) => {
        const { rows } = await tx.query<{ enabled: boolean }>(
          `INSERT INTO public_pages_settings (key, enabled) VALUES ('global', $1)
           ON CONFLICT (key) DO UPDATE SET enabled = excluded.enabled
           RETURNING enabled`,
          [enabled],
        );
        return rows[0].enabled;
      },
    );
  }
}
