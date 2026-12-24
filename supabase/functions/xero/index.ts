import { neon } from "npm:@neondatabase/serverless";
import { authenticate, unauthorizedResponse } from "../_shared/auth.ts";
import { normalizeRole } from "../_shared/access.ts";
import { uploadToR2 } from "../_shared/r2-utils.ts";
import { createReceiptPdfBytes } from "../_shared/receipt-pdf.ts";
import { reconcileInvoicePayments, listInvoicePayments } from "../_shared/invoice-payments.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Max-Age": "86400",
};

const XERO_AUTH_URL = "https://login.xero.com/identity/connect/authorize";
const XERO_TOKEN_URL = "https://identity.xero.com/connect/token";
const XERO_API_URL = "https://api.xero.com/api.xro/2.0";
const XERO_CONNECTIONS_URL = "https://api.xero.com/connections";
const CONTACT_WRITE_SCOPE = "accounting.contacts";
const REQUIRED_XERO_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  CONTACT_WRITE_SCOPE,
  "accounting.invoices",
  "accounting.payments",
  "accounting.attachments",
  "accounting.settings.read",
];

interface ConfigMap {
  [key: string]: string;
}

type DbClient = ReturnType<typeof neon>;

interface XeroConnection {
  id?: string;
  tenantId?: string;
  tenantName?: string;
  tenantType?: string;
}

interface ScopeDiagnostics {
  grantedScopes: string[];
  grantedScopeCount: number;
  hasContactWritePermission: boolean | null;
  missingRequiredScopes: string[];
  scopeSource: "access_token" | "stored" | "unknown";
}


const ORG_DB_MAP: Record<string, { prod: string; sb: string }> = {
  otg_lab: { prod: "DATABASE_URL_OTG_PROD", sb: "DATABASE_URL_OTG_SB" },
  stridekidz: { prod: "DATABASE_URL_SK_PROD", sb: "DATABASE_URL_SK_SB" },
};

function getDb(orgId: string, environment: string) {
  const isProd = environment === "production";
  const mapping = ORG_DB_MAP[orgId];

  let url: string | undefined;
  if (mapping) {
    url = Deno.env.get(isProd ? mapping.prod : mapping.sb);
  }

  if (!url) {
    url = isProd ? Deno.env.get("DATABASE_URL_PROD") : Deno.env.get("DATABASE_URL_DEV");
  }

  if (!url) {
    throw new Error(`No database connection configured for org="${orgId}" env="${environment}"`);
  }

  return neon(url);
}

async function getConfigMap(sql: DbClient, keys: string[]): Promise<ConfigMap> {
  if (keys.length === 0) return {};

  const placeholders = keys.map((_, index) => `$${index + 1}`).join(", ");
  const rows = await sql.query(`SELECT key, value FROM global_config WHERE key IN (${placeholders})`, keys);
  const map: ConfigMap = {};
  for (const r of rows) {
    map[r.key] = typeof r.value === "string" ? r.value.trim() : String(r.value ?? "");
  }
  return map;
}

