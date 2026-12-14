import { OIDC_RETURN_MARKER, SESSION_HINT_COOKIE } from "@/shared/auth";

export type SessionBootstrapStrategy = "skip" | "background" | "block";

export function hasSessionRefreshHint(cookieHeader = typeof document === "undefined" ? "" : document.cookie): boolean {
  return cookieHeader.split(";").some((pair) => {
    const [name, value] = pair.trim().split("=");
    return name === SESSION_HINT_COOKIE && value === "1";
  });
}

export function isLoginOrSharePath(pathname: string): boolean {
  return pathname === "/login" || pathname === "/login/" || pathname.startsWith("/s/");
}

export function hasOidcMarker(search = globalThis.location?.search): boolean {
  return new URLSearchParams(search).has(OIDC_RETURN_MARKER, "1");
}

export function stripOidcMarker(): void {
  if (typeof window === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  if (!params.has(OIDC_RETURN_MARKER, "1")) return;
  params.delete(OIDC_RETURN_MARKER);
  const next = params.toString();
  const url = `${window.location.pathname}${next ? `?${next}` : ""}${window.location.hash}`;
  window.history.replaceState(window.history.state, "", url);
}

export interface PostOidcBootstrapDeps {
  refreshSession: () => Promise<{ ok: boolean }>;
  clearAuth: () => void;
  navigate: (url: string) => void;
}

// A failed callback refresh leaves the cached identity unverified.
export async function performBootstrapRefresh(
  postOidcReturn: boolean,
  deps: PostOidcBootstrapDeps,
): Promise<"continue" | "redirected"> {
  const result = await deps.refreshSession();
  if (postOidcReturn && !result.ok) {
    deps.clearAuth();
    stripOidcMarker();
    deps.navigate("/login?error=oidc_post_callback_refresh_failed");
    return "redirected";
  }
  stripOidcMarker();
  return "continue";
}

export function getSessionBootstrapStrategy(
  pathname: string,
  hasStoredUser: boolean,
  cookieHeader?: string,
  search?: string,
): SessionBootstrapStrategy {
  // The callback can switch accounts. Confirm the new identity before hydrating local data.
  if (hasOidcMarker(search)) return "block";
  if (hasStoredUser) return "background";
  if (!hasSessionRefreshHint(cookieHeader)) return "skip";
  return pathname === "/" || isLoginOrSharePath(pathname) ? "background" : "block";
}
