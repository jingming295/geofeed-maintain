import type { PostgresAdmin } from "@/infra/db/admin";
import { CatalogFailure } from "@/modules/catalog/domain/user-asn";
import { locationInvalidMessage } from "@/modules/catalog/messages";
import {
  parseUserListQuery,
  parseTargetUserId,
} from "@/modules/catalog/domain/admin";
import { parseAsnId, parsePrefixId } from "@/modules/catalog/domain/prefix";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import { cookieToken, noStoreHeaders } from "@/server/identity/http";
import { boundedJson } from "@/server/identity/password-http";
import { failureResponse, originMessage } from "./http";

// One 404 sentence covers every miss on this surface — the target user, the ASN
// record, the prefix, or one of the target's dictionary entries — so no response
// can be told apart from another by its copy.
const adminNotFound =
  "This user, ASN record, prefix or location entry is not available.";

const directoryMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request:
    "Check the query: limit, after and search must be well formed.",
  not_found: adminNotFound,
};

const resourceMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request: "The user id in the path is not well formed.",
  not_found: adminNotFound,
};

const locationMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request: locationInvalidMessage,
  not_found: adminNotFound,
};

// A reset can only miss on the target user; the body copy never repeats the
// operator's reason or verification note. One 400 sentence covers both inputs of
// this request — the path id and the two notes — so neither failure is described
// as the other.
const mfaResetMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request:
    "Check the request: the user id in the path must be a well formed id, and the reason and verification note must each be 1 to 500 characters.",
  not_found: adminNotFound,
};

// Disable takes the target from the path and the actor from the session, so the
// only body failure is "it was not empty"; the 404 is the one shared miss.
const disableMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request:
    "Check the request: the user id in the path must be a well formed id and the body must be an empty object.",
  not_found: adminNotFound,
};

// Enable takes the same path id and the same empty body as disable, so this
// table only covers those two shape failures. The store's "not currently
// disabled" refusal is an `IdentityFailure`, not a `CatalogFailure`, and answers
// through the identity code path instead.
const enableMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request:
    "Check the request: the user id in the path must be a well formed id and the body must be an empty object.",
  not_found: adminNotFound,
};

// The account delete takes the same path id and the same empty body as disable
// and enable, so this table covers the same two shape failures. "Already deleted"
// and "no such account" are the same 404, which is what makes a repeat harmless.
const deleteMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request:
    "Check the request: the user id in the path must be a well formed id and the body must be an empty object.",
  not_found: adminNotFound,
};

// The record delete adds the record id to that path; one 400 sentence covers both
// ids and the empty body so neither failure is described as the other.
const asnDeleteMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request:
    "Check the request: the user and record ids in the path must be well formed ids and the body must be an empty object.",
  not_found: adminNotFound,
};

// Block and unblock take the same two ids and the same empty body as the record
// delete. Their 400 also covers the guarded update's miss — the record is unknown,
// belongs to another account, is soft-deleted or is already in the requested
// state — because none of those wrote anything and a repeat is a client error,
// not a takedown that silently did nothing.
const asnBlockMessages: Partial<Record<CatalogFailure["code"], string>> = {
  invalid_request:
    "Check the request: the user and record ids in the path must be well formed ids, the body must be an empty object, and the record must be live and not already in that state.",
  not_found: adminNotFound,
};