async function upsertConfig(sql: DbClient, key: string, value: string) {
  await sql.query(
    `INSERT INTO global_config (key, value, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (key)
     DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [key, value, new Date().toISOString()],
  );
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return JSON.parse(atob(padded));
  } catch {
    return null;
  }
}

function normalizeScopes(source: unknown): string[] {
  if (Array.isArray(source)) {
    return source.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim());
  }
  if (typeof source === "string") {
    return source.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function getGrantedScopes(tokenOrScope: string | undefined): string[] {
  if (!tokenOrScope) return [];
  const decoded = decodeJwtPayload(tokenOrScope);
  if (!decoded) return normalizeScopes(tokenOrScope);
  const scopes = normalizeScopes(decoded.scope);
  if (scopes.length > 0) return scopes;
  return normalizeScopes(decoded.scp);
}

function hasContactWriteScope(scopes: string[]): boolean | null {
  if (scopes.length === 0) return null;
  return scopes.includes(CONTACT_WRITE_SCOPE);
}

function getScopeDiagnostics(primaryScopes: string[], storedScopes?: string): ScopeDiagnostics {
  const fallbackScopes = normalizeScopes(storedScopes || "");
  const grantedScopes = primaryScopes.length > 0 ? primaryScopes : fallbackScopes;
  const missingRequiredScopes = REQUIRED_XERO_SCOPES.filter((scope) => !grantedScopes.includes(scope));
  return {
    grantedScopes,
    grantedScopeCount: grantedScopes.length,
    hasContactWritePermission: hasContactWriteScope(grantedScopes),
    missingRequiredScopes,
    scopeSource: primaryScopes.length > 0 ? "access_token" : fallbackScopes.length > 0 ? "stored" : "unknown",
  };
}

function getTokenResponseScopes(tokenData: Record<string, unknown>): string[] {
  const explicitScopes = normalizeScopes(tokenData.scope);
  if (explicitScopes.length > 0) return explicitScopes;
  return getGrantedScopes(typeof tokenData.access_token === "string" ? tokenData.access_token : undefined);
}

async function refreshAccessToken(sql: DbClient, config: ConfigMap): Promise<{ access_token: string; refresh_token: string; scopes: string[] } | null> {
  const clientId = config.xero_client_id;
  const clientSecret = config.xero_client_secret;
  const refreshToken = config.xero_refresh_token;

  if (!clientId || !clientSecret || !refreshToken) return null;

  const res = await fetch(XERO_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });

  if (!res.ok) {
    console.error("Token refresh failed:", await res.text());
    return null;
  }

  const data = await res.json();

  const scopes = getTokenResponseScopes(data);

  // Save new tokens
  await upsertConfig(sql, "xero_access_token", data.access_token);
  await upsertConfig(sql, "xero_refresh_token", data.refresh_token);
  if (scopes.length > 0) {
    await upsertConfig(sql, "xero_granted_scopes", scopes.join(" "));
  }

  return { access_token: data.access_token, refresh_token: data.refresh_token, scopes };
}

function isDemoTenant(connection: XeroConnection): boolean {
  const name = (connection.tenantName || "").toLowerCase();
  return name.includes("demo company") || name === "demo";
}

async function fetchXeroConnections(accessToken: string): Promise<Response> {
  return await fetch(XERO_CONNECTIONS_URL, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
  });
}


async function revokeStoredXeroConnection(sql: DbClient, config: ConfigMap): Promise<{ attempted: boolean; revoked: boolean; status?: number; message?: string }> {
  if (!config.xero_access_token || !config.xero_tenant_id) {
    return { attempted: false, revoked: false, message: "No stored Xero connection" };
  }

  let accessToken = config.xero_access_token;
  let connectionsRes = await fetchXeroConnections(accessToken);
  if (connectionsRes.status === 401) {
    const refreshed = await refreshAccessToken(sql, config);
    if (refreshed) {
      accessToken = refreshed.access_token;
      connectionsRes = await fetchXeroConnections(accessToken);
    }
  }

  if (!connectionsRes.ok) {
    const body = await connectionsRes.text();
    console.error("Xero connection revoke: failed to list connections", { status: connectionsRes.status, body });
    return { attempted: true, revoked: false, status: connectionsRes.status, message: "Failed to list Xero connections" };
  }

  const connections = (await connectionsRes.json()) as XeroConnection[];
  const connection = connections.find((c) => c.tenantId === config.xero_tenant_id);
  if (!connection?.id) {
    console.warn("Xero connection revoke: no matching connection found", {
      tenantMatched: false,
      connectionCount: connections.length,
    });
    return { attempted: true, revoked: false, message: "No matching Xero connection found" };
  }

  const deleteRes = await fetch(`${XERO_CONNECTIONS_URL}/${encodeURIComponent(connection.id)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!deleteRes.ok && deleteRes.status !== 204) {
    const body = await deleteRes.text();
    console.error("Xero connection revoke failed", { status: deleteRes.status, body });
    return { attempted: true, revoked: false, status: deleteRes.status, message: "Failed to revoke Xero connection" };
  }

  console.log("Xero connection revoked before reconnect", { tenantType: connection.tenantType || null });
  return { attempted: true, revoked: true, status: deleteRes.status };
}

function contactAuthorizationErrorResponse(
  scopeDiagnostics: ScopeDiagnostics,
  detail: string,
  operation: "lookup" | "create",
  correlationId?: string | null,
) {
  const missingScope = scopeDiagnostics.hasContactWritePermission === false;
  return new Response(JSON.stringify({
    error: missingScope
      ? "Xero did not grant contact write permission. Reconnect Xero from Global Config and approve all requested permissions."
      : "Xero refused contact access for the connected user. In Xero, make sure the authorising user has permission to manage contacts, then reconnect from Global Config.",
    code: missingScope ? "xero_contact_write_scope_missing" : "xero_contact_user_permission_denied",
    operation,
    missingRequiredScopes: scopeDiagnostics.missingRequiredScopes,
    grantedScopeCount: scopeDiagnostics.grantedScopeCount,
    scopeSource: scopeDiagnostics.scopeSource,
    xeroCorrelationId: correlationId || null,
    detail,
  }), {
    status: 400,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function uploadReceiptPdfToStorage(localInvoiceId: string, pdfBytes: Uint8Array): Promise<string> {
  const storagePath = `receipts/${localInvoiceId}.pdf`;
  await uploadToR2(storagePath, pdfBytes, "application/pdf");
  return storagePath;
}

async function fetchXeroInvoiceByNumber(invoiceNumber: string, accessToken: string, tenantId: string) {
  const safeInvoiceNumber = invoiceNumber.replace(/"/g, '\\"');
  const where = `InvoiceNumber=="${safeInvoiceNumber}"`;
  const res = await fetch(`${XERO_API_URL}/Invoices?where=${encodeURIComponent(where)}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Xero-Tenant-Id": tenantId,
      Accept: "application/json",
    },
  });
  if (!res.ok) return { invoice: null, status: res.status };

  const data = await res.json();
  return { invoice: data.Invoices?.[0] || null, status: res.status };
}

const XERO_SYSTEM_ACTIONS = new Set(["list-xero-contacts", "create-xero-contact"]);
const XERO_ADMIN_ACTIONS = new Set(["get-auth-url", "callback", "list-tenants", "select-tenant", "disconnect"]);
// Ends in "_token" so it is masked like the other Xero secrets when settings are read.
const XERO_STATE_KEY = "xero_oauth_state_token";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  // All Xero actions require a signed-in staff member of this org + environment.
  // A system API key is accepted only for the two documented contact actions.
  const claims = await authenticate(req);
  if (!claims) return unauthorizedResponse(corsHeaders);

  try {
    const orgId = req.headers.get("x-org-id") || "";
    const environment = req.headers.get("x-environment") || "production";
    const { action, ...body } = await req.json();

    if (!orgId) {
      return new Response(JSON.stringify({ error: "Missing x-org-id header" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const sql = getDb(orgId, environment);

    if (claims.kind !== "session" && !XERO_SYSTEM_ACTIONS.has(action)) {
      return new Response(JSON.stringify({ error: "This action is only available to signed-in staff", code: "forbidden" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Connecting, re-pointing or disconnecting the company's Xero is for
    // admins only — the Global Config page is hidden from everyone else, and
    // this is where that is actually enforced.
    if (XERO_ADMIN_ACTIONS.has(action) && normalizeRole(claims.role) !== "admin") {
      return new Response(JSON.stringify({ error: "Only an admin can change the Xero connection", code: "forbidden" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ACTION: get-auth-url
    if (action === "get-auth-url") {
      const redirectUri = typeof body.redirectUri === "string" ? body.redirectUri : "";
      if (!redirectUri) {
        return new Response(JSON.stringify({ error: "Missing redirectUri" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const config = await getConfigMap(sql, ["xero_client_id", "xero_client_secret", "xero_access_token", "xero_refresh_token", "xero_tenant_id"]);
      const clientId = config.xero_client_id;
      const forceReauthorize = body.forceReauthorize === true;

      if (!clientId) {
        return new Response(JSON.stringify({ error: "Xero Client ID not configured" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      if (forceReauthorize && config.xero_access_token && config.xero_tenant_id) {
        const revokeResult = await revokeStoredXeroConnection(sql, config);
        await upsertConfig(sql, "xero_access_token", "");
        await upsertConfig(sql, "xero_refresh_token", "");
        await upsertConfig(sql, "xero_tenant_id", "");
        await upsertConfig(sql, "xero_tenant_name", "");
        await upsertConfig(sql, "xero_connection_id", "");
        await upsertConfig(sql, "xero_granted_scopes", "");
        console.log("Xero forced reauthorize prepared", revokeResult);
      }

      // Remember who started this connection. The callback is only accepted
      // from the same admin, with this exact value, within 15 minutes, once.
      const state = crypto.randomUUID();
      await upsertConfig(sql, XERO_STATE_KEY, JSON.stringify({ state, by: claims.id, exp: Date.now() + 15 * 60 * 1000 }));
      const scopes = REQUIRED_XERO_SCOPES.join(" ");
      // prompt=consent forces Xero to re-display the permission screen so newly
      // added scopes (e.g. accounting.contacts write) are actually granted on
      // reconnect instead of Xero silently reusing the prior grant.
      const url = `${XERO_AUTH_URL}?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent(scopes)}&state=${state}&prompt=consent`;

      return new Response(JSON.stringify({ url, state }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ACTION: callback
    if (action === "callback") {
      const code = typeof body.code === "string" ? body.code : "";
      const redirectUri = typeof body.redirectUri === "string" ? body.redirectUri : "";

      if (!code || !redirectUri) {
        return new Response(JSON.stringify({ error: "Missing code or redirectUri" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const config = await getConfigMap(sql, ["xero_client_id", "xero_client_secret", XERO_STATE_KEY]);

      let pending: { state?: string; by?: string; exp?: number } = {};
      try { pending = JSON.parse(config[XERO_STATE_KEY] || "{}"); } catch { /* none pending */ }
      await upsertConfig(sql, XERO_STATE_KEY, ""); // single use, whatever the outcome
      const sentState = typeof body.state === "string" ? body.state : "";
      if (!sentState || !pending.state || sentState !== pending.state || pending.by !== claims.id ||
          typeof pending.exp !== "number" || Date.now() > pending.exp) {
        return new Response(JSON.stringify({
          error: "This Xero connection attempt is not valid or has expired. Please start the connection again from Global Config.",
          code: "invalid_state",
        }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      if (!config.xero_client_id || !config.xero_client_secret) {
        return new Response(JSON.stringify({ error: "Xero credentials not configured" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const tokenRes = await fetch(XERO_TOKEN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${btoa(`${config.xero_client_id}:${config.xero_client_secret}`)}`,
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
        }),
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        console.error("Token exchange failed:", errText);
        return new Response(JSON.stringify({ error: "Token exchange failed" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const tokenData = await tokenRes.json();
      const grantedScopes = getTokenResponseScopes(tokenData);

      await upsertConfig(sql, "xero_access_token", tokenData.access_token);
      await upsertConfig(sql, "xero_refresh_token", tokenData.refresh_token);
      await upsertConfig(sql, "xero_granted_scopes", grantedScopes.join(" "));

      const connRes = await fetch(XERO_CONNECTIONS_URL, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });

      if (!connRes.ok) {
        const errText = await connRes.text();
        console.error("Connections fetch failed:", errText);
        return new Response(JSON.stringify({ error: "Failed to fetch Xero connections" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const connections = (await connRes.json()) as XeroConnection[];
      if (connections.length === 0) {
        return new Response(JSON.stringify({ error: "No Xero tenant connection was returned. Please reconnect and select an organisation." }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const scopeDiagnostics = getScopeDiagnostics(grantedScopes);
      const selectable = connections
        .filter((c) => !!c.tenantId)
        .map((c) => ({
          tenantId: c.tenantId as string,
          tenantName: c.tenantName || "(unnamed organisation)",
          tenantType: c.tenantType || null,
          connectionId: c.id || null,
          isDemo: isDemoTenant(c),
        }));

      // Never auto-bind when the authorising user granted access to more than
      // one organisation, and never auto-bind a Xero Demo Company. Silent
      // index-0 selection is what allowed the tenant to drift on reconnect.
      const realOrgs = selectable.filter((c) => !c.isDemo);
      const autoBind = realOrgs.length === 1 && selectable.length === 1 ? realOrgs[0] : null;

      if (!autoBind) {
        // Leave the tenant unbound until the user explicitly picks one.
        await upsertConfig(sql, "xero_tenant_id", "");
        await upsertConfig(sql, "xero_tenant_name", "");
        await upsertConfig(sql, "xero_connection_id", "");
        console.log("Xero authorised, awaiting explicit tenant selection", {
          connectionCount: selectable.length,
          demoCount: selectable.length - realOrgs.length,
        });
        return new Response(JSON.stringify({
          success: true,
          requiresTenantSelection: true,
          connections: selectable,
          hasContactWritePermission: scopeDiagnostics.hasContactWritePermission,
          missingRequiredScopes: scopeDiagnostics.missingRequiredScopes,
          grantedScopeCount: scopeDiagnostics.grantedScopeCount,
          scopeSource: scopeDiagnostics.scopeSource,
        }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      await upsertConfig(sql, "xero_tenant_id", autoBind.tenantId);
      await upsertConfig(sql, "xero_tenant_name", autoBind.tenantName);
      await upsertConfig(sql, "xero_connection_id", autoBind.connectionId || "");

      console.log("Xero connected", {
        tenantType: autoBind.tenantType,
        grantedScopeCount: scopeDiagnostics.grantedScopeCount,
        hasContactWritePermission: scopeDiagnostics.hasContactWritePermission,
        missingRequiredScopes: scopeDiagnostics.missingRequiredScopes,
      });

      return new Response(JSON.stringify({
        success: true,
        requiresTenantSelection: false,
        tenant: autoBind.tenantName,
        tenantId: autoBind.tenantId,
        hasContactWritePermission: scopeDiagnostics.hasContactWritePermission,
        missingRequiredScopes: scopeDiagnostics.missingRequiredScopes,
        grantedScopeCount: scopeDiagnostics.grantedScopeCount,
        scopeSource: scopeDiagnostics.scopeSource,
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ACTION: status
    if (action === "status") {
      const config = await getConfigMap(
        sql,
        ["xero_client_id", "xero_client_secret", "xero_access_token", "xero_tenant_id", "xero_tenant_name", "xero_granted_scopes"],
      );
      const connected = !!(config.xero_access_token && config.xero_tenant_id);
      const scopeDiagnostics = getScopeDiagnostics(getGrantedScopes(config.xero_access_token), config.xero_granted_scopes);

      return new Response(
        JSON.stringify({
          connected,
          hasCredentials: !!(config.xero_client_id && config.xero_client_secret),
          tenantId: config.xero_tenant_id || null,
          tenantName: config.xero_tenant_name || null,
          // Authorised with Xero but no organisation has been explicitly bound yet.
          requiresTenantSelection: !!config.xero_access_token && !config.xero_tenant_id,
          hasContactWritePermission: scopeDiagnostics.hasContactWritePermission,
          missingRequiredScopes: scopeDiagnostics.missingRequiredScopes,
          grantedScopeCount: scopeDiagnostics.grantedScopeCount,
          scopeSource: scopeDiagnostics.scopeSource,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // ACTION: list-tenants — organisations the current Xero grant can reach
    if (action === "list-tenants") {
      const config = await getConfigMap(
        sql,
        ["xero_client_id", "xero_client_secret", "xero_access_token", "xero_refresh_token", "xero_tenant_id"],
      );
      if (!config.xero_access_token) {
        return new Response(JSON.stringify({ error: "Xero is not authorised. Connect Xero first." }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let accessToken = config.xero_access_token;
      let connRes = await fetchXeroConnections(accessToken);
      if (connRes.status === 401) {
        const refreshed = await refreshAccessToken(sql, config);
        if (refreshed) {
          accessToken = refreshed.access_token;
          connRes = await fetchXeroConnections(accessToken);
        }
      }

      if (!connRes.ok) {
        const detail = await connRes.text();
        return new Response(JSON.stringify({ error: "Failed to list Xero organisations", detail }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const connections = (await connRes.json()) as XeroConnection[];
      return new Response(JSON.stringify({
        boundTenantId: config.xero_tenant_id || null,
        connections: connections
          .filter((c) => !!c.tenantId)
          .map((c) => ({
            tenantId: c.tenantId as string,
            tenantName: c.tenantName || "(unnamed organisation)",
            tenantType: c.tenantType || null,
            connectionId: c.id || null,
            isDemo: isDemoTenant(c),
          })),
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // ACTION: select-tenant — explicit, user-confirmed organisation binding
    if (action === "select-tenant") {
      const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
      if (!tenantId) {
        return new Response(JSON.stringify({ error: "Missing tenantId" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const config = await getConfigMap(
        sql,
        ["xero_client_id", "xero_client_secret", "xero_access_token", "xero_refresh_token"],
      );
      if (!config.xero_access_token) {
        return new Response(JSON.stringify({ error: "Xero is not authorised. Connect Xero first." }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let accessToken = config.xero_access_token;
      let connRes = await fetchXeroConnections(accessToken);
      if (connRes.status === 401) {
        const refreshed = await refreshAccessToken(sql, config);
        if (refreshed) {
          accessToken = refreshed.access_token;
          connRes = await fetchXeroConnections(accessToken);
        }
      }

      if (!connRes.ok) {
        const detail = await connRes.text();
        return new Response(JSON.stringify({ error: "Failed to verify Xero organisation", detail }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const connections = (await connRes.json()) as XeroConnection[];
      const match = connections.find((c) => c.tenantId === tenantId);
      if (!match) {
        return new Response(JSON.stringify({
          error: "That organisation is not part of the current Xero authorisation.",
          code: "xero_tenant_not_authorised",
        }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      await upsertConfig(sql, "xero_tenant_id", match.tenantId || "");
      await upsertConfig(sql, "xero_tenant_name", match.tenantName || "");
      await upsertConfig(sql, "xero_connection_id", match.id || "");
      console.log("Xero tenant explicitly bound", { tenantType: match.tenantType || null, isDemo: isDemoTenant(match) });

      return new Response(JSON.stringify({
        success: true,
        tenantId: match.tenantId,
        tenantName: match.tenantName || "",
        isDemo: isDemoTenant(match),
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }


    if (action === "sync-invoice-receipt" || action === "list-invoice-receipts") {
      const invoiceId = typeof body.invoice_id === "string" ? body.invoice_id : "";
      if (!invoiceId) {
        return new Response(JSON.stringify({ error: "Missing invoice_id" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const invoiceRows = await sql.query(
        `SELECT id, invoice_number, contact_name, invoice_date, reference, total, line_items, submitted_by_name, currency, receipt_pdf_url, status
         FROM invoices
         WHERE id = $1
         LIMIT 1`,
        [invoiceId],
      );
      const invoiceRecord = invoiceRows[0];
      if (!invoiceRecord) {
        return new Response(JSON.stringify({ error: "Invoice not found" }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const invoiceNumber = (invoiceRecord.invoice_number as string | null) || "";

      // For pure list action, just return existing rows without hitting Xero
      // (unless there are none yet — then fall through to sync).
      if (action === "list-invoice-receipts") {
        const existing = await listInvoicePayments(sql, invoiceId);
        if (existing.length > 0) {
          return new Response(JSON.stringify({
            success: true,
            receipts: existing,
            status: invoiceRecord.status,
          }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        // else fall through to sync
      }

      if (!invoiceNumber) {
        return new Response(JSON.stringify({ error: "Invoice number is missing" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const config = await getConfigMap(
        sql,
        [
          "xero_client_id",
          "xero_client_secret",
          "xero_access_token",
          "xero_refresh_token",
          "xero_tenant_id",
          "logo_url",
          "company_name",
          "company_ssm",
          "company_address",
        ],
      );

      if (!config.xero_access_token || !config.xero_tenant_id) {
        return new Response(JSON.stringify({ error: "Xero not connected" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let accessToken = config.xero_access_token;
      let lookup = await fetchXeroInvoiceByNumber(invoiceNumber, accessToken, config.xero_tenant_id);
      if (lookup.status === 401) {
        const refreshed = await refreshAccessToken(sql, config);
        if (!refreshed) {
          return new Response(JSON.stringify({ error: "Xero token expired. Please reconnect." }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        accessToken = refreshed.access_token;
        lookup = await fetchXeroInvoiceByNumber(invoiceNumber, accessToken, config.xero_tenant_id);
      }

      if (!lookup.invoice) {
        return new Response(JSON.stringify({ error: "Invoice not found in Xero" }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const xeroInvoice = lookup.invoice as Record<string, unknown>;
      const xeroStatus = ((xeroInvoice.Status as string) || "").toUpperCase();
      const amountPaid = Number(xeroInvoice.AmountPaid ?? 0);
      const amountDue = Number(xeroInvoice.AmountDue ?? 0);
      const isPartial = amountPaid > 0 && amountDue > 0;
      const isPaid = xeroStatus === "PAID" || (amountPaid > 0 && amountDue <= 0);

      if (!isPartial && !isPaid) {
        return new Response(JSON.stringify({ error: "No payment has been recorded for this invoice yet" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const result = await reconcileInvoicePayments({
        sql,
        invoiceId,
        invoiceRecord: {
          id: invoiceId,
          invoice_number: invoiceNumber,
          contact_name: (invoiceRecord.contact_name as string) || "—",
          invoice_date: (invoiceRecord.invoice_date as string) || "—",
          reference: (invoiceRecord.reference as string | null) || null,
          total: Number(invoiceRecord.total || 0),
          line_items: Array.isArray(invoiceRecord.line_items) ? invoiceRecord.line_items : [],
          submitted_by_name: (invoiceRecord.submitted_by_name as string) || "—",
          currency: (invoiceRecord.currency as string | null) || "RM",
        },
        xeroInvoice,
        branding: {
          logoUrl: config.logo_url || null,
          companyName: config.company_name || null,
          companySsm: config.company_ssm || null,
          companyAddress: config.company_address || null,
        },
      });

      const newStatus = result.isFullyPaid ? "paid" : "partially_paid";
      if (newStatus === "paid") {
        await sql.query(
          `UPDATE invoices
           SET status = $2,
               receipt_pdf_url = COALESCE($3, receipt_pdf_url),
               amendment_status = NULL,
               amendment_data = NULL,
               amendment_note = NULL,
               amendment_requested_by = NULL,
               amendment_requested_by_name = NULL,
               amendment_requested_at = NULL
           WHERE id = $1`,
          [invoiceId, newStatus, result.latestReceiptPath],
        );
      } else {
        await sql.query(
          `UPDATE invoices SET status = $2, receipt_pdf_url = COALESCE($3, receipt_pdf_url) WHERE id = $1`,
          [invoiceId, newStatus, result.latestReceiptPath],
        );
      }

      return new Response(JSON.stringify({
        success: true,
        receipts: result.rows,
        receipt_pdf_url: result.latestReceiptPath,
        status: newStatus,
        amount_paid: amountPaid,
        amount_due: amountDue,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }


    // ACTION: disconnect
    if (action === "disconnect") {
      await upsertConfig(sql, "xero_access_token", "");
      await upsertConfig(sql, "xero_refresh_token", "");
      await upsertConfig(sql, "xero_tenant_id", "");
      await upsertConfig(sql, "xero_tenant_name", "");
      await upsertConfig(sql, "xero_connection_id", "");
      await upsertConfig(sql, "xero_granted_scopes", "");

      return new Response(JSON.stringify({ success: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ACTION: contacts
    if (action === "contacts") {
      const config = await getConfigMap(
        sql,
        ["xero_client_id", "xero_client_secret", "xero_access_token", "xero_refresh_token", "xero_tenant_id"],
      );

      if (!config.xero_access_token || !config.xero_tenant_id) {
        return new Response(JSON.stringify({ error: "Xero not connected", contacts: [] }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let accessToken = config.xero_access_token;

      let contactsRes = await fetch(`${XERO_API_URL}/Contacts?where=ContactStatus=="ACTIVE"&order=Name`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Xero-Tenant-Id": config.xero_tenant_id,
          Accept: "application/json",
        },
      });

      if (contactsRes.status === 401) {
        const refreshed = await refreshAccessToken(sql, config);
        if (!refreshed) {
          return new Response(JSON.stringify({ error: "Xero token expired. Please reconnect.", contacts: [] }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        accessToken = refreshed.access_token;

        contactsRes = await fetch(`${XERO_API_URL}/Contacts?where=ContactStatus=="ACTIVE"&order=Name`, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Xero-Tenant-Id": config.xero_tenant_id,
            Accept: "application/json",
          },
        });
      }

      if (!contactsRes.ok) {
        const errText = await contactsRes.text();
        console.error("Xero contacts fetch failed:", errText);
        return new Response(JSON.stringify({ error: "Failed to fetch contacts", contacts: [] }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const data = await contactsRes.json();
      const contacts = (data.Contacts || []).map((c: any) => {
        const emails: string[] = [];
        const seen = new Set<string>();
        const pushEmail = (e: unknown) => {
          if (typeof e !== "string") return;
          const trimmed = e.trim();
          if (!trimmed) return;
          const key = trimmed.toLowerCase();
          if (seen.has(key)) return;
          seen.add(key);
          emails.push(trimmed);
        };
        pushEmail(c.EmailAddress);
        if (Array.isArray(c.ContactPersons)) {
          for (const p of c.ContactPersons) pushEmail(p?.EmailAddress);
        }
        return {
          id: c.ContactID,
          name: c.Name,
          emails,
        };
      });

      return new Response(JSON.stringify({ contacts }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ACTION: invoice-reminders (GET /InvoiceReminders/Settings)
    if (action === "invoice-reminders") {
      const config = await getConfigMap(
        sql,
        ["xero_client_id", "xero_client_secret", "xero_access_token", "xero_refresh_token", "xero_tenant_id"],
      );

      if (!config.xero_access_token || !config.xero_tenant_id) {
        return new Response(JSON.stringify({ error: "Xero not connected", enabled: null }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let accessToken = config.xero_access_token;
      const doFetch = (token: string) => fetch(`${XERO_API_URL}/InvoiceReminders/Settings`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "Xero-Tenant-Id": config.xero_tenant_id,
          Accept: "application/json",
        },
      });

      let res = await doFetch(accessToken);
      if (res.status === 401) {
        const refreshed = await refreshAccessToken(sql, config);
        if (!refreshed) {
          return new Response(JSON.stringify({ error: "Xero token expired. Please reconnect.", enabled: null }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        accessToken = refreshed.access_token;
        res = await doFetch(accessToken);
      }

      if (!res.ok) {
        const errText = await res.text();
        console.error("Xero invoice reminders fetch failed:", errText);
        return new Response(JSON.stringify({ error: "Failed to fetch invoice reminders settings", enabled: null }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const data = await res.json();
      const settings = Array.isArray(data?.InvoiceReminders) ? data.InvoiceReminders[0] : null;
      const enabled = settings ? !!settings.Enabled : null;

      return new Response(JSON.stringify({ enabled, settings }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ACTION: tracking-categories
    if (action === "tracking-categories") {
      const config = await getConfigMap(
        sql,
        ["xero_client_id", "xero_client_secret", "xero_access_token", "xero_refresh_token", "xero_tenant_id"],
      );

      if (!config.xero_access_token || !config.xero_tenant_id) {
        return new Response(JSON.stringify({ error: "Xero not connected", categories: [] }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let accessToken = config.xero_access_token;

      let res = await fetch(`${XERO_API_URL}/TrackingCategories`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Xero-Tenant-Id": config.xero_tenant_id,
          Accept: "application/json",
        },
      });

      if (res.status === 401) {
        const refreshed = await refreshAccessToken(sql, config);
        if (!refreshed) {
          return new Response(JSON.stringify({ error: "Xero token expired. Please reconnect.", categories: [] }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        accessToken = refreshed.access_token;
        res = await fetch(`${XERO_API_URL}/TrackingCategories`, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Xero-Tenant-Id": config.xero_tenant_id,
            Accept: "application/json",
          },
        });
      }

      if (!res.ok) {
        console.error("Xero tracking categories fetch failed:", await res.text());
        return new Response(JSON.stringify({ error: "Failed to fetch tracking categories", categories: [] }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const data = await res.json();
      const categories = (data.TrackingCategories || []).map((tc: any) => ({
        id: tc.TrackingCategoryID,
        name: tc.Name,
        options: (tc.Options || []).map((o: any) => ({
          id: o.TrackingOptionID,
          name: o.Name,
          status: o.Status,
        })),
      }));

      return new Response(JSON.stringify({ categories }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ACTION: accounts (chart of accounts)
    if (action === "accounts") {
      const config = await getConfigMap(
        sql,
        ["xero_client_id", "xero_client_secret", "xero_access_token", "xero_refresh_token", "xero_tenant_id"],
      );

      if (!config.xero_access_token || !config.xero_tenant_id) {
        return new Response(JSON.stringify({ error: "Xero not connected", accounts: [] }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let accessToken = config.xero_access_token;

      let res = await fetch(`${XERO_API_URL}/Accounts?where=Status=="ACTIVE"&order=Code`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Xero-Tenant-Id": config.xero_tenant_id,
          Accept: "application/json",
        },
      });

      if (res.status === 401) {
        const refreshed = await refreshAccessToken(sql, config);
        if (!refreshed) {
          return new Response(JSON.stringify({ error: "Xero token expired. Please reconnect.", accounts: [] }), {
            status: 401,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        accessToken = refreshed.access_token;
        res = await fetch(`${XERO_API_URL}/Accounts?where=Status=="ACTIVE"&order=Code`, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Xero-Tenant-Id": config.xero_tenant_id,
            Accept: "application/json",
          },
        });
      }

      if (!res.ok) {
        console.error("Xero accounts fetch failed:", await res.text());
        return new Response(JSON.stringify({ error: "Failed to fetch accounts", accounts: [] }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const data = await res.json();
      const accounts = (data.Accounts || []).map((a: any) => ({
        code: a.Code,
        name: a.Name,
        type: a.Type,
      }));

      return new Response(JSON.stringify({ accounts }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ACTION: list-xero-contacts — paginated/searchable contacts list (external API friendly)
    if (action === "list-xero-contacts") {
      const config = await getConfigMap(
        sql,
        ["xero_access_token", "xero_refresh_token", "xero_client_id", "xero_client_secret", "xero_tenant_id", "xero_granted_scopes"],
      );
      if (!config.xero_access_token || !config.xero_tenant_id) {
        return new Response(JSON.stringify({ error: "Xero not connected", contacts: [] }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const search = typeof body.search === "string" ? body.search.trim() : "";
      const page = Number(body.page) > 0 ? Number(body.page) : 1;

      let where = `ContactStatus=="ACTIVE"`;
      if (search) {
        const safe = search.replace(/"/g, '\\"');
        where += ` AND Name!=null AND Name.Contains("${safe}")`;
      }
      const url = `${XERO_API_URL}/Contacts?where=${encodeURIComponent(where)}&order=Name&page=${page}`;

      let accessToken = config.xero_access_token;
      let contactWriteScope = hasContactWriteScope(normalizeScopes(config.xero_granted_scopes || ""));
      let res = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}`, "Xero-Tenant-Id": config.xero_tenant_id, Accept: "application/json" },
      });
      if (res.status === 401) {
        const refreshed = await refreshAccessToken(sql, config);
        if (!refreshed) {
          return new Response(JSON.stringify({ error: "Xero token expired. Please reconnect.", contacts: [] }), {
            status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        accessToken = refreshed.access_token;
        res = await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}`, "Xero-Tenant-Id": config.xero_tenant_id, Accept: "application/json" },
        });
      }
      if (!res.ok) {
        console.error("Xero list-xero-contacts failed:", await res.text());
        return new Response(JSON.stringify({ error: "Failed to fetch contacts", contacts: [] }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const data = await res.json();
      const contacts = (data.Contacts || []).map((c: any) => ({
        id: c.ContactID,
        name: c.Name,
        email: c.EmailAddress || null,
        status: c.ContactStatus,
      }));
      return new Response(JSON.stringify({ contacts, page }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ACTION: create-xero-contact — find-or-create a Xero contact by name
    if (action === "create-xero-contact") {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name) {
        return new Response(JSON.stringify({ error: "Missing contact name" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const email = typeof body.email === "string" ? body.email.trim() : "";
      const firstName = typeof body.first_name === "string" ? body.first_name.trim() : "";
      const lastName = typeof body.last_name === "string" ? body.last_name.trim() : "";

      const config = await getConfigMap(
        sql,
        ["xero_access_token", "xero_refresh_token", "xero_client_id", "xero_client_secret", "xero_tenant_id", "xero_granted_scopes"],
      );
      if (!config.xero_access_token || !config.xero_tenant_id) {
        return new Response(JSON.stringify({ error: "Xero not connected" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let accessToken = config.xero_access_token;
      let scopeDiagnostics = getScopeDiagnostics(getGrantedScopes(accessToken), config.xero_granted_scopes);

      const safeName = name.replace(/"/g, '\\"');
      const lookupUrl = `${XERO_API_URL}/Contacts?where=${encodeURIComponent(`Name=="${safeName}"`)}`;
      const doFetch = (u: string, init?: RequestInit) => fetch(u, {
        ...(init || {}),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Xero-Tenant-Id": config.xero_tenant_id,
          Accept: "application/json",
          ...(init?.body ? { "Content-Type": "application/json" } : {}),
        },
      });

      let lookup = await doFetch(lookupUrl);
      if (lookup.status === 401) {
        const refreshed = await refreshAccessToken(sql, config);
        if (!refreshed) {
          return new Response(JSON.stringify({ error: "Xero token expired. Please reconnect." }), {
            status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        accessToken = refreshed.access_token;
        scopeDiagnostics = getScopeDiagnostics(refreshed.scopes, config.xero_granted_scopes);
        lookup = await doFetch(lookupUrl);
      }
      if (lookup.status === 401 || lookup.status === 403) {
        const correlationId = lookup.headers.get("x-correlation-id") || lookup.headers.get("xero-correlation-id");
        const errText = await lookup.text();
        console.error("Xero create-xero-contact lookup unauthorized:", { correlationId, body: errText });
        return contactAuthorizationErrorResponse(scopeDiagnostics, errText, "lookup", correlationId);
      }
      if (lookup.ok) {
        const lj = await lookup.json();
        const existing = (lj.Contacts || [])[0];
        if (existing) {
          return new Response(JSON.stringify({
            contact: { id: existing.ContactID, name: existing.Name, email: existing.EmailAddress || null },
            created: false,
          }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
      }

      const payload: Record<string, unknown> = { Name: name };
      if (email) payload.EmailAddress = email;
      if (firstName) payload.FirstName = firstName;
      if (lastName) payload.LastName = lastName;

      const createRes = await doFetch(`${XERO_API_URL}/Contacts`, {
        method: "POST",
        body: JSON.stringify({ Contacts: [payload] }),
      });
      if (createRes.status === 401 || createRes.status === 403) {
        let correlationId = createRes.headers.get("x-correlation-id") || createRes.headers.get("xero-correlation-id");
        const errText = await createRes.text();
        let latestErrText = errText;
        console.error("Xero create-xero-contact unauthorized:", { correlationId, body: errText });
        const refreshed = await refreshAccessToken(sql, config);
        if (refreshed) {
          accessToken = refreshed.access_token;
          scopeDiagnostics = getScopeDiagnostics(refreshed.scopes, config.xero_granted_scopes);
          const retryRes = await doFetch(`${XERO_API_URL}/Contacts`, {
            method: "POST",
            body: JSON.stringify({ Contacts: [payload] }),
          });
          if (retryRes.ok) {
            const cj = await retryRes.json();
            const created = (cj.Contacts || [])[0];
            return new Response(JSON.stringify({
              contact: created ? { id: created.ContactID, name: created.Name, email: created.EmailAddress || null } : null,
              created: true,
            }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
          }
          correlationId = retryRes.headers.get("x-correlation-id") || retryRes.headers.get("xero-correlation-id") || correlationId;
          const retryErrText = await retryRes.text();
          latestErrText = retryErrText;
          console.error("Xero create-xero-contact retry failed:", { correlationId, body: retryErrText });
        }
        return contactAuthorizationErrorResponse(scopeDiagnostics, latestErrText, "create", correlationId);
      }
      if (!createRes.ok) {
        const errText = await createRes.text();
        console.error("Xero create-xero-contact failed:", errText);
        return new Response(JSON.stringify({ error: "Failed to create contact", detail: errText }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const cj = await createRes.json();
      const created = (cj.Contacts || [])[0];
      return new Response(JSON.stringify({
        contact: created ? { id: created.ContactID, name: created.Name, email: created.EmailAddress || null } : null,
        created: true,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    return new Response(JSON.stringify({ error: "Unknown action" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("Xero function error:", err);
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
