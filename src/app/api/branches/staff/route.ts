import { handleApi, readJson } from "@/server/http";
import { setAssignmentStatus, staffDirectory, upsertAssignment } from "@/server/branch-staff";

/** GET /api/branches/staff — people × branches × assignments (Owner / Admin). */
export const GET = handleApi(async (req) => staffDirectory(req.headers));

/** POST /api/branches/staff — create / change an assignment. Body: { userId, branchId, role, jobTitle?, grants?, denies? }. */
export const POST = handleApi(async (req) => upsertAssignment(req.headers, await readJson(req)));

/** PATCH /api/branches/staff — suspend / reactivate. Body: { userId, branchId, status, reason? }. */
export const PATCH = handleApi(async (req) => setAssignmentStatus(req.headers, await readJson(req)));
