import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { SharedImage } from "@/shared/editor/schema/image";
import { StarterKit } from "@tiptap/starter-kit";
import { NodeSelection } from "@tiptap/pm/state";
import { MAX_UPLOAD_SIZE } from "@/shared/constants";
import {
  IMAGE_TARGET_MISSING_MESSAGE,
  createImageFileHandlerConfig,
  getLocalImagePreview,
  insertImagePlaceholderAtPos,
  insertImagePlaceholderAtRange,
  replaceImageSourceAtTarget,
  resolveImageTargetPos,
  uploadAndReplaceImageAtTarget,
  type ImageNodeTarget,
} from "@/client/components/editor/lib/media-actions";

const uploadFileMock = vi.hoisted(() => vi.fn());
const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
}));

vi.mock("@/client/lib/uploads", () => ({
  uploadFile: uploadFileMock,
}));

vi.mock("@/client/components/toast-store", () => ({
  toast: toastMocks,
}));

const context = { workspaceId: "workspace-1", pageId: "page-1", shareToken: undefined };
const firstTarget = { pos: 0, dom: null };

function imageFile(name = "image.png") {
  return new File(["payload"], name, { type: "image/png" });
}

function createEditor(content: Record<string, unknown>) {
  return new Editor({ extensions: [StarterKit, SharedImage], content });
}

function createImageEditor() {
  return createEditor({
    type: "doc",
    content: [
      { type: "image", attrs: { src: "/uploads/first", naturalWidth: 120, naturalHeight: 60 } },
      { type: "image", attrs: { src: "/uploads/second" } },
    ],
  });
}

function holdNextUpload() {
  let resolve!: (src: string) => void;
  let reject!: (error: Error) => void;
  const result = new Promise<string>((succeed, fail) => {
    resolve = succeed;
    reject = fail;
  });
  const started = new Promise<void>((start) => {
    uploadFileMock.mockImplementationOnce(() => {
      start();
      return result;
    });
  });
  return { started, resolve, reject };
}

function stubLoadedImage(width: number, height: number) {
  class LoadedImage {
    naturalWidth = width;
    naturalHeight = height;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;

    set src(_src: string) {
      queueMicrotask(() => this.onload?.());
    }
  }

  vi.stubGlobal("Image", LoadedImage);
}

