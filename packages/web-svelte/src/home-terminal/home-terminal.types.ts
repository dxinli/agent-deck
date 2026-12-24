// The app connection's client (connect() in shell/app-connection.svelte.ts); HOME Terminal pages talk only machine.* requests.
import type { connect } from "@web/client.ts";

export type Client = ReturnType<typeof connect>;
