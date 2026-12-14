import { afterAll, describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { YJS_DOCUMENT_STORE } from "@/shared/constants";
import { collectEditorTextMetrics, createHeadlessEditorExtensions } from "@/shared/editor/schema";
import { createEditorExtensions } from "@/client/components/editor/extensions/create-editor-extensions";
import { deriveEditorAffordance } from "@/client/lib/affordance/editor";

const CUSTOM_NODE_NAMES = [
  "callout",
  "codeBlock",
  "details",
  "detailsSummary",
  "detailsContent",
  "image",
  "pageMention",
  "table",
  "tableRow",
  "tableCell",
  "tableHeader",
] as const;

const MARK_NAMES = ["bold", "italic", "strike", "code", "link", "textStyle"] as const;

function summarizeNode(schema: Schema, name: string) {
  const type = schema.nodes[name];
  expect(type, `${name} node should exist`).toBeDefined();
  return {
    name: type.name,
    attrs: Object.fromEntries(Object.entries(type.spec.attrs ?? {}).map(([attr, spec]) => [attr, spec.default])),
    group: type.spec.group ?? null,
    content: type.spec.content ?? null,
    marks: type.spec.marks ?? null,
    inline: type.spec.inline ?? null,
    atom: type.spec.atom ?? null,
    selectable: type.spec.selectable ?? null,
    draggable: type.spec.draggable ?? null,
    isolating: type.spec.isolating ?? null,
    defining: type.spec.defining ?? null,
    code: type.spec.code ?? null,
  };
}

function summarizeMark(schema: Schema, name: string) {
  const type = schema.marks[name];
  expect(type, `${name} mark should exist`).toBeDefined();
  return {
    name: type.name,
    attrs: Object.fromEntries(Object.entries(type.spec.attrs ?? {}).map(([attr, spec]) => [attr, spec.default])),
    inclusive: type.spec.inclusive ?? null,
    excludes: type.spec.excludes ?? null,
    group: type.spec.group ?? null,
    code: type.spec.code ?? null,
  };
}

function toDomSpec(schema: Schema, content: Record<string, unknown>) {
  const node = schema.nodeFromJSON({ type: "doc", content: [content] }).firstChild;
  expect(node).toBeTruthy();
  return node?.type.spec.toDOM?.(node);
}

function inlineToDomSpec(schema: Schema, content: Record<string, unknown>) {
  const paragraph = schema.nodeFromJSON({
    type: "doc",
    content: [{ type: "paragraph", content: [content] }],
  }).firstChild;
  const node = paragraph?.firstChild;
  expect(node).toBeTruthy();
  return node?.type.spec.toDOM?.(node);
}

describe("headless editor schema parity", () => {
  const doc = new Y.Doc();
  afterAll(() => doc.destroy());

  const headlessSchema = getSchema(createHeadlessEditorExtensions());
  const clientSchema = getSchema(
    createEditorExtensions({
      fragment: doc.getXmlFragment(YJS_DOCUMENT_STORE),
      provider: { awareness: new Awareness(doc) },
      user: { userId: "user-1" },
      resolveIdentity: () => ({ name: "Editor", avatar_url: null }),
      getRuntime: () => ({ workspaceId: "ws-1", pageId: "page-1", shareToken: undefined }),
      getAffordance: () =>
        deriveEditorAffordance({
          surface: "canonical",
          pageAccess: "edit",
          workspaceId: "ws-1",
          online: true,
          workspaceRole: "member",
        }),
      getPageMentionCandidates: () => [],
    }),
  );

  it("keeps custom schema node specs aligned with the client adapters", () => {
    for (const name of CUSTOM_NODE_NAMES) {
      expect(summarizeNode(headlessSchema, name)).toEqual(summarizeNode(clientSchema, name));
    }
  });

  it("keeps shared marks aligned with the client adapters", () => {
    for (const name of MARK_NAMES) {
      expect(summarizeMark(headlessSchema, name)).toEqual(summarizeMark(clientSchema, name));
    }
  });

  it("counts Unicode text, hard breaks and mentions consistently in the editor and Sites", () => {
    const content = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a😀" },
            { type: "hardBreak" },
            { type: "text", text: "line" },
            { type: "pageMention", attrs: { pageId: "page-2" } },
            { type: "text", text: "two" },
          ],
        },
      ],
    };
    for (const schema of [clientSchema, headlessSchema]) {
      expect(collectEditorTextMetrics(schema.nodeFromJSON(content))).toEqual({ words: 3, characters: 11 });
    }
  });

  it("keeps schema render specs aligned for custom nodes and bid attrs", () => {
    const blockNodes = [
      { type: "paragraph", attrs: { bid: "paragraph-bid" }, content: [{ type: "text", text: "Paragraph" }] },
      { type: "callout", attrs: { bid: "callout-bid", kind: "tip" }, content: [{ type: "paragraph" }] },
      { type: "codeBlock", attrs: { bid: "code-bid", language: "typescript" }, content: [{ type: "text", text: "x" }] },
      { type: "image", attrs: { bid: "image-bid", src: "/uploads/a.png", align: "center", width: 320 } },
      { type: "image", attrs: { bid: "dimmed-bid", src: "/uploads/b.png", brightness: 75 } },
      {
        type: "details",
        attrs: { bid: "details-bid", open: true },
        content: [{ type: "detailsSummary" }, { type: "detailsContent", content: [{ type: "paragraph" }] }],
      },
    ];

    for (const node of blockNodes) {
      expect(toDomSpec(headlessSchema, node)).toEqual(toDomSpec(clientSchema, node));
    }

    const mention = { type: "pageMention", attrs: { pageId: "page-1" } };
    expect(inlineToDomSpec(headlessSchema, mention)).toEqual(inlineToDomSpec(clientSchema, mention));
    expect(JSON.stringify(toDomSpec(headlessSchema, blockNodes[0]!))).toContain("data-bid");
  });
});
