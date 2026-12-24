import { authenticate } from "../_shared/auth.ts";
import { ALLOWED_ENVIRONMENTS, ALLOWED_ORGS } from "../_shared/clients-request.ts";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-api-key, x-app-jwt, x-session-token, x-client-info, apikey, content-type, x-environment, x-org-id, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const GET_COLLECTIONS_URL = "https://ckrglmxxsrctofupqrgl.supabase.co/functions/v1/get-collections";
const EXTERNAL_API_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNrcmdsbXh4c3JjdG9mdXBxcmdsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzI3ODQxMzgsImV4cCI6MjA4ODM2MDEzOH0.ArvthPlj5wq4LdNnJWA9t85DQr_BELyzPCGVcXBP5TQ";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const url = new URL(req.url);
    const environment = (url.searchParams.get("environment") || "production").trim();
    const orgId = (url.searchParams.get("org_id") || "").trim();
    const action = url.searchParams.get("action") || "get";
    const name = url.searchParams.get("name") || "centre";
    if (!(ALLOWED_ORGS as readonly string[]).includes(orgId) || !(ALLOWED_ENVIRONMENTS as readonly string[]).includes(environment)) {
      return new Response(JSON.stringify({ error: "Unknown organisation or environment", code: "invalid_org" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (req.method !== "GET" || action !== "get" || !/^[A-Za-z0-9 _-]{1,60}$/.test(name)) {
      return new Response(JSON.stringify({ error: "Request not allowed", code: "not_allowed" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const principal = await authenticate(req, { orgId, environment, sessionOnly: true });
    if (!principal) {
      return new Response(JSON.stringify({ error: "Your session has expired. Please sign in again.", code: "unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Resolve API key based on org + environment
    const orgUpper = orgId === "stridekidz" ? "SK" : "OTG";
    const envSuffix = environment === "sandbox" ? "SB" : "PROD";
    const apiKey = Deno.env.get(`AUTH_API_KEY_${orgUpper}_${envSuffix}`) ||
                   Deno.env.get(environment === "sandbox" ? "AUTH_API_KEY_SANDBOX" : "AUTH_API_KEY_PROD") || "";

    if (!apiKey) {
      return new Response(
        JSON.stringify({ error: "API key not configured for this environment" }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const targetUrl = `${GET_COLLECTIONS_URL}?action=${encodeURIComponent(action)}&name=${encodeURIComponent(name)}`;

    const response = await fetch(targetUrl, {
      method: "GET",
      headers: {
        "apikey": EXTERNAL_API_KEY,
        "x-api-key": apiKey,
        "x-org-id": orgId,
      },
    });

    const data = await response.json();
    return new Response(JSON.stringify(data), {
      status: response.status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("Get collections proxy error:", err);
    return new Response(
      JSON.stringify({ error: "Internal server error" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
