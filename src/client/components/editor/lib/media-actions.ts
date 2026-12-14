import type { Editor, Range } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import { nanoid } from "nanoid";
import { uploadFile } from "@/client/lib/uploads";
import { toast } from "@/client/components/toast-store";
import { MAX_UPLOAD_SIZE } from "@/shared/constants";
import type { EditorRuntimeSnapshot } from "../editor-runtime-context";
import type { EditorAffordance } from "@/client/lib/affordance/editor";

export const IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/heic"];
const IMAGE_MIME_SET = new Set<string>(IMAGE_MIME_TYPES);
export const IMAGE_TARGET_MISSING_MESSAGE = "That image block no longer exists.";

export interface UploadContext {
  workspaceId: string | undefined;
  pageId: string;
  shareToken: string | undefined;
}

export interface ImageNodeTarget {
  pos: number;
  dom: HTMLElement | null;
}

export interface InsertedImagePlaceholder {
  target: ImageNodeTarget;
  nextPos: number;
}

const localImagePreviews = new Map<string, string>();

export function getLocalImagePreview(pendingInsertId: string | null): string | null {
  if (pendingInsertId === null) return null;
  return localImagePreviews.get(pendingInsertId) ?? null;
}

function validateImageFile(file: File): boolean {
  if (!IMAGE_MIME_SET.has(file.type)) {
    toast.error("File type not allowed");
    return false;
  }
  if (file.size > MAX_UPLOAD_SIZE) {
    toast.error("File too large (max 10MB)");
    return false;
  }
  return true;
}

function probeImageDimensions(url: string): Promise<{ naturalWidth: number; naturalHeight: number } | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

interface CreateImageFileHandlerConfigOptions {
  getRuntime: () => EditorRuntimeSnapshot;
  getAffordance: () => EditorAffordance;
}

function findPendingImagePos(doc: Editor["state"]["doc"], pendingInsertId: string): number | null {
  let foundPos: number | null = null;

  doc.descendants((node, pos) => {
    if (foundPos !== null) return false;
    if (node.type.name !== "image" || node.attrs.pendingInsertId !== pendingInsertId) return true;
    foundPos = pos;
    return false;
  });

  return foundPos;
}

export function resolveShareUrl(src: string, shareToken?: string): string {
  if (shareToken && src.startsWith("/uploads/")) {
    return `${src}?share=${shareToken}`;
  }
  return src;
}

export function runtimeToUploadContext(runtime: EditorRuntimeSnapshot): UploadContext {
  return {
    workspaceId: runtime.workspaceId,
    pageId: runtime.pageId,
    shareToken: runtime.shareToken,
  };
}

export function createImageNodeTarget(editor: Editor, pos: number): ImageNodeTarget {
  try {
    const dom = editor.view.nodeDOM(pos);
    return { pos, dom: dom instanceof HTMLElement ? dom : null };
  } catch {
    return { pos, dom: null };
  }
}

export function resolveImageTargetPos(editor: Editor, target: ImageNodeTarget): number | null {
  try {
    const pos = target.dom ? editor.view.posAtDOM(target.dom, 0) : target.pos;
    return editor.state.doc.nodeAt(pos)?.type.name === "image" ? pos : null;
  } catch {
    return null;
  }
}

export function getImageTargetDom(editor: Editor, target: ImageNodeTarget): HTMLElement | null {
  const pos = resolveImageTargetPos(editor, target);
  if (pos !== null) {
    try {
      const dom = editor.view.nodeDOM(pos);
      if (dom instanceof HTMLElement) return dom;
    } catch {
      // Fall through to any still-connected captured DOM node.
    }
  }

  return target.dom?.isConnected ? target.dom : null;
}

export function updateImageAttributesAtTarget(
  editor: Editor,
  target: ImageNodeTarget,
  attrs: Record<string, unknown>,
): boolean {
  return updateImageAtPos(editor, resolveImageTargetPos(editor, target), attrs);
}

function updateImageAtPos(editor: Editor, pos: number | null, attrs: Record<string, unknown>): boolean {
  if (pos === null) return false;

  const node = editor.state.doc.nodeAt(pos);
  if (node?.type.name !== "image") return false;

  const tr = editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs });
  editor.view.dispatch(tr);
  return true;
}

export function replaceImageSourceAtTarget(editor: Editor, target: ImageNodeTarget, src: string): boolean {
  return updateImageAttributesAtTarget(editor, target, { src, pendingInsertId: null });
}

export function deleteImageAtTarget(editor: Editor, target: ImageNodeTarget): boolean {
  const pos = resolveImageTargetPos(editor, target);
  if (pos === null) return false;

  const node = editor.state.doc.nodeAt(pos);
  if (!node) return false;

  const tr = editor.state.tr.delete(pos, pos + node.nodeSize);
  editor.view.dispatch(tr);
  return true;
}

