import { queryOptions } from "@tanstack/react-query";
import { api } from "@/client/lib/api";

export const siteQueryKey = (workspaceId: string) => ["workspace-site", workspaceId] as const;

export const siteQueryOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: siteQueryKey(workspaceId),
    queryFn: () => api.site.get(workspaceId),
    staleTime: 30_000,
  });

export const sitePageStatusQueryOptions = (workspaceId: string, pageId: string) =>
  queryOptions({
    queryKey: [...siteQueryKey(workspaceId), "page-status", pageId],
    queryFn: () => api.site.pageStatus(workspaceId, pageId),
    staleTime: 10_000,
  });
