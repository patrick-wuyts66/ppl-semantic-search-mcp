// What the two Workers (auth server and MCP server) must agree on.

/**
 * The one OAuth scope: "may search the PPL question bank". A scope is a named
 * permission written into each token. The auth server grants it on the consent
 * page; the MCP server refuses a token that does not carry it.
 */
export const SEARCH_SCOPE = "ppl:search";

/**
 * Data stored with each grant, encrypted in KV, and handed to the MCP server
 * with every validated token (ctx.props). Only what we need: who it is.
 */
export interface AuthProps {
  email: string;
}
