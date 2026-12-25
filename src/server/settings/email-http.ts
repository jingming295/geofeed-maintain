import {
  EmailSettingsRefusal,
  type PostgresEmailSettings,
} from "@/infra/db/email-settings";
import { RateLimitFailure } from "@/infra/db/rate-limit";
import type { EmailSettingsInput } from "@/modules/settings/domain/email";
import { noStoreHeaders } from "@/server/identity/http";
import {
  rateLimitedResponse,
  requestClient,
  type RateLimitLogContext,
  type SourceConfig,
} from "@/server/identity/password-http";
import {
  failureResponse as settingsFailureResponse,
  readRequest,
} from "@/server/settings/request";

const settingsFields = [
  "host",
  "port",
  "mode",
  "username",
  "password",
  "from",
] as const;

// A refused field travels by name and reason, and the page has the sentence for
// it; the rest is answered as every settings section answers it.
function failureResponse(
  error: unknown,
  limited: RateLimitLogContext,
): Response {
  if (error instanceof EmailSettingsRefusal)
    return Response.json(
      {
        code: "invalid_request",
        message: "Check the email settings.",
        ...error.problem,
        ...(error.savedHost ? { savedHost: error.savedHost } : {}),
      },
      { status: 400, headers: noStoreHeaders },
    );
  if (error instanceof RateLimitFailure)
    return rateLimitedResponse(error, limited);
  return settingsFailureResponse(error, "email settings");
}

const settingsInput = (body: Record<string, unknown>): EmailSettingsInput => ({
  host: body.host,
  port: body.port,
  mode: body.mode,
  username: body.username,
  password: body.password,
  from: body.from,
});

/*
 * Ticket 9: `POST /api/admin/settings/email` saves the site's email settings,
 * `POST .../email/test` sends one email through the values it carries. Both
 * keep the identity routes' protections, and the store re-checks the admin
 * capability and every value itself. The password goes in and never comes out:
 * no answer, log line or audit row carries it. Dependency injection is
 * server-side composition, never request input.
 */
export function emailSettingsHandlers(
  dependencies: () => {
    settings: PostgresEmailSettings;
    origin: string;
    /** Read only by a save, whose limit counts where the try came from. */
    source: () => SourceConfig;
    logRateLimit?: (line: string) => void;
  },
) {
  return {
    async save(request: Request): Promise<Response> {
      const limited: RateLimitLogContext = { action: "email-settings" };
      try {
        const { settings, origin, source, logRateLimit } = dependencies();
        limited.log = logRateLimit;
        const { token, body } = await readRequest(request, origin, [
          ...settingsFields,
          "currentPassword",
        ]);
        const client = requestClient(request, source());
        limited.source = client.value;
        limited.perClient = client.perClient;
        const saved = await settings.save(
          token,
          { ...settingsInput(body), currentPassword: body.currentPassword },
          client,
        );
        return Response.json(
          {
            code: 0,
            message: "Email settings saved.",
            data: { settings: saved },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, limited);
      }
    },
    async test(request: Request): Promise<Response> {
      const limited: RateLimitLogContext = { action: "email-test" };
      try {
        const { settings, origin, logRateLimit } = dependencies();
        limited.log = logRateLimit;
        const { token, body } = await readRequest(request, origin, [
          ...settingsFields,
          "to",
        ]);
        const result = await settings.test(token, {
          ...settingsInput(body),
          to: body.to,
        });
        return Response.json(
          { code: 0, message: "Test finished.", data: { result } },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, limited);
      }
    },
  };
}
