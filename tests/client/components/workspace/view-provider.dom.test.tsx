import "fake-indexeddb/auto";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceViewProvider } from "@/client/components/workspace/view-provider";
import { useWorkspaceView, type WorkspaceViewContext } from "@/client/components/workspace/use-workspace-view";
import { api } from "@/client/lib/api";
import { useAuthStore } from "@/client/stores/auth-store";
import { ensureWorkspaceLocalOwner, teardownWorkspaceLocalOwner } from "@/client/stores/bootstrap";
import { db } from "@/client/stores/db/bland-db";
import { directoryCommands } from "@/client/stores/db/workspace-directory";
import { replicaCommands } from "@/client/stores/db/workspace-replica";
import { useWorkspaceReplicaStore } from "@/client/stores/workspace-replica";
import {
  createMember,
  createMembershipSummary,
  createPage,
  createUser,
  createWorkspace,
} from "@tests/client/util/fixtures";

const user = createUser();
const workspace = createWorkspace();
const page = createPage();
const member = createMember();
let root: Root;

beforeEach(async () => {
  await db.open();
  useAuthStore.getState().setAuth("test", user);
  vi.spyOn(api.workspaces, "list").mockResolvedValue([]);
  vi.spyOn(api.workspaces, "members").mockResolvedValue([member]);
  vi.spyOn(api.pages, "list").mockResolvedValue([page]);
  vi.spyOn(api.pages, "context").mockResolvedValue({
    workspace,
    viewer: {
      access_mode: "member",
      workspace_role: "member",
      principal_type: "user",
      route_kind: "canonical",
      workspace_slug: workspace.slug,
    },
  });
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  root.unmount();
  teardownWorkspaceLocalOwner();
  await db.delete();
  useAuthStore.getState().clearAuth();
  vi.restoreAllMocks();
});

async function cacheMemberWorkspace(pages = [page], members = [member]) {
  await directoryCommands.upsert(createMembershipSummary());
  await replicaCommands.replaceWorkspace({ workspace, accessMode: "member", workspaceRole: "member", pages, members });
}

async function openWorkspace(slug: string, pageId: string | null = null) {
  await ensureWorkspaceLocalOwner(user.id, true);
  const views: WorkspaceViewContext[] = [];
  function Observer() {
    const view = useWorkspaceView();
    useEffect(() => {
      views.push(view);
    }, [view]);
    return null;
  }

  root.render(
    <WorkspaceViewProvider workspaceSlug={slug} pageId={pageId}>
      <Observer />
    </WorkspaceViewProvider>,
  );
  return views;
}

describe("WorkspaceViewProvider", () => {
  it("resolves a page by ID even when the stale slug belongs to a different cached workspace", async () => {
    const other = createMembershipSummary({ id: "ws-2", slug: "old-name" });
    await directoryCommands.upsert(other);

    const views = await openWorkspace(other.slug, page.id);
    await vi.waitFor(() => {
      expect(views.at(-1)).toEqual({
        route: { phase: "ready", workspaceId: workspace.id, accessMode: "member" },
        canonicalSlug: workspace.slug,
      });
    });
    expect(views[0].route).toEqual({ phase: "loading", workspaceId: other.id });
    expect(api.pages.context).toHaveBeenCalledWith(page.id);
    expect(api.workspaces.list).not.toHaveBeenCalled();
    expect(api.pages.list).toHaveBeenCalledWith(workspace.id);
    expect(api.workspaces.members).toHaveBeenCalledWith(workspace.id);
    expect(await db.memberWorkspaces.get(workspace.id)).toMatchObject({ slug: workspace.slug, role: "member" });
    expect(await db.workspacePages.toArray()).toEqual([page]);
    expect(await db.workspaceMembers.toArray()).toEqual([member]);
  });

  it("keeps non-member page access out of the membership directory and navigation history", async () => {
    vi.mocked(api.pages.context).mockResolvedValue({
      workspace,
      viewer: {
        access_mode: "shared",
        workspace_role: null,
        principal_type: "user",
        route_kind: "canonical",
        workspace_slug: workspace.slug,
      },
    });

    const views = await openWorkspace(workspace.slug, page.id);
    await vi.waitFor(() => {
      expect(views.at(-1)?.route).toEqual({ phase: "ready", workspaceId: workspace.id, accessMode: "shared" });
    });
    expect(api.workspaces.members).not.toHaveBeenCalled();
    expect(await db.workspacePages.toArray()).toEqual([page]);
    expect(await db.memberWorkspaces.count()).toBe(0);
    expect(await db.lastVisitedPages.count()).toBe(0);
    expect(await db.workspaceMeta.get("lastVisitedWorkspaceId")).toBeUndefined();
  });

  it("uses an archived page to seed identity, then honors a definitive page lookup failure", async () => {
    await cacheMemberWorkspace([{ ...page, archived_at: page.updated_at }]);
    vi.mocked(api.pages.context).mockRejectedValue({ error: "not_found", message: "Page not found" });

    const views = await openWorkspace("old-name", page.id);
    await vi.waitFor(() => {
      expect(views.at(-1)?.route).toMatchObject({ phase: "error", errorKind: "not-found" });
    });
    expect(views[0].route).toEqual({ phase: "ready", workspaceId: workspace.id, accessMode: "member" });
  });

  it("replaces stale cached pages and members on a successful shell refresh", async () => {
    await cacheMemberWorkspace([createPage({ id: "stale-page" })], [createMember({ user_id: "former-member" })]);
    vi.mocked(api.workspaces.list).mockResolvedValue([createMembershipSummary()]);

    const views = await openWorkspace(workspace.slug);
    await vi.waitFor(() => {
      const replica = useWorkspaceReplicaStore.getState();
      expect(replica.pagesByWorkspaceId.get(workspace.id)).toEqual([page]);
      expect(replica.membersByWorkspaceId.get(workspace.id)).toEqual([member]);
    });
    expect(views[0].route).toEqual({ phase: "ready", workspaceId: workspace.id, accessMode: "member" });
  });

  it("degrades a cached shared workspace when no visible pages remain", async () => {
    await replicaCommands.replaceWorkspace({
      workspace,
      accessMode: "shared",
      workspaceRole: null,
      pages: [page],
      members: [],
    });
    vi.mocked(api.pages.list).mockResolvedValue([]);

    const views = await openWorkspace(workspace.slug);
    await vi.waitFor(() => {
      expect(views.at(-1)?.route).toMatchObject({ phase: "degraded", workspaceId: workspace.id });
    });
    expect(views[0].route).toEqual({ phase: "ready", workspaceId: workspace.id, accessMode: "shared" });
    expect(api.pages.list).toHaveBeenCalledWith(workspace.id);
  });

  it("shows a network error when the workspace list fails on a cold load", async () => {
    vi.mocked(api.workspaces.list).mockRejectedValue(new TypeError("Offline"));

    const views = await openWorkspace(workspace.slug);
    await vi.waitFor(() => {
      expect(views.at(-1)?.route).toMatchObject({ phase: "error", errorKind: "network" });
    });
    expect(views[0].route).toEqual({ phase: "loading", workspaceId: null });
  });

  it("keeps a cached workspace ready when the workspace list fails", async () => {
    await cacheMemberWorkspace();
    vi.mocked(api.workspaces.list).mockRejectedValue(new TypeError("Offline"));

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const views = await act(() => openWorkspace(workspace.slug));
    expect(api.workspaces.list).toHaveBeenCalledOnce();
    expect(views.at(-1)?.route).toEqual({ phase: "ready", workspaceId: workspace.id, accessMode: "member" });
    expect(useWorkspaceReplicaStore.getState().pagesByWorkspaceId.get(workspace.id)).toEqual([page]);
  });
});
