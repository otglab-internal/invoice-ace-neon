import { neon } from "npm:@neondatabase/serverless";
import { getSmtpConfig, getSandboxTestEmail, sendEmailViaSMTP, buildApprovalEmailHtml, buildApprovedEmailHtml } from "../_shared/email-utils.ts";
import { buildPdfAttachment, fetchPdfBase64FromR2 } from "../_shared/pdf-artifacts.ts";
import { authenticate as fgAuthenticate } from "../_shared/auth.ts";
import { pushInvoiceToXero } from "../_shared/xero-invoice.ts";
import { loadActor } from "../_shared/actor.ts";
import { canSeeInvoice, permissionsFor } from "../_shared/access.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Max-Age": "86400",
};


const ORG_DB_MAP: Record<string, { prod: string; sb: string }> = {
  otg_lab: { prod: "DATABASE_URL_OTG_PROD", sb: "DATABASE_URL_OTG_SB" },
  stridekidz: { prod: "DATABASE_URL_SK_PROD", sb: "DATABASE_URL_SK_SB" },
};

function getDb(req: Request, orgId?: string) {
  const env = req.headers.get("x-environment")?.trim() || "production";
  const isProd = env === "production";
  const org = orgId || req.headers.get("x-org-id") || "";
  const mapping = ORG_DB_MAP[org];

  let url: string | undefined;
  if (mapping) {
    url = Deno.env.get(isProd ? mapping.prod : mapping.sb);
  }
  if (!url) {
    url = isProd ? Deno.env.get("DATABASE_URL_PROD") : Deno.env.get("DATABASE_URL_DEV");
  }
  if (!url) {
    throw new Error(`No database connection configured for org="${org}" env="${env}"`);
  }
  return neon(url);
}

// Auth: delegates to Federated Gateway helper.
// Accepts x-api-key OR session token (x-app-jwt / Authorization Bearer).
// Returns a Principal with { id, role, email, allowedSystems } or null.
// Staff actions: a staff sign-in for this org + environment. System keys are
// only accepted on api-submit / api-get.
async function authenticate(req: Request, orgId: string) {
  return await fgAuthenticate(req, { orgId, sessionOnly: true });
}

// External-system endpoints (api-submit / api-get): the caller must present a
// valid Federated Gateway API key (or a staff session) for the exact org +
// environment the request acts on. Without this, anyone could create
// AUTHORISED invoices in Xero.
async function authenticateExternal(req: Request, bodyOrgId: unknown) {
  const orgId = (typeof bodyOrgId === "string" && bodyOrgId) || req.headers.get("x-org-id") || "";
  const environment = req.headers.get("x-environment") || "production";
  return await fgAuthenticate(req, { orgId, environment });
}

