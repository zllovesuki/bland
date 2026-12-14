import { expect, it } from "vitest";

import { pageShares, pages } from "@/worker/db/d1/schema";
import { getDb, resetD1Tables } from "@tests/worker/helpers/db";
import { apiRequest } from "@tests/worker/helpers/request";
import { seedPage, seedPageShare, seedUser, seedWorkspace } from "@tests/worker/helpers/seeds";

it("deletes shares on active and archived pages only in the deleted workspace", async () => {
  await resetD1Tables();
  const owner = await seedUser();
  const reader = await seedUser();
  const workspace = await seedWorkspace({ owner_id: owner.id });
  const other = await seedWorkspace({ owner_id: owner.id });
  const active = await seedPage({ workspace_id: workspace.id, created_by: owner.id });
  const archived = await seedPage({
    id: "archived",
    workspace_id: workspace.id,
    created_by: owner.id,
    parent_id: active.id,
    archived_at: "2026-04-01T00:00:00Z",
    archive_root_id: "archived",
  });
  const retained = await seedPage({ workspace_id: other.id, created_by: owner.id });
  for (const page of [active, retained]) {
    await seedPageShare({
      page_id: page.id,
      created_by: owner.id,
      grantee_type: "user",
      grantee_id: reader.id,
      permission: "view",
    });
  }
  await seedPageShare({
    page_id: archived.id,
    created_by: owner.id,
    grantee_type: "link",
    link_token: "archived-link",
    permission: "view",
  });

  const response = await apiRequest(`/api/v1/workspaces/${workspace.id}`, { method: "DELETE", userId: owner.id });

  expect(response.status).toBe(200);
  const db = getDb();
  expect(await db.select({ id: pages.id }).from(pages)).toEqual([{ id: retained.id }]);
  expect(await db.select({ page_id: pageShares.page_id }).from(pageShares)).toEqual([{ page_id: retained.id }]);
});
