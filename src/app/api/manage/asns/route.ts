import { catalogHandlers } from "@/server/catalog/http";
import { catalogDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// New catalog path; the legacy /api/asn/* handlers stay on SQLite untouched.
const handlers = catalogHandlers(catalogDependencies);

export const GET = handlers.list;
export const POST = handlers.add;
