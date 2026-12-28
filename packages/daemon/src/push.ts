// Web Push: VAPID keys and subscriptions in the config dir, same rules as Orca (MIT; behaviour only, no code).
// The payload is encrypted for the subscribing browser only (ADR 0019); the push service sees ciphertext.
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import webpush from "web-push";
import type { PushPayload, WebPushSubscription } from "@agent-deck/protocol";
import { configDir } from "./token.ts";

/** Web Push allows ~4 KB of plaintext per message. */
export const MAX_PAYLOAD_BYTES = 3800;
const SUBJECT = process.env.AGENT_DECK_VAPID_SUBJECT ?? "https://github.com/dxinli/agent-deck";

/** Truncates the text so the JSON payload stays within MAX_PAYLOAD_BYTES. */
export function fitPayload(p: PushPayload): PushPayload {
  const out = { ...p, title: p.title.length > 200 ? `${p.title.slice(0, 199)}…` : p.title };
  while (Buffer.byteLength(JSON.stringify(out)) > MAX_PAYLOAD_BYTES) out.body = `${out.body.slice(0, Math.floor(out.body.length * 0.9))}…`;
  return out;
}

/** Runs a command without a shell: argv only. `execFile`, replaced in tests. */
export type Run = (file: string, args: string[], opts: { timeout: number; windowsHide: boolean }, cb: (err: Error | null) => void) => unknown;

// Session text comes from Claude (Bash commands, paths): it reaches the command only as argv data, never as shell or script source.
const clip = (s: string, n: number) => {
  const c = Array.from(s); // code points: a surrogate pair is never split
  return c.length > n ? `${c.slice(0, n - 1).join("")}…` : s;
};
const xmlText = (s: string) =>
  s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
/** Windows PowerShell's own AppUserModelID: the toast shows as "Windows PowerShell" without registering an app. */
const PS_APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

/** The command and argv that show `title`/`body` as a desktop notification on `platform`. */
export function osNotifyCommand({ title, body }: { title: string; body: string }, platform: NodeJS.Platform): [string, string[]] {
  title = clip(title, 100);
  body = clip(body, 500);
  if (platform === "darwin")
    return ["osascript", ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", "--", title, body]];
  if (platform === "win32") {
    // The XML is base64 inside the script: no text of the session is PowerShell source (PowerShell also ends a '…' string at ’ ‘).
    const xml = `<toast><visual><binding template="ToastGeneric"><text>${xmlText(title)}</text><text>${xmlText(body)}</text></binding></visual></toast>`;
    const script = [
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
      "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null",
      "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
      `$x.LoadXml([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(xml).toString("base64")}')))`,
      `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${PS_APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($x))`,
    ].join("\n");
    return ["powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]];
  }
  // "--": a title or body starting with "-" (a Markdown list line) is text, not an option.
  return ["notify-send", ["--app-name=agent-deck", "--", title, body]];
}

/** Shows a desktop notification on the daemon's machine; rejects when the command is missing or fails. */
export function osNotify(p: { title: string; body: string }, platform = process.platform, run: Run = execFile as unknown as Run) {
  const [file, args] = osNotifyCommand(p, platform);
  return new Promise<void>((resolve, reject) => run(file, args, { timeout: 10_000, windowsHide: true }, (err) => (err ? reject(err) : resolve())));
}

const isSubscription = (s: unknown): s is WebPushSubscription => {
  const x = s as WebPushSubscription | null;
  try {
    return typeof x?.keys?.p256dh === "string" && typeof x.keys.auth === "string" && new URL(x.endpoint).protocol === "https:";
  } catch {
    return false;
  }
};

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/** Owns the VAPID key pair (generated on first run) and the stored subscriptions. `send` is web-push's, replaced in tests. */
export function createPush({ dir = configDir(), send = webpush.sendNotification, notify = osNotify, desktop = () => true }: { dir?: string; send?: typeof webpush.sendNotification; notify?: ((p: PushPayload) => Promise<unknown>) | false; /** Settings › Notifications › Desktop: read at send time; `notify: false` (--no-os-notify) wins. */ desktop?: () => boolean } = {}) {
  const keyFile = join(dir, "vapid.json");
  const subFile = join(dir, "push-subscriptions.json");
  let keys = readJson<{ publicKey: string; privateKey: string }>(keyFile);
  if (!keys) writeFileSync(keyFile, JSON.stringify((keys = webpush.generateVAPIDKeys())), { mode: 0o600 });
  let subs = readJson<WebPushSubscription[]>(subFile) ?? [];
  const save = () => writeFileSync(subFile, JSON.stringify(subs), { mode: 0o600 });
  const vapidDetails = { subject: SUBJECT, ...keys };
  let notifyFailed = false;
  let notifyMissing = false;

  return {
    publicKey: keys.publicKey,
    /** Stores (or replaces, by endpoint) a browser subscription. False when it is malformed or not https. */
    subscribe(s: unknown) {
      if (!isSubscription(s)) return false;
      const { endpoint, keys } = s;
      subs = [...subs.filter((x) => x.endpoint !== endpoint), { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }];
      save();
      return true;
    },
    async send(payload: PushPayload) {
      // No browser takes a push (plain-HTTP --lan tab, push off, no Web Push): the daemon's machine shows it.
      // Logged once; a missing command (ENOENT) is not called again, other failures are retried.
      if (!subs.length) {
        // An OS toast cannot be withdrawn: a replacement would only show a second one.
        if (payload.replace) return;
        if (notify && desktop() && !notifyMissing)
          await notify(payload).catch((e: NodeJS.ErrnoException) => {
            if (e.code === "ENOENT") notifyMissing = true;
            if (!notifyFailed) (notifyFailed = true), console.error(`desktop notification failed (${e.code ?? "error"}); further failures are not logged`);
          });
        return;
      }
      const body = JSON.stringify(fitPayload(payload));
      await Promise.all(
        subs.map((s) =>
          send(s, body, { vapidDetails, TTL: 86_400, urgency: "high" }).catch((e: { statusCode?: number }) => {
            // Gone: the browser unsubscribed (toggle off) or expired it. The endpoint is a capability URL: never log it.
            if (e.statusCode === 404 || e.statusCode === 410) (subs = subs.filter((x) => x !== s)), save();
            else console.error(`push failed: ${e.statusCode ?? (e as Error).message}`);
          }),
        ),
      );
    },
  };
}

export type Push = ReturnType<typeof createPush>;
