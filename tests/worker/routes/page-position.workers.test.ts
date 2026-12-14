import { beforeEach, describe, expect, it } from "vitest";
import type { Page, UpdatePageResponse } from "@/shared/types";
import { resetD1Tables } from "@tests/worker/helpers/db";
import { apiRequest, expectJson } from "@tests/worker/helpers/request";
import { seedPage, seedPageShare, seedUser, seedWorkspace } from "@tests/worker/helpers/seeds";

describe("page ordering", () => {
  beforeEach(resetD1Tables);

  it("appends after archived siblings without counting other parents", async () => {
    const owner = await seedUser();
    const ws = await seedWorkspace({ owner_id: owner.id });
    const base = { workspace_id: ws.id, created_by: owner.id };
    const parent = await seedPage({ ...base, position: 20 });
    await seedPage({ ...base, parent_id: parent.id, position: 2 });
    await seedPage({ ...base, parent_id: parent.id, position: 3, archived_at: "2026-05-01" });
    const response = await apiRequest(`/api/v1/workspaces/${ws.id}/pages`, {
      userId: owner.id,
      body: { parent_id: parent.id },
    });
    expect(response.status).toBe(201);
    expect((await expectJson<{ page: Page }>(response)).page.position).toBe(4);
  });

  it("repairs a tied destination level without moving archived pages or unrelated siblings", async () => {
    const owner = await seedUser();
    const ws = await seedWorkspace({ owner_id: owner.id });
    const base = { workspace_id: ws.id, created_by: owner.id };
    const parent = await seedPage({ ...base, position: 8 });
    const moving = await seedPage({ ...base, position: 9 });
    const child = { ...base, parent_id: parent.id, position: 4 };
    await seedPage({ ...child, id: "c" });
    await seedPage({ ...child, id: "a" });
    await seedPage({ ...child, id: "b", archived_at: "2026-05-01" });

    const path = `/api/v1/workspaces/${ws.id}/pages`;
    const response = await apiRequest(`${path}/${moving.id}`, {
      userId: owner.id,
      method: "PATCH",
      body: { parent_id: parent.id, position: { index: 1 } },
    });
    expect(response.status).toBe(200);
    const { page, reordered } = await expectJson<UpdatePageResponse>(response);
    expect(page).toMatchObject({ id: moving.id, position: 1.5, parent_id: parent.id });
    expect(reordered?.map((s) => s.id).sort()).toEqual(["a", "c"]);
    const list = await apiRequest(path, { userId: owner.id });
    expect((await expectJson<{ pages: Page[] }>(list)).pages.map((s) => [s.id, s.position])).toEqual([
      ["a", 1],
      [moving.id, 1.5],
      ["c", 2],
      [parent.id, 8],
    ]);
  });

  it("requires structural permissions even with a direct edit grant", async () => {
    const owner = await seedUser();
    const editor = await seedUser();
    const ws = await seedWorkspace({ owner_id: owner.id });
    const page = await seedPage({ workspace_id: ws.id, created_by: owner.id });
    await seedPageShare({
      page_id: page.id,
      created_by: owner.id,
      grantee_type: "user",
      grantee_id: editor.id,
      permission: "edit",
    });
    const res = await apiRequest(`/api/v1/workspaces/${ws.id}/pages/${page.id}`, {
      userId: editor.id,
      method: "PATCH",
      body: { position: { index: 0 } },
    });
    expect(res.status).toBe(403);
  });
});
