import type { Context } from "hono";
import type { AuthEnv } from "./auth";

/** Refuses a request from a page signed in as someone else before (`expected`): another tab has switched account since. */
export const switched = (c: Context<AuthEnv>, expected?: string) =>
  expected !== undefined && expected !== c.get("subject") ? c.json({ error: "The signed-in account changed" }, 412) : null;
