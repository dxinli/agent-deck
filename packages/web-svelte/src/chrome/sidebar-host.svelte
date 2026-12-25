<script lang="ts">
  // Test host of sidebar.svelte.test.ts: the Side contexts and the tooltip provider the list expects from the shell.
  import type { ComponentProps } from "svelte";
  import type { SideInfo } from "@agent-deck/protocol";
  import type { OpenExternal } from "@web/open-external-menu.ts";
  import { TooltipProvider } from "@/components/ui/tooltip";
  import { OpenExternalContext, SideLabel, SideState } from "@/lib/context";
  import SessionList from "./sidebar.svelte";

  let { p, side, sideState, openExternal }: { p: ComponentProps<typeof SessionList>; side?: (cwd: string) => { label: string; short: string } | undefined; sideState?: { of: (cwd: string) => SideInfo | undefined; act: (side: string, setup?: "needed" | "updateRemote") => void }; openExternal?: OpenExternal } = $props();
  SideLabel.set((cwd) => side?.(cwd));
  SideState.set({ of: (cwd) => sideState?.of(cwd), act: (s, setup) => sideState?.act(s, setup) });
  OpenExternalContext.set({ get current() { return openExternal; } });
</script>

<TooltipProvider>
  <SessionList {...p} />
</TooltipProvider>
