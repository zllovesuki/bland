import { useTiptapState } from "@tiptap/react";
import { collectEditorTextMetrics } from "@/shared/editor/schema";
import { EditorMetricsPresentation } from "@/shared/editor/presentation/metrics";

export interface EditorMetricsProps {
  className?: string;
}

export function EditorMetrics({ className }: EditorMetricsProps) {
  const metrics = useTiptapState(({ editor }) => collectEditorTextMetrics(editor.state.doc));

  return <EditorMetricsPresentation metrics={metrics} className={className} />;
}
