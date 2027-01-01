// Re-exported from the Work list controller (ADR-0054 W8): the SWR cache lives with the pure coordinator.
export { workListCacheGet as cacheGet, workListCacheSet as cacheSet, workListCacheDropCwd as cacheDropCwd } from "@web/work-list-controller.ts";
