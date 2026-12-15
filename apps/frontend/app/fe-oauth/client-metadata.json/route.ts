import { NextResponse } from "next/server";

import { getAppUrl } from "@/lib/env";

// OAuth Client ID Metadata Document (CIMD). Authorization servers that have no
// dynamic client registration endpoint (e.g. ElevenLabs) fetch this public URL
// and use it as the client_id. Must stay reachable without a session.
export const dynamic = "force-dynamic";

export function GET() {
  const appUrl = getAppUrl().replace(/\/+$/, "");
  return NextResponse.json(
    {
      client_id: `${appUrl}/fe-oauth/client-metadata.json`,
      client_name: "MetaMCP",
      client_uri: "https://github.com/metatool-ai/metamcp",
      redirect_uris: [`${appUrl}/fe-oauth/callback`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    { headers: { "Cache-Control": "public, max-age=300" } },
  );
}
