import "server-only";
import { cookies } from "next/headers";
import { identityCookieName } from "@/server/identity/http";
import {
  catalogDependencies,
  dictionaryDependencies,
  locationDependencies,
} from "@/server/identity/runtime";
import { IdentityFailure } from "@/modules/identity/domain/policy";
import type { DictionaryState } from "@/modules/catalog/ports/dictionary";

/*
 * What a page reads on the server so that it arrives whole, instead of rendering
 * empty and being rewritten by its own fetches a moment later. The same owner-
 * scoped reads as the API, each re-checking the session in its own transaction.
 * A failed read is `null`: the page's client then fetches, and reports the
 * failure the way it always has.
 */

export async function loadLocationPage() {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  try {
    const { locations } = locationDependencies();
    const [countries, cities, zipcodes, usage] = await Promise.all([
      locations.countries(),
      locations.listCities(token),
      locations.listZipcodes(token, { cityId: null }),
      locations.usage(token),
    ]);
    return { countries, cities, zipcodes, usage };
  } catch {
    return null;
  }
}

export async function loadAsnList() {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  try {
    return await catalogDependencies().asns.list(token);
  } catch {
    return null;
  }
}

/**
 * Which iso-codes release the dictionary follows (epic 10, story 1), for the
 * page header. Unlike the reads above, an identity refusal is the page's to
 * answer (sign in again, or the 404 a non-admin gets), so only that one
 * propagates; any other failure is `null` and the header says it could not
 * read the version.
 */
export async function loadDictionaryState(): Promise<DictionaryState | null> {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  try {
    return await dictionaryDependencies().dictionary.state(token);
  } catch (error) {
    if (error instanceof IdentityFailure) throw error;
    return null;
  }
}