function externalUnauthorized() {
  return new Response(JSON.stringify({
    error: "Missing or invalid API key. Send your system API key in the x-api-key header; it must be valid for this org and environment and allowed to act on this invoice system.",
    code: "unauthorized",
  }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

const jsonRes = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

// Load an invoice from the database and check the caller may act on it.
// Staff sessions are held to their role, tags and ownership; a system API key
// acts for the whole organisation it was issued to. The row always comes from
// the database — never from the request body.
async function loadInvoiceFor(
  sql: any,
  claims: { kind: string; id: string; role: string; name: string; raw: Record<string, unknown> },
  invoiceId: unknown,
  need: "view" | "approve" = "view",
): Promise<{ row: any } | { res: Response }> {
  if (typeof invoiceId !== "string" || !invoiceId) return { res: jsonRes({ error: "invoice id is required" }, 400) };
  const rows = await sql.query(`SELECT * FROM invoices WHERE id = $1 LIMIT 1`, [invoiceId]);
  if (!rows || rows.length === 0) return { res: jsonRes({ error: "Invoice not found" }, 404) };
  if (claims.kind === "session") {
    const actor = await loadActor(sql, claims as any);
    if (!canSeeInvoice(actor, rows[0])) return { res: jsonRes({ error: "You do not have access to this invoice", code: "forbidden" }, 403) };
    if (need === "approve" && !permissionsFor(actor).isApprover) {
      return { res: jsonRes({ error: "Only approvers can do this", code: "forbidden" }, 403) };
    }
  }
  return { row: rows[0] };
}

// Invoices are pushed straight to Xero via ../_shared/xero-invoice.ts, which
// reads the Xero connection bound to this org + environment slice.


Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const { action, org_id: rawOrgId, ...body } = await req.json();

    // Resolve the org ONCE to a single string. The same value is used for
    // the key/session check, the database and the Xero push, so a key valid
    // for one org can never act on another.
    if (rawOrgId !== undefined && rawOrgId !== null && typeof rawOrgId !== "string") {
      return new Response(JSON.stringify({ error: '"org_id" must be a string', code: "invalid_org_id" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const bodyOrgId: string = (rawOrgId as string | undefined)?.trim() || req.headers.get("x-org-id")?.trim() || "";

    // ping / health — canary probes; no auth required, always returns ok
    if (action === "ping" || action === "health") {
      return new Response(
        JSON.stringify({ ok: true, service: "invoices", action, timestamp: new Date().toISOString() }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // api-submit — external system invoice push. Requires x-api-key (or a staff session).
    if (action === "api-submit") {
      const apiPrincipal = await authenticateExternal(req, bodyOrgId);
      if (!apiPrincipal) return externalUnauthorized();
      const { system_id, user_id, user_name, user_email, contact_id, contact_name, invoice_date, reference, line_items, source_system, source_system_name, callback_url, currency: bodyCurrency } = body;
      // External API submissions are always treated as free-text — templates are a UI-only concept.
      const template_id = null;

      // Currency: accept SGD or MYR (case-insensitive). Normalize to canonical storage form
      // matching the global setting style ("SGD$" or "RM"). If omitted, fall back to global_config.
      let resolvedCurrency: string | null = null;
      if (bodyCurrency !== undefined && bodyCurrency !== null && bodyCurrency !== "") {
        const raw = String(bodyCurrency).trim().toUpperCase().replace(/[^A-Z]/g, "");
        if (raw === "SGD") resolvedCurrency = "SGD$";
        else if (raw === "MYR" || raw === "RM") resolvedCurrency = "RM";
        else {
          return new Response(JSON.stringify({ error: "currency must be 'SGD' or 'MYR'" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }

      // Validate callback_url if provided — must be http(s)
      const callbackUrlClean = typeof callback_url === "string" ? callback_url.trim() : "";
      if (callbackUrlClean && !/^https?:\/\//i.test(callbackUrlClean)) {
        return new Response(JSON.stringify({ error: "callback_url must start with http:// or https://" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Normalise source identifiers (external system that pushed this invoice, e.g. "OPENTEXT-001" / "Open Text")
      const sourceSystemId = typeof source_system === "string" ? source_system.trim() : "";
      const sourceSystemName = typeof source_system_name === "string" ? source_system_name.trim() : "";
      const sourceLabel = sourceSystemName || sourceSystemId || "";

      const missing: string[] = [];
      if (!system_id) missing.push("system_id");
      if (!user_id) missing.push("user_id");
      if (!contact_name) missing.push("contact_name");
      if (!invoice_date) missing.push("invoice_date");
      if (!line_items || !Array.isArray(line_items) || line_items.length === 0) missing.push("line_items");

      if (missing.length > 0) {
        return new Response(JSON.stringify({ error: `Missing required fields: ${missing.join(", ")}` }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Normalize line items to match in-app invoice JSON shape: in-app uses `account`
      // (the Xero account code) while external API callers historically send `account_code`
      // or `accountCode`. Standardize on `account` and drop the alternates so downstream
      // payloads (n8n -> Xero) are identical to in-app invoices.
      for (const li of line_items) {
        if (li && typeof li === "object") {
          const acct = li.account ?? li.account_code ?? li.accountCode ?? "";
          li.account = typeof acct === "string" ? acct : String(acct ?? "");
          delete li.account_code;
          delete li.accountCode;
        }
      }

      const total = line_items.reduce((sum: number, li: any) => sum + (Number(li.quantity) || 0) * (Number(li.cost) || 0), 0);
      const orgIdResolved = bodyOrgId || req.headers.get("x-org-id") || "";
      const envResolved = req.headers.get("x-environment") || "production";

      // Validate org explicitly so external callers get a clear 400 instead of a generic 500
      if (!orgIdResolved || !ORG_DB_MAP[orgIdResolved]) {
        return new Response(JSON.stringify({
          error: `Missing or unknown org. Pass "org_id" in the body (or "x-org-id" header). Allowed values: ${Object.keys(ORG_DB_MAP).join(", ")}.`,
          received_org_id: orgIdResolved || null,
          received_environment: envResolved,
        }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let dbSql;
      try {
        dbSql = getDb(req, orgIdResolved);
      } catch (dbErr) {
        console.error("api-submit: getDb failed:", dbErr);
        return new Response(JSON.stringify({
          error: `Database not configured for org="${orgIdResolved}" env="${envResolved}".`,
        }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // --- Resolve submitter email ---
      // Priority: explicit user_email in payload → live get-users-proxy lookup by system_id.
      // Never insert with empty email — payment notifications depend on it.
      let resolvedEmail = (typeof user_email === "string" ? user_email.trim() : "");
      const baseName = (typeof user_name === "string" ? user_name.trim() : "") || `API:${user_id}`;
      let resolvedName = baseName;

      if (!resolvedEmail || !user_name) {
        try {
          const proxyUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/get-users-proxy?environment=${encodeURIComponent(envResolved)}&org_id=${encodeURIComponent(orgIdResolved)}`;
          const proxyRes = await fetch(proxyUrl, {
            headers: {
              apikey: Deno.env.get("SUPABASE_ANON_KEY") || "",
              Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || ""}`,
              "x-org-id": orgIdResolved,
              "x-environment": envResolved,
            },
          });
          if (proxyRes.ok) {
            const json = await proxyRes.json();
            const users = Array.isArray(json?.data) ? json.data : [];
            const match = users.find((u: any) => u?.id === system_id);
            if (match) {
              if (!resolvedEmail && typeof match.email === "string") resolvedEmail = match.email.trim();
              if (!user_name && typeof match.name === "string" && match.name.trim()) resolvedName = match.name.trim();
            }
          } else {
            console.warn(`api-submit: get-users-proxy returned ${proxyRes.status}`);
          }
        } catch (lookupErr) {
          console.error("api-submit: user lookup failed:", lookupErr);
        }
      }

      if (!resolvedEmail) {
        return new Response(JSON.stringify({
          error: "Could not resolve submitter email. Pass user_email in the payload or ensure system_id has a registered email in the auth system.",
        }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // --- Determine requires_approval (honor user flags + template) ---
      // External CRMs push their own opaque session-shaped `system_id` (e.g. "sb_...")
      // which does NOT match the auth-app UUID stored in user_approval_flags. Match on
      // (a) system_id as-passed, (b) resolved user name (case-insensitive), and
      // (c) resolved email → staff_centre_assignments.system_id bridge so a flagged
      // user is honored regardless of which identifier the caller sent.
      let requiresApproval = false;
      try {
        const flagRows = await dbSql`
          SELECT requires_approval FROM user_approval_flags
          WHERE requires_approval = true
            AND (
              system_id = ${system_id}
              OR lower(user_name) = lower(${resolvedName})
              OR system_id IN (
                SELECT system_id FROM staff_centre_assignments
                WHERE lower(user_name) = lower(${resolvedName})
              )
            )
          LIMIT 1
        `;
        if (flagRows[0]?.requires_approval === true) requiresApproval = true;
      } catch (e) {
        console.warn("api-submit: user_approval_flags lookup failed:", e);
      }
      if (!requiresApproval && template_id) {
        try {
          const tplRows = await dbSql`SELECT requires_approval FROM invoice_templates WHERE id = ${template_id} LIMIT 1`;
          if (tplRows[0]?.requires_approval === true) requiresApproval = true;
        } catch (e) {
          console.warn("api-submit: invoice_templates lookup failed:", e);
        }
      }
      const initialStatus = requiresApproval ? "pending_approval" : "approved";

      // Append source-system suffix to submitter name so it's visible everywhere the name shows up
      const finalSubmitterName = sourceLabel ? `${resolvedName} (via ${sourceLabel})` : resolvedName;

      // Make sure the callback_url + currency columns exist (older tenant DBs may predate them).
      try { await dbSql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS callback_url TEXT`; } catch (e) { console.warn("api-submit: ensure callback_url column failed:", e); }
      try { await dbSql`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS currency TEXT`; } catch (e) { console.warn("api-submit: ensure currency column failed:", e); }

      // If caller did not specify currency, fall back to org's global_config.currency (or "RM")
      if (!resolvedCurrency) {
        try {
          const cfgRows = await dbSql`SELECT value FROM global_config WHERE key = 'currency' LIMIT 1`;
          const cfgVal = (cfgRows[0]?.value || "").toString().trim();
          resolvedCurrency = cfgVal || "RM";
        } catch (e) {
          console.warn("api-submit: currency global_config lookup failed:", e);
          resolvedCurrency = "RM";
        }
      }

      const dueDaysAllowed = [7, 14, 28, 60];
      const dueDaysVal = dueDaysAllowed.includes(Number(body.due_days)) ? Number(body.due_days) : 7;

      const cpInput = Array.isArray(body.contact_persons) ? body.contact_persons : [];
      const result = await dbSql`
        INSERT INTO invoices (contact_id, contact_name, invoice_date, reference, line_items, total, submitted_by_system_id, submitted_by_name, submitted_by_email, template_id, requires_approval, status, callback_url, currency, send_to_client, due_days, contact_persons)
        VALUES (${contact_id || '__new__'}, ${contact_name}, ${invoice_date}, ${reference || ''}, ${JSON.stringify(line_items)}::jsonb, ${total}, ${system_id}, ${finalSubmitterName}, ${resolvedEmail}, ${template_id || null}, ${requiresApproval}, ${initialStatus}, ${callbackUrlClean || null}, ${resolvedCurrency}, ${body.send_to_client === true}, ${dueDaysVal}, ${JSON.stringify(cpInput)}::jsonb)
        RETURNING *
      `;
      const created = result[0];

      // Log — include source system info in details so audit trail captures origin
      const logDetails = {
        ...created,
        source_system: sourceSystemId || null,
        source_system_name: sourceSystemName || null,
      };
      await dbSql`
        INSERT INTO invoice_logs (invoice_id, action_type, source, performed_by, performed_by_name, details)
        VALUES (${created.id}, ${'request'}, ${sourceLabel ? `api:${sourceSystemId || sourceSystemName}` : 'api'}, ${user_id}, ${'API:' + user_id}, ${JSON.stringify(logDetails)}::jsonb)
      `;

      // If auto-approved (no approval required), create the invoice directly in the
      // Xero organisation bound to this org + environment.
      let xeroResult: Awaited<ReturnType<typeof pushInvoiceToXero>> | null = null;
      if (!created.requires_approval && created.status === "approved") {
        try {
          xeroResult = await pushInvoiceToXero({
            sql: dbSql,
            invoiceId: created.id,
            orgId: orgIdResolved,
            environment: envResolved,
          });
          if (xeroResult.ok) {
            console.log(`api-submit: invoice ${created.id} created in Xero as ${xeroResult.invoiceNumber} (tenant ${xeroResult.tenantId})`);
          } else {
            console.error(`api-submit: Xero push failed for ${created.id}:`, xeroResult.error, xeroResult.detail);
          }
        } catch (xeroErr) {
          console.error("api-submit: Xero push threw:", xeroErr);
          xeroResult = { ok: false, error: (xeroErr as Error).message };
        }
      }

      // Send approval notice emails to configured addresses
      if (created.requires_approval) {
        try {
          const approvalNoticeRows = await dbSql`SELECT value FROM global_config WHERE key = 'approval_notice_emails' LIMIT 1`;
          const approvalNoticeEmails = (approvalNoticeRows[0]?.value || "").split(",").map((e: string) => e.trim()).filter(Boolean);
          
          if (approvalNoticeEmails.length > 0) {
            const smtpConfig = await getSmtpConfig(dbSql);
            if (smtpConfig) {
              // Sandbox override
              const environment = req.headers.get("x-environment") || "production";
              const sandboxEmail = environment === "sandbox" ? await getSandboxTestEmail(dbSql) : null;
              const recipients = sandboxEmail ? [sandboxEmail] : approvalNoticeEmails;
              
              const htmlBody = buildApprovalEmailHtml(created);
              await sendEmailViaSMTP(smtpConfig, recipients, `Invoice Requires Approval – ${created.contact_name}`, htmlBody);
              
              // Log email sent
              await dbSql`
                INSERT INTO activity_logs (action_type, category, performed_by, performed_by_name, details)
                VALUES ('email_sent', 'email', 'system', 'System', ${JSON.stringify({
                  type: 'approval_notice',
                  recipients,
                  invoice_id: created.id,
                  contact_name: created.contact_name,
                  total: created.total,
                })}::jsonb)
              `;
              console.log(`invoices: Approval notice email sent to ${recipients.join(", ")} for invoice ${created.id}`);
            }
          }
        } catch (emailErr) {
          console.error("invoices: Failed to send approval notice email:", emailErr);
        }
      }

      return new Response(JSON.stringify({
        success: true,
        invoice_id: created.id,
        status: created.status,
        requires_approval: created.requires_approval,
        total: created.total,
        ...(xeroResult
          ? {
              xero: {
                pushed: xeroResult.ok,
                invoice_number: xeroResult.invoiceNumber ?? null,
                xero_invoice_id: xeroResult.xeroInvoiceId ?? null,
                tenant_id: xeroResult.tenantId ?? null,
                tenant_name: xeroResult.tenantName ?? null,
                emailed: xeroResult.emailed ?? false,
                error: xeroResult.ok ? null : xeroResult.error ?? null,
              },
            }
          : {}),
      }), {
        status: 201,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // api-get — external system invoice fetch. Requires x-api-key (or a staff session).
    // Returns invoice metadata + INV PDF as base64 inline.
    // Receipt PDFs are generated client-side only and never persisted, so they are not returned.
    if (action === "api-get") {
      const apiPrincipal = await authenticateExternal(req, bodyOrgId);
      if (!apiPrincipal) return externalUnauthorized();
      const { invoice_id } = body;

      if (!invoice_id || typeof invoice_id !== "string") {
        return new Response(JSON.stringify({
          error: "Missing required field: invoice_id (the UUID returned by api-submit)",
        }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const orgIdResolved = bodyOrgId || req.headers.get("x-org-id") || "";
      const envResolved = req.headers.get("x-environment") || "production";

      if (!orgIdResolved || !ORG_DB_MAP[orgIdResolved]) {
        return new Response(JSON.stringify({
          error: `Missing or unknown org. Pass "org_id" in the body (or "x-org-id" header). Allowed values: ${Object.keys(ORG_DB_MAP).join(", ")}.`,
          received_org_id: orgIdResolved || null,
          received_environment: envResolved,
        }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let dbSql;
      try {
        dbSql = getDb(req, orgIdResolved);
      } catch (dbErr) {
        console.error("api-get: getDb failed:", dbErr);
        return new Response(JSON.stringify({
          error: `Database not configured for org="${orgIdResolved}" env="${envResolved}".`,
        }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const rows = await dbSql`SELECT * FROM invoices WHERE id = ${invoice_id} LIMIT 1`;
      if (!rows[0]) {
        return new Response(JSON.stringify({ error: `Invoice not found: ${invoice_id}` }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const invoice = rows[0];

      const invoicePdfResult = await fetchPdfBase64FromR2(invoice.invoice_pdf_url || null);
      const receiptPdfResult = await fetchPdfBase64FromR2(invoice.receipt_pdf_url || null);

      return new Response(JSON.stringify({
        success: true,
        invoice: {
          id: invoice.id,
          invoice_number: invoice.invoice_number,
          status: invoice.status,
          contact_id: invoice.contact_id,
          contact_name: invoice.contact_name,
          invoice_date: invoice.invoice_date,
          reference: invoice.reference,
          line_items: invoice.line_items,
          total: invoice.total,
          requires_approval: invoice.requires_approval,
          submitted_by_system_id: invoice.submitted_by_system_id,
          submitted_by_name: invoice.submitted_by_name,
          submitted_by_email: invoice.submitted_by_email,
          approved_by: invoice.approved_by,
          approved_at: invoice.approved_at,
          approval_note: invoice.approval_note,
          created_at: invoice.created_at,
        },
        invoice_pdf: buildPdfAttachment(`${invoice.invoice_number || invoice.id}.pdf`, invoicePdfResult.base64),
        invoice_pdf_error: invoicePdfResult.error,
        receipt_pdf: buildPdfAttachment(`Receipt_${invoice.invoice_number || invoice.id}.pdf`, receiptPdfResult.base64),
        receipt_pdf_error: receiptPdfResult.error,
      }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // notify-amendment — pushes the amended invoice straight to Xero (updates the
    // existing Xero invoice in place when we already know its InvoiceID).
    if (action === "notify-amendment") {
      const claims = await authenticate(req, bodyOrgId);
      if (!claims) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { invoice } = body;
      const invoiceId = invoice?.id;
      if (!invoiceId) {
        return new Response(JSON.stringify({ error: "invoice.id is required" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const orgId = bodyOrgId || req.headers.get("x-org-id") || "";
      const environment = req.headers.get("x-environment") || "production";

      const amendSql = getDb(req, orgId);
      const amendLoaded = await loadInvoiceFor(amendSql, claims, invoiceId, "approve");
      if ("res" in amendLoaded) return amendLoaded.res;
      if (amendLoaded.row.amendment_status !== "approved") {
        return jsonRes({ error: "This invoice has no approved amendment to send to Xero", code: "not_approved" }, 409);
      }

      const result = await pushInvoiceToXero({
        sql: amendSql,
        invoiceId,
        orgId,
        environment,
        mode: "amend",
      });

      if (!result.ok) {
        return new Response(JSON.stringify({
          error: result.error || "Failed to update the invoice in Xero.",
          code: result.code,
          detail: result.detail,
          xero_correlation_id: result.correlationId ?? null,
        }), {
          status: 502,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({
        success: true,
        invoice_number: result.invoiceNumber ?? null,
        xero_invoice_id: result.xeroInvoiceId ?? null,
        tenant_name: result.tenantName ?? null,
        emailed: result.emailed ?? false,
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // notify-approval — creates the approved invoice directly in Xero
    if (action === "notify-approval") {
      const claims = await authenticate(req, bodyOrgId);
      if (!claims) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { invoice } = body;
      const invoiceId = invoice?.id;
      if (!invoiceId) {
        return new Response(JSON.stringify({ error: "invoice.id is required" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const orgId = bodyOrgId || req.headers.get("x-org-id") || "";
      const environment = req.headers.get("x-environment") || "production";

      const pushSql = getDb(req, orgId);
      const pushLoaded = await loadInvoiceFor(pushSql, claims, invoiceId);
      if ("res" in pushLoaded) return pushLoaded.res;
      // Never send an invoice that is still waiting for approval, or was rejected.
      if (!["approved", "submitted", "pushed"].includes(String(pushLoaded.row.status))) {
        return jsonRes({ error: "This invoice has not been approved, so it cannot be sent to Xero", code: "not_approved" }, 409);
      }

      const result = await pushInvoiceToXero({
        sql: pushSql,
        invoiceId,
        orgId,
        environment,
      });

      if (!result.ok) {
        return new Response(JSON.stringify({
          error: result.error || "Failed to create the invoice in Xero.",
          code: result.code,
          detail: result.detail,
          xero_correlation_id: result.correlationId ?? null,
        }), {
          status: 502,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({
        success: true,
        invoice_number: result.invoiceNumber ?? null,
        xero_invoice_id: result.xeroInvoiceId ?? null,
        tenant_name: result.tenantName ?? null,
        emailed: result.emailed ?? false,
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }


    // send-approval-email — re-enabled, sends to configured approval_notice_emails
    if (action === "send-approval-email") {
      const claims = await authenticate(req, bodyOrgId);
      if (!claims) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const orgId = bodyOrgId || req.headers.get("x-org-id") || "";
      const environment = req.headers.get("x-environment") || "production";
      const dbSql = getDb(req, orgId);
      // The email is built from the stored invoice, not from what the browser sends.
      const emailLoaded = await loadInvoiceFor(dbSql, claims, body.invoiceId ?? body.invoice?.id);
      if ("res" in emailLoaded) return emailLoaded.res;
      const invoice = emailLoaded.row;

      try {
        const approvalNoticeRows = await dbSql`SELECT value FROM global_config WHERE key = 'approval_notice_emails' LIMIT 1`;
        const approvalNoticeEmails = (approvalNoticeRows[0]?.value || "").split(",").map((e: string) => e.trim()).filter(Boolean);

        if (approvalNoticeEmails.length === 0) {
          return new Response(JSON.stringify({ success: true, message: "No approval notice emails configured" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const smtpConfig = await getSmtpConfig(dbSql);
        if (!smtpConfig) {
          return new Response(JSON.stringify({ success: true, message: "SMTP not configured" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const sandboxEmail = environment === "sandbox" ? await getSandboxTestEmail(dbSql) : null;
        const recipients = sandboxEmail ? [sandboxEmail] : approvalNoticeEmails;

        const htmlBody = buildApprovalEmailHtml(invoice);
        await sendEmailViaSMTP(smtpConfig, recipients, `Invoice Requires Approval – ${invoice.contact_name || "N/A"}`, htmlBody);

        await dbSql`
          INSERT INTO activity_logs (action_type, category, performed_by, performed_by_name, details)
          VALUES ('email_sent', 'email', 'system', 'System', ${JSON.stringify({
            type: 'approval_notice',
            recipients,
            invoice_id: invoice.id,
            contact_name: invoice.contact_name,
          })}::jsonb)
        `;

        return new Response(JSON.stringify({ success: true, sent_to: recipients }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      } catch (emailErr) {
        console.error("invoices: send-approval-email error:", emailErr);
        return new Response(JSON.stringify({ error: "Failed to send the email" }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // send-approved-email — sends to configured approved_invoice_emails after approval
    if (action === "send-approved-email") {
      const claims = await authenticate(req, bodyOrgId);
      if (!claims) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const orgId = bodyOrgId || req.headers.get("x-org-id") || "";
      const environment = req.headers.get("x-environment") || "production";
      const dbSql = getDb(req, orgId);
      // The email is built from the stored invoice, not from what the browser sends.
      const emailLoaded = await loadInvoiceFor(dbSql, claims, body.invoiceId ?? body.invoice?.id);
      if ("res" in emailLoaded) return emailLoaded.res;
      const invoice = emailLoaded.row;

      console.log(`invoices: [SEND-APPROVED-EMAIL] Starting for invoice ${invoice?.id}, org=${orgId}, env=${environment}`);

      try {
        const approvedEmailRows = await dbSql`SELECT value FROM global_config WHERE key = 'approved_invoice_emails' LIMIT 1`;
        console.log(`invoices: [SEND-APPROVED-EMAIL] approved_invoice_emails config:`, JSON.stringify(approvedEmailRows));
        const approvedEmails = (approvedEmailRows[0]?.value || "").split(",").map((e: string) => e.trim()).filter(Boolean);

        if (approvedEmails.length === 0) {
          console.warn(`invoices: [SEND-APPROVED-EMAIL] No approved_invoice_emails configured`);
          return new Response(JSON.stringify({ success: true, message: "No approved invoice emails configured" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const smtpConfig = await getSmtpConfig(dbSql);
        console.log(`invoices: [SEND-APPROVED-EMAIL] SMTP config found: ${smtpConfig ? 'YES' : 'NO'}`);
        if (!smtpConfig) {
          return new Response(JSON.stringify({ success: true, message: "SMTP not configured" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const sandboxEmail = environment === "sandbox" ? await getSandboxTestEmail(dbSql) : null;
        const recipients = sandboxEmail ? [sandboxEmail] : approvedEmails;
        console.log(`invoices: [SEND-APPROVED-EMAIL] Sending to:`, recipients);

        const htmlBody = buildApprovedEmailHtml(invoice);
        await sendEmailViaSMTP(smtpConfig, recipients, `Invoice Approved – ${invoice.invoice_number || "N/A"} – ${invoice.contact_name || "N/A"}`, htmlBody);
        console.log(`invoices: [SEND-APPROVED-EMAIL] Email sent successfully`);

        await dbSql`
          INSERT INTO activity_logs (action_type, category, performed_by, performed_by_name, details, org_id, environment)
          VALUES ('email_sent', 'email', 'system', 'System', ${JSON.stringify({
            type: 'approved_invoice',
            recipients,
            invoice_id: invoice.id,
            contact_name: invoice.contact_name,
            total: invoice.total,
          })}::jsonb, ${orgId}, ${environment})
        `;

        return new Response(JSON.stringify({ success: true, sent_to: recipients }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      } catch (emailErr) {
        console.error("invoices: [SEND-APPROVED-EMAIL] error:", emailErr);
        return new Response(JSON.stringify({ error: "Failed to send the email" }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // All other actions require authentication
    const claims = await authenticate(req, bodyOrgId);
    if (!claims) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const sql = getDb(req, bodyOrgId);
    const userId = claims.id as string;

    // The old generic actions (create, list, get, approve, reject, stats,
    // contacts) were removed: the app never used them and they applied no
    // role or ownership rules. Use api-submit / api-get, or the app itself.
    void sql; void userId;

    return new Response(JSON.stringify({ error: "Unknown action" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("Invoices error:", msg, err instanceof Error ? err.stack : "");
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
