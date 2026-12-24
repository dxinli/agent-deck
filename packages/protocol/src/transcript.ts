// The read-only Claude transcript model: the raw JSONL rows the CLI writes and the normalized messages the adapter
// converts into parts. Local structural types so the protocol does not depend on any agent SDK.

/** A raw transcript row or an adapter input message. Only `type` is required; the adapter reads the rest per type. */
export type TranscriptMessage = {
  type: any;
  uuid: any;
  session_id: any;
  message: any;
  parent_tool_use_id: any;
  parent_agent_id: any;
  timestamp?: any;
  [key: string]: any;
};

/** A slash command row of a system init/commands_changed message. */
export type TranscriptSlashCommand = { name: string; description: string; argumentHint: string; aliases?: string[]; builtin?: boolean };

/** Claude Code's permission rule shape carried inside a restored permission_request part. */
export type PermissionRuleValue = { toolName: string; ruleContent?: string };
export type PermissionUpdateDestination = "userSettings" | "projectSettings" | "localSettings" | "session" | "cliArg";
export type PermissionUpdate =
  | { type: "addRules"; rules: PermissionRuleValue[]; behavior: "allow" | "deny" | "ask"; destination: PermissionUpdateDestination }
  | { type: "replaceRules"; rules: PermissionRuleValue[]; behavior: "allow" | "deny" | "ask"; destination: PermissionUpdateDestination }
  | { type: "removeRules"; rules: PermissionRuleValue[]; behavior: "allow" | "deny" | "ask"; destination: PermissionUpdateDestination }
  | { type: "setMode"; mode: "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto"; destination: PermissionUpdateDestination }
  | { type: "addDirectories"; directories: string[]; destination: PermissionUpdateDestination }
  | { type: "removeDirectories"; directories: string[]; destination: PermissionUpdateDestination };