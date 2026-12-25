import type { PostgresPublicPagesSettings } from "@/infra/db/public-pages-settings";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { noStoreHeaders } from "@/server/identity/http";
import { failureResponse, readRequest } from "@/server/settings/request";

/*
 * Epic 11: `POST /api/admin/settings/public-pages` opens the public pages or
 * closes them. The body is `{"enabled": true}` or `{"enabled": false}` and
 * nothing else; the answer carries what is stored now, and the page shows that.
 * The store re-checks the admin in the same transaction as the write.
 */
export function publicPagesSettingsHandlers(
  dependencies: () => {
    settings: PostgresPublicPagesSettings;
    origin: string;
  },
) {
  return {
    async save(request: Request): Promise<Response> {
      try {
        const { settings, origin } = dependencies();
        const { token, body } = await readRequest(request, origin, ["enabled"]);
        if (typeof body.enabled !== "boolean")
          throw new IdentityFailure("invalid_request");
        const enabled = await settings.save(token, body.enabled);
        return Response.json(
          { code: 0, message: "Public pages saved.", data: { enabled } },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, "public pages settings");
      }
    },
  };
}
