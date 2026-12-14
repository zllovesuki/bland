import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import * as Y from "yjs";

import { pages } from "@/worker/db/d1/schema";
import { getDb, resetD1Tables } from "@tests/worker/helpers/db";
import { buildYjsDocBytes, runInDocSync, seedDocSyncSnapshot } from "@tests/worker/helpers/do";
import { seedPage, seedUser, seedWorkspace } from "@tests/worker/helpers/seeds";

it("keeps projections at the last committed snapshot when a DocSync save fails", async () => {
  await resetD1Tables();
  const owner = await seedUser();
  const ws = await seedWorkspace({ owner_id: owner.id });
  const page = await seedPage({ workspace_id: ws.id, created_by: owner.id, title: "Before" });
  const bodyText = "old body ".repeat(4096).trim();
  await seedDocSyncSnapshot(page.id, buildYjsDocBytes(page.title, bodyText));

  await runInDocSync(page.id, async (doc, state) => {
    Y.applyUpdate(doc.document, buildYjsDocBytes("After", "new body"));
    state.storage.sql.exec(`CREATE TRIGGER fail_save BEFORE INSERT ON snapshot_meta
      BEGIN SELECT RAISE(ABORT, 'failed snapshot write'); END`);
    await doc.onSave();
    state.storage.sql.exec("DROP TRIGGER fail_save");

    expect(await doc.getIndexPayload(page.id)).toEqual({ kind: "found", title: page.title, bodyText });
    expect(await getDb().select().from(pages).where(eq(pages.id, page.id)).get()).toEqual(page);
    expect(env.TASKS_QUEUE.sendBatch).not.toHaveBeenCalled();

    await doc.onSave();
    expect(await doc.getIndexPayload(page.id)).toEqual({ kind: "found", title: "After", bodyText: "new body" });
    expect(await getDb().select().from(pages).where(eq(pages.id, page.id)).get()).toMatchObject({ title: "After" });
    expect(env.TASKS_QUEUE.sendBatch).toHaveBeenCalledTimes(1);
  });
});
