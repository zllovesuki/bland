import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { eq } from "drizzle-orm";
import { errors, jwtVerify } from "jose";

import type { AppContext } from "@/worker/app-context";
import { users } from "@/worker/db/d1/schema";
import { requireAuth } from "@/worker/middleware/auth";
import { rateLimit } from "@/worker/middleware/rate-limit";
import { createAccessToken, clearRefreshCookie, toUserResponse, getJwtSecret, REFRESH_COOKIE } from "@/worker/lib/auth";
import { parseBody } from "@/worker/lib/validate";
import { createLogger } from "@/worker/lib/logger";
import { JWT_ALGORITHM } from "@/worker/lib/constants";
import { UpdateProfileRequest } from "@/shared/types";

const auth = new Hono<AppContext>();
const log = createLogger("auth");

// POST /auth/refresh
auth.post("/auth/refresh", rateLimit("RL_AUTH"), async (c) => {
  const refreshToken = getCookie(c, REFRESH_COOKIE);
  log.debug("refresh_attempt");

  if (!refreshToken) {
    log.info("refresh_failed", { reason: "no_token" });
    return c.json({ error: "unauthorized", message: "No refresh token" }, 401);
  }

  let userId: string;
  try {
    const { payload } = await jwtVerify(refreshToken, getJwtSecret(c.env), {
      algorithms: [JWT_ALGORITHM],
    });

    if (typeof payload.sub !== "string" || !payload.sub || payload.type !== "refresh") {
      log.info("refresh_failed", { reason: "invalid_token" });
      return c.json({ error: "unauthorized", message: "Invalid refresh token" }, 401);
    }
    userId = payload.sub;
  } catch (err) {
    if (!(err instanceof errors.JOSEError)) throw err;
    log.info("refresh_failed", { reason: "expired_or_invalid" });
    clearRefreshCookie(c);
    return c.json({ error: "unauthorized", message: "Invalid or expired refresh token" }, 401);
  }

  const db = c.get("db");
  const user = await db.select().from(users).where(eq(users.id, userId)).get();
  if (!user) {
    log.info("refresh_failed", { reason: "user_not_found" });
    clearRefreshCookie(c);
    return c.json({ error: "unauthorized", message: "User not found" }, 401);
  }

  const accessToken = await createAccessToken(user.id, c.env);
  log.info("refresh_success", { userId: user.id });
  return c.json({ user: toUserResponse(user), accessToken });
});

// POST /auth/logout
auth.post("/auth/logout", rateLimit("RL_API"), (c) => {
  log.debug("logout");
  clearRefreshCookie(c);
  return c.json({ ok: true });
});

// GET /auth/me
auth.get("/auth/me", requireAuth, rateLimit("RL_API"), async (c) => {
  const user = c.get("user")!;
  return c.json({ user: toUserResponse(user) });
});

// PATCH /auth/me - Update profile
auth.patch("/auth/me", requireAuth, rateLimit("RL_API"), async (c) => {
  const user = c.get("user")!;
  const db = c.get("db");

  const data = await parseBody(c, UpdateProfileRequest);
  if (data instanceof Response) return data;

  const updates: Record<string, string | null> = { updated_at: new Date().toISOString() };
  if (data.name !== undefined) updates.name = data.name;
  if (data.avatar_url !== undefined) updates.avatar_url = data.avatar_url;

  await db.update(users).set(updates).where(eq(users.id, user.id));
  const updated = await db.select().from(users).where(eq(users.id, user.id)).get();

  return c.json({ user: toUserResponse(updated!) });
});

export { auth };