function insertImagePlaceholder(editor: Editor, at: Range | number, mode: "insert" | "upload") {
  if (!editor.isEditable) return null;

  const pendingInsertId = nanoid();
  const content = { type: "image", attrs: { src: "", pendingInsertId } };
  const chain = editor.chain().focus(null, { scrollIntoView: false });
  if (typeof at === "number") chain.insertContentAt(at, content).run();
  else chain.deleteRange(at).insertContent(content).run();

  const pos = findPendingImagePos(editor.state.doc, pendingInsertId);
  if (pos === null) return null;

  const tr = editor.state.tr;
  if (mode === "insert") tr.setNodeAttribute(pos, "pendingInsertId", null);
  const selection = NodeSelection.create(tr.doc, pos);
  editor.view.dispatch(tr.setSelection(selection));
  editor.commands.focus(null, { scrollIntoView: false });
  return { pos, nextPos: selection.to, pendingInsertId };
}

export function insertImagePlaceholderAtRange(editor: Editor, range: Range): InsertedImagePlaceholder | null {
  const inserted = insertImagePlaceholder(editor, range, "insert");
  if (!inserted) return null;
  return { target: createImageNodeTarget(editor, inserted.pos), nextPos: inserted.nextPos };
}

export function insertImagePlaceholderAtPos(editor: Editor, pos: number): InsertedImagePlaceholder | null {
  const inserted = insertImagePlaceholder(editor, pos, "insert");
  if (!inserted) return null;
  return { target: createImageNodeTarget(editor, inserted.pos), nextPos: inserted.nextPos };
}

export function createImageFileHandlerConfig({ getRuntime, getAffordance }: CreateImageFileHandlerConfigOptions) {
  async function insertFiles(editor: Editor, files: File[], at: Range | number) {
    const runtime = getRuntime();
    if (!editor.isEditable || !getAffordance().canInsertImages || !runtime.workspaceId) return;

    // Reserve every placeholder before the first await. Edits can move or remove
    // queued images while earlier files upload.
    const pending: { file: File; pendingInsertId: string }[] = [];
    for (const file of files) {
      if (!validateImageFile(file)) continue;
      const inserted = insertImagePlaceholder(editor, at, "upload");
      if (!inserted) break;
      pending.push({ file, pendingInsertId: inserted.pendingInsertId });
      at = inserted.nextPos;
    }

    for (const { file, pendingInsertId } of pending) {
      if (findPendingImagePos(editor.state.doc, pendingInsertId) === null) continue;
      await uploadPendingImage(editor, runtime, file, pendingInsertId);
    }
  }

  return {
    allowedMimeTypes: IMAGE_MIME_TYPES,
    onPaste: (editor: Editor, files: File[]) => insertFiles(editor, files, editor.state.selection),
    onDrop: (editor: Editor, files: File[], pos: number) => insertFiles(editor, files, pos),
  };
}

export async function uploadAndReplaceImageAtTarget(
  editor: Editor,
  ctx: UploadContext,
  file: File,
  target: ImageNodeTarget,
): Promise<boolean> {
  if (!ctx.workspaceId || !validateImageFile(file)) return false;

  const pendingInsertId = nanoid();
  if (!updateImageAttributesAtTarget(editor, target, { pendingInsertId })) {
    toast.error(IMAGE_TARGET_MISSING_MESSAGE);
    return false;
  }
  return uploadPendingImage(editor, ctx, file, pendingInsertId);
}

async function uploadPendingImage(
  editor: Editor,
  ctx: UploadContext,
  file: File,
  pendingInsertId: string,
): Promise<boolean> {
  if (!ctx.workspaceId) return false;
  const currentPos = () => findPendingImagePos(editor.state.doc, pendingInsertId);
  try {
    const url = URL.createObjectURL(file);
    localImagePreviews.set(pendingInsertId, url);
    const dims = await probeImageDimensions(url);
    const pos = currentPos();
    if (pos === null) return false;
    // A replacement keeps its original dimensions until the new source is ready.
    if (dims && !editor.state.doc.nodeAt(pos)?.attrs.src) {
      updateImageAtPos(editor, pos, dims);
    }

    const src = await uploadFile(ctx.workspaceId, file, ctx.pageId, ctx.shareToken);
    return updateImageAtPos(editor, currentPos(), { ...dims, src, pendingInsertId: null });
  } catch (e) {
    if (updateImageAtPos(editor, currentPos(), { pendingInsertId: null })) {
      toast.error(e instanceof Error ? e.message : "Upload failed");
    }
    return false;
  } finally {
    const url = localImagePreviews.get(pendingInsertId);
    localImagePreviews.delete(pendingInsertId);
    if (url) URL.revokeObjectURL(url);
  }
}

export function triggerFileUploadAtTarget(
  editor: Editor,
  ctx: UploadContext,
  target: ImageNodeTarget,
  onComplete?: () => void,
): void {
  if (!ctx.workspaceId) return;
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.onchange = () => {
    const file = input.files?.[0];
    if (!file) return;
    void (async () => {
      await uploadAndReplaceImageAtTarget(editor, ctx, file, target);
      onComplete?.();
    })();
  };
  input.click();
}
