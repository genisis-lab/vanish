import type { Env } from "../../types"
import { badRequest, forward, readJson } from "../../lib/do"
import type { PushTestRequest } from "../../../shared/types"

// POST /api/push/test — send one test notification to the caller's own
// registration for the room, and report what the push service answered.
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const body = await readJson<PushTestRequest>(request)
  if (
    !body?.roomId ||
    !body?.accessProof ||
    !body?.participantId ||
    !body?.participantProof ||
    !body?.endpoint
  ) {
    return badRequest("missing push test fields")
  }
  return forward(env, body.roomId, "push-test", body)
}