// Dependency injection is server-side composition, never request input. Reads
// carry no origin requirement — the cookie is the only identity source — while
// the write keeps the catalog ordering of exact Origin, then cookie, then body.
export function adminHandlers(
  dependencies: () => { admin: PostgresAdmin; origin: string },
) {
  return {
    async users(request: Request): Promise<Response> {
      try {
        const { admin } = dependencies();
        // Cookie presence precedes query parsing so an anonymous caller gets 401
        // without a validation oracle; the token itself is checked inside the
        // authorized transaction.
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const query = parseUserListQuery(new URL(request.url));
        const page = await admin.listUsers(token, query);
        return Response.json(
          { code: 0, message: "Users", data: page },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, directoryMessages);
      }
    },
    async resources(request: Request, userIdParam: string): Promise<Response> {
      try {
        const { admin } = dependencies();
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const targetUserId = parseTargetUserId(userIdParam);
        const resources = await admin.resources(token, targetUserId);
        return Response.json(
          { code: 0, message: "User resources", data: resources },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, resourceMessages);
      }
    },
    // Whole-location replacement on one of the target's prefixes. The body is
    // the complete desired location, so an empty object clears it; the target
    // comes only from the path and the actor only from the session.
    async setLocation(
      request: Request,
      userIdParam: string,
      prefixIdParam: string,
    ): Promise<Response> {
      try {
        const { admin, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const targetUserId = parseTargetUserId(userIdParam);
        const prefixId = parsePrefixId(prefixIdParam);
        const prefix = await admin.setPrefixLocation(
          token,
          targetUserId,
          prefixId,
          body,
        );
        return Response.json(
          { code: 0, message: "Prefix location saved.", data: { prefix } },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, locationMessages);
      }
    },
    // Administrator MFA reset (FR37). Origin, then cookie, then body, exactly
    // like the annotation write: no caller gets a validation oracle before
    // authentication. Nothing about the account's state, role or email is
    // accepted from the request — only the target id in the path.
    async resetMfa(request: Request, userIdParam: string): Promise<Response> {
      try {
        const { admin, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const targetUserId = parseTargetUserId(userIdParam);
        await admin.resetMfa(token, targetUserId, body);
        return Response.json(
          {
            code: 0,
            message:
              "Two-step verification reset. The account was signed out everywhere and a notice was queued.",
            data: { userId: targetUserId },
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, mfaResetMessages);
      }
    },
    // Administrator disable (FR20/FR32). Same ordering as the reset write:
    // Origin, then cookie, then body. Nothing about the account is accepted from
    // the request — only the target id in the path and an empty body — and the
    // action itself is the store's single disable mutation, audited with the actor.
    async disable(request: Request, userIdParam: string): Promise<Response> {
      try {
        const { admin, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const targetUserId = parseTargetUserId(userIdParam);
        const result = await admin.disable(token, targetUserId, body);
        return Response.json(
          {
            code: 0,
            message:
              "Account disabled and audited. Every session was revoked and its public feeds are no longer served.",
            data: result,
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, disableMessages);
      }
    },
    // Administrator re-enable (FR20/FR32), the mirror of disable: Origin, then
    // cookie, then the empty body. Nothing about the account is accepted from the
    // request, the state written is decided by the stored row, and the action
    // restores the published version the disable took down without regenerating
    // anything and without issuing a session.
    async enable(request: Request, userIdParam: string): Promise<Response> {
      try {
        const { admin, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const targetUserId = parseTargetUserId(userIdParam);
        const result = await admin.enable(token, targetUserId, body);
        return Response.json(
          {
            code: 0,
            message:
              "Account re-enabled and audited. The version it had published is served again; nothing was regenerated.",
            data: result,
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, enableMessages);
      }
    },
    // Administrator soft delete of a whole account (FR33). Same ordering as the
    // two state actions: Origin, then cookie, then the empty body. The action
    // only adds an audited state change, which is why it is a POST and not a
    // DELETE: the clean-up of stale accounts erases the account 30 days later.
    // A repeat answers 404 instead of pretending the second call deleted
    // anything.
    async deleteAccount(
      request: Request,
      userIdParam: string,
    ): Promise<Response> {
      try {
        const { admin, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const targetUserId = parseTargetUserId(userIdParam);
        const result = await admin.deleteAccount(token, targetUserId, body);
        return Response.json(
          {
            code: 0,
            message:
              "Account deleted. Its public links and AS number addresses no longer work, and every session was signed out. After 30 days the account and everything in it is erased; it cannot be restored.",
            data: result,
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, deleteMessages);
      }
    },
    // Administrator soft delete of one ASN record (FR33). Same ordering, one more
    // id in the path. Only that record's `deleted_at` moves: the same number under
    // another account keeps serving and the record's prefixes, versions and files
    // are untouched, so a later restore story has everything it needs.
    async deleteAsn(
      request: Request,
      userIdParam: string,
      asnIdParam: string,
    ): Promise<Response> {
      try {
        const { admin, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const targetUserId = parseTargetUserId(userIdParam);
        const asnId = parseAsnId(asnIdParam);
        const result = await admin.deleteAsn(token, targetUserId, asnId, body);
        return Response.json(
          {
            code: 0,
            message:
              "ASN record deleted (soft delete) and audited. Its public link now answers 404; the record, its prefixes, versions, files and annotations were kept.",
            data: result,
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, asnDeleteMessages);
      }
    },
    // Administrator independent takedown of one record (FR20). Same ordering as
    // the record delete, one more action name: Origin, then cookie, then the
    // empty body. Nothing but `moderation_block`, the record's revision and its
    // update time moves — no version, no pointer, no file — so both public
    // address shapes answer the shared 404 on the next request and lifting the
    // block serves what the pointer already held.
    async blockAsn(
      request: Request,
      userIdParam: string,
      asnIdParam: string,
    ): Promise<Response> {
      try {
        const { admin, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const targetUserId = parseTargetUserId(userIdParam);
        const asnId = parseAsnId(asnIdParam);
        const result = await admin.setAsnBlock(
          token,
          targetUserId,
          asnId,
          true,
          body,
        );
        return Response.json(
          {
            code: 0,
            message:
              "ASN record blocked and audited. Its f_ link answers 404 from the next request; the AS number address follows only when no other active account still manages that number. The pointer, every version, every file and every annotation were kept, so lifting the block serves the version the pointer already held.",
            data: result,
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, asnBlockMessages);
      }
    },
    // Administrator lifting of that takedown. The mirror of block: same path,
    // same empty body, one audit action. It publishes nothing of its own — the
    // pointer never moved, so the pre-block version is served again — and a
    // record that never published keeps answering 404.
    async unblockAsn(
      request: Request,
      userIdParam: string,
      asnIdParam: string,
    ): Promise<Response> {
      try {
        const { admin, origin } = dependencies();
        if (request.headers.get("origin") !== origin)
          return Response.json(originMessage, {
            status: 403,
            headers: noStoreHeaders,
          });
        const token = cookieToken(request);
        if (!token) throw new IdentityFailure("unauthenticated");
        const body = await boundedJson(request);
        const targetUserId = parseTargetUserId(userIdParam);
        const asnId = parseAsnId(asnIdParam);
        const result = await admin.setAsnBlock(
          token,
          targetUserId,
          asnId,
          false,
          body,
        );
        return Response.json(
          {
            code: 0,
            message:
              "ASN record unblocked and audited. Nothing was published: the f_ link serves the version the pointer already held again, and a record that never published keeps answering 404 there. The AS number address never reads the pointer — it keeps its own pre-existing behaviour and serves its file whenever the number still has an active owner.",
            data: result,
          },
          { headers: noStoreHeaders },
        );
      } catch (error) {
        return failureResponse(error, asnBlockMessages);
      }
    },
  };
}
