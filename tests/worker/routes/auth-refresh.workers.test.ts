import { env } from "cloudflare:workers";
import { SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SESSION_HINT_COOKIE } from "@/shared/auth";
import { REFRESH_COOKIE } from "@/worker/lib/auth";
import { refreshCookieFor } from "@tests/worker/helpers/auth";
import { resetD1Tables } from "@tests/worker/helpers/db";
import { apiRequest, PROD_ORIGIN } from "@tests/worker/helpers/request";
import { seedUser } from "@tests/worker/helpers/seeds";

describe("POST /auth/refresh", () => {
  beforeEach(resetD1Tables);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["invalid token", "missing user"])("rejects refresh and clears both cookies on %s", async (reason) => {
    const cookie = reason === "invalid token" ? `${REFRESH_COOKIE}=invalid` : await refreshCookieFor("missing");
    const res = await apiRequest("/api/v1/auth/refresh", { method: "POST", cookie, origin: PROD_ORIGIN });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "unauthorized" });
    expect(res.headers.get("set-cookie")).toContain(`${REFRESH_COOKIE}=; Max-Age=0`);
    expect(res.headers.get("set-cookie")).toContain(`${SESSION_HINT_COOKIE}=; Max-Age=0`);
  });

  it.each(["user lookup", "access token signing"])("preserves cookies when %s fails", async (step) => {
    const user = await seedUser();
    const cookie = await refreshCookieFor(user.id);
    if (step === "user lookup") {
      const session = env.DB.withSession("first-primary");
      vi.spyOn(env.DB, "withSession").mockReturnValueOnce(session);
      vi.spyOn(session, "prepare").mockImplementationOnce(() => {
        throw new Error("D1 unavailable");
      });
    } else {
      vi.spyOn(SignJWT.prototype, "sign").mockRejectedValueOnce(new Error("Signing unavailable"));
    }

    const res = await apiRequest("/api/v1/auth/refresh", { method: "POST", cookie });

    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: "internal_error" });
    expect(res.headers.has("set-cookie")).toBe(false);
  });
});
