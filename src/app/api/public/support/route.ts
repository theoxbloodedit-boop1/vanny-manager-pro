import { handleApi } from "@/server/http";
import { getPublicSupportInfo } from "@/server/password-recovery";

/** Public: VANNY WhatsApp number + whether self-serve email reset works. */
export const dynamic = "force-dynamic";
export const GET = handleApi(async () => getPublicSupportInfo());
