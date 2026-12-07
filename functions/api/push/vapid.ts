import type { Env } from "../../types"
import { forward, json } from "../../lib/do"
import { isValidRoomId } from "../../../shared/constants"
import type { PushConfigResponse } from "../../../shared/types"

// GET /api/push/vapid?room=<id> — hand the client the VAPID public key it needs
// to create a Web Push subscription. The key comes from the room worker, which
// signs every push, so a Pages copy of the key that drifted out of step can't
// leave devices subscribed to a key no push service will accept. The worker
// also says when it can't send pushes at all (keys missing or not a pair), so
// the app can tell the person instead of quietly never notifying them.
//
// Without a room id (older clients), or if the worker is too old to answer,
// this falls back to the Pages VAPID_PUBLIC_KEY variable as before.
export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const room = new URL(request.url).searchParams.get("room")
  if (room && isValidRoomId(room)) {
    try {
      const res = await forward(env, room, "push-config", {})
      if (res.ok) {
        const body = (await res.json()) as PushConfigResponse
        if (typeof body.publicKey === "string") return json(body)
      }
    } catch {
      /* fall back to the Pages copy below */
    }
  }
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() || ""
  return json({ publicKey } satisfies PushConfigResponse)
}