describe("image media actions", () => {
  beforeEach(() => {
    uploadFileMock.mockReset();
    toastMocks.error.mockReset();
    toastMocks.info.mockReset();
    toastMocks.success.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("inserts an image placeholder and selects it", () => {
    const editor = createEditor({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "/img" }],
        },
      ],
    });

    try {
      const paragraph = editor.state.doc.firstChild;
      expect(paragraph).not.toBeNull();

      const inserted = insertImagePlaceholderAtRange(editor, { from: 1, to: paragraph!.content.size + 1 });

      expect(inserted).not.toBeNull();
      const pos = resolveImageTargetPos(editor, inserted!.target);

      expect(pos).not.toBeNull();
      expect(editor.state.doc.nodeAt(pos!)?.type.name).toBe("image");
      expect(editor.state.doc.nodeAt(pos!)?.attrs.pendingInsertId).toBeNull();
      expect(editor.state.selection).toBeInstanceOf(NodeSelection);
      expect(editor.state.selection.from).toBe(pos);
      expect(inserted?.nextPos).toBe((pos ?? 0) + editor.state.doc.nodeAt(pos!)!.nodeSize);
    } finally {
      editor.destroy();
    }
  });

  it("inserts a second placeholder at an explicit position without retargeting the first one", () => {
    const editor = createEditor({
      type: "doc",
      content: [{ type: "paragraph" }],
    });

    try {
      const first = insertImagePlaceholderAtRange(editor, { from: 1, to: 1 });
      expect(first).not.toBeNull();

      const second = insertImagePlaceholderAtPos(editor, first!.nextPos);
      expect(second).not.toBeNull();

      const firstPos = resolveImageTargetPos(editor, first!.target);
      const secondPos = resolveImageTargetPos(editor, second!.target);

      expect(firstPos).toBe(0);
      expect(secondPos).toBeGreaterThan(firstPos!);
    } finally {
      editor.destroy();
    }
  });

  it("replaces the src for the targeted image node", () => {
    const editor = createEditor({
      type: "doc",
      content: [{ type: "image", attrs: { src: "" } }],
    });

    try {
      const target: ImageNodeTarget = { pos: 0, dom: null };

      expect(replaceImageSourceAtTarget(editor, target, "/uploads/example")).toBe(true);
      const json = editor.getJSON() as {
        content?: Array<{ attrs?: { src?: string } }>;
      };
      expect(json.content?.[0]?.attrs?.src).toBe("/uploads/example");
    } finally {
      editor.destroy();
    }
  });

  it("fails closed when the target is no longer an image node", () => {
    const editor = createEditor({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "hello" }],
        },
      ],
    });

    try {
      const target: ImageNodeTarget = { pos: 0, dom: null };

      expect(replaceImageSourceAtTarget(editor, target, "/uploads/example")).toBe(false);
      expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    } finally {
      editor.destroy();
    }
  });

  it("does not treat unknown pending ids as active local uploads", () => {
    expect(getLocalImagePreview("stale-upload")).toBeNull();
  });

  it("rejects unsupported image files before creating local preview URLs", async () => {
    const editor = createEditor({
      type: "doc",
      content: [{ type: "image", attrs: { src: "" } }],
    });
    const createObjectURLSpy = vi.spyOn(URL, "createObjectURL");

    try {
      const ok = await uploadAndReplaceImageAtTarget(
        editor,
        context,
        new File(["payload"], "vector.svg", { type: "image/svg+xml" }),
        firstTarget,
      );

      expect(ok).toBe(false);
      expect(toastMocks.error).toHaveBeenCalledWith("File type not allowed");
      expect(createObjectURLSpy).not.toHaveBeenCalled();
      expect(uploadFileMock).not.toHaveBeenCalled();
    } finally {
      editor.destroy();
    }
  });

  it("rejects oversized image files before creating local preview URLs", async () => {
    const editor = createEditor({
      type: "doc",
      content: [{ type: "image", attrs: { src: "" } }],
    });
    const createObjectURLSpy = vi.spyOn(URL, "createObjectURL");

    try {
      const ok = await uploadAndReplaceImageAtTarget(
        editor,
        context,
        new File([new Uint8Array(MAX_UPLOAD_SIZE + 1)], "large.png", { type: "image/png" }),
        firstTarget,
      );

      expect(ok).toBe(false);
      expect(toastMocks.error).toHaveBeenCalledWith("File too large (max 10MB)");
      expect(createObjectURLSpy).not.toHaveBeenCalled();
      expect(uploadFileMock).not.toHaveBeenCalled();
    } finally {
      editor.destroy();
    }
  });

  it("does not create a preview or upload when the target image no longer exists", async () => {
    const editor = createEditor({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "hello" }],
        },
      ],
    });
    const createObjectURLSpy = vi.spyOn(URL, "createObjectURL");

    try {
      const ok = await uploadAndReplaceImageAtTarget(
        editor,
        context,
        new File(["payload"], "image.png", { type: "image/png" }),
        firstTarget,
      );

      expect(ok).toBe(false);
      expect(toastMocks.error).toHaveBeenCalledWith(IMAGE_TARGET_MISSING_MESSAGE);
      expect(createObjectURLSpy).not.toHaveBeenCalled();
      expect(uploadFileMock).not.toHaveBeenCalled();
    } finally {
      editor.destroy();
    }
  });

  it("clears local preview state and the pending marker after upload succeeds", async () => {
    const editor = createEditor({
      type: "doc",
      content: [{ type: "image", attrs: { src: "" } }],
    });
    let pendingDuringUpload: string | null = null;
    stubLoadedImage(640, 360);
    uploadFileMock.mockImplementation(async () => {
      const pendingInsertId = editor.state.doc.nodeAt(0)?.attrs.pendingInsertId;
      pendingDuringUpload = typeof pendingInsertId === "string" ? pendingInsertId : null;
      expect(pendingDuringUpload).not.toBeNull();
      expect(getLocalImagePreview(pendingDuringUpload)).not.toBeNull();
      return "/uploads/example";
    });

    try {
      const ok = await uploadAndReplaceImageAtTarget(
        editor,
        context,
        new File(["payload"], "image.png", { type: "image/png" }),
        firstTarget,
      );
      const attrs = editor.state.doc.nodeAt(0)?.attrs;

      expect(ok).toBe(true);
      expect(uploadFileMock).toHaveBeenCalledOnce();
      expect(attrs?.src).toBe("/uploads/example");
      expect(attrs?.pendingInsertId).toBeNull();
      expect(attrs?.naturalWidth).toBe(640);
      expect(attrs?.naturalHeight).toBe(360);
      expect(pendingDuringUpload).not.toBeNull();
      expect(getLocalImagePreview(pendingDuringUpload)).toBeNull();
    } finally {
      editor.destroy();
    }
  });

  it("keeps the newer replacement when the first upload finishes last", async () => {
    const editor = createImageEditor();
    const first = holdNextUpload();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    stubLoadedImage(100, 50);
    try {
      const older = uploadAndReplaceImageAtTarget(editor, context, imageFile(), firstTarget);
      await first.started;
      const id = editor.state.doc.firstChild!.attrs.pendingInsertId;
      const preview = getLocalImagePreview(id);
      stubLoadedImage(640, 360);
      uploadFileMock.mockResolvedValueOnce("/uploads/newer");
      expect(await uploadAndReplaceImageAtTarget(editor, context, imageFile(), firstTarget)).toBe(true);

      first.resolve("/uploads/older");
      expect(await older).toBe(false);
      expect(editor.state.doc.firstChild!.attrs).toMatchObject({
        src: "/uploads/newer",
        naturalWidth: 640,
        naturalHeight: 360,
        pendingInsertId: null,
      });
      expect(getLocalImagePreview(id)).toBeNull();
      expect(revoke).toHaveBeenCalledWith(preview);
      expect(toastMocks.error).not.toHaveBeenCalled();
    } finally {
      editor.destroy();
    }
  });

  it("ignores an older failure without clearing a newer upload", async () => {
    const editor = createImageEditor();
    const first = holdNextUpload();
    const second = holdNextUpload();
    stubLoadedImage(640, 360);
    try {
      const older = uploadAndReplaceImageAtTarget(editor, context, imageFile(), firstTarget);
      await first.started;
      const firstId = editor.state.doc.firstChild!.attrs.pendingInsertId;
      const newer = uploadAndReplaceImageAtTarget(editor, context, imageFile(), firstTarget);
      await second.started;
      const secondId = editor.state.doc.firstChild!.attrs.pendingInsertId;

      first.reject(new Error("Stale failure"));
      expect(await older).toBe(false);
      expect(getLocalImagePreview(firstId)).toBeNull();
      expect(editor.state.doc.firstChild!.attrs.pendingInsertId).toBe(secondId);
      expect(getLocalImagePreview(secondId)).not.toBeNull();
      expect(toastMocks.error).not.toHaveBeenCalled();

      second.reject(new Error("Upload failed"));
      expect(await newer).toBe(false);
      expect(getLocalImagePreview(secondId)).toBeNull();
      expect(editor.state.doc.firstChild!.attrs).toMatchObject({
        src: "/uploads/first",
        naturalWidth: 120,
        naturalHeight: 60,
        pendingInsertId: null,
      });
      expect(toastMocks.error).toHaveBeenCalledWith("Upload failed");
    } finally {
      editor.destroy();
    }
  });

  it("leaves an adjacent image alone when the uploading image is deleted", async () => {
    const editor = createImageEditor();
    const upload = holdNextUpload();
    stubLoadedImage(640, 360);
    try {
      const pending = uploadAndReplaceImageAtTarget(editor, context, imageFile(), firstTarget);
      await upload.started;
      const id = editor.state.doc.firstChild!.attrs.pendingInsertId;
      const adjacent = editor.state.doc.child(1);
      editor.commands.deleteRange({ from: 0, to: 1 });
      upload.resolve("/uploads/deleted");
      expect(await pending).toBe(false);
      expect(editor.state.doc.firstChild!.eq(adjacent)).toBe(true);
      expect(getLocalImagePreview(id)).toBeNull();
    } finally {
      editor.destroy();
    }
  });

  it("stops before uploading when a placeholder is removed while measuring its dimensions", async () => {
    const editor = createEditor({
      type: "doc",
      content: [
        { type: "image", attrs: { src: "" } },
        { type: "image", attrs: { src: "" } },
      ],
    });
    stubLoadedImage(640, 360);
    try {
      const pending = uploadAndReplaceImageAtTarget(editor, context, imageFile(), firstTarget);
      editor.commands.deleteRange({ from: 0, to: 1 });
      expect(await pending).toBe(false);
      expect(editor.state.doc.firstChild!.attrs.naturalWidth).toBeNull();
      expect(uploadFileMock).not.toHaveBeenCalled();
    } finally {
      editor.destroy();
    }
  });

  it.each(["paste", "drop"])("follows moved images and skips deleted files in a multi-image %s", async (method) => {
    const editor = createEditor({ type: "doc", content: [{ type: "paragraph" }] });
    const first = holdNextUpload();
    uploadFileMock.mockResolvedValueOnce("/uploads/third");
    stubLoadedImage(640, 360);
    const handlers = createImageFileHandlerConfig({
      getRuntime: () => context,
      getAffordance: () => ({
        documentEditable: true,
        canInsertImages: true,
        canInsertPageMentions: true,
        canUseAiRewrite: false,
        canUseAiGenerate: false,
        canSummarizePage: false,
        canAskPage: false,
      }),
    });
    const files = [imageFile("first.png"), imageFile("second.png"), imageFile("third.png")];
    try {
      const pending = method === "paste" ? handlers.onPaste(editor, files) : handlers.onDrop(editor, files, 1);
      await first.started;
      expect(uploadFileMock).toHaveBeenCalledOnce();
      const firstImage = editor.state.doc.firstChild!;
      editor.view.dispatch(editor.state.tr.delete(0, 2).insert(1, firstImage));
      first.resolve("/uploads/first");
      await pending;
      expect(uploadFileMock.mock.calls.map(([, file]) => file.name)).toEqual(["first.png", "third.png"]);
      expect(editor.state.doc.child(0).attrs).toMatchObject({ src: "/uploads/third", pendingInsertId: null });
      expect(editor.state.doc.child(1).attrs).toMatchObject({ src: "/uploads/first", pendingInsertId: null });
    } finally {
      editor.destroy();
    }
  });
});
