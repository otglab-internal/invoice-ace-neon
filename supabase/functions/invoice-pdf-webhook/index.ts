import { neon } from "https://esm.sh/@neondatabase/serverless@0.9.0";
import { uploadToR2, getR2PresignedUrl } from "../_shared/r2-utils.ts";
import { dispatchApiPush } from "../_shared/api-push.ts";
import { stripPdfProtection } from "../_shared/pdf-strip.ts";
import { authenticate } from "../_shared/auth.ts";
import { isInvoiceId, isInvoiceNumber, isSafePdfPath, looksLikePdf } from "../_shared/pdf-path.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-api-key, x-app-jwt, x-session-token, x-client-info, apikey, content-type, x-environment, x-org-id, x-invoice-id, x-invoice-number, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const ORG_DB_MAP: Record<string, { prod: string; sb: string }> = {
  otg_lab:     { prod: "DATABASE_URL_OTG_PROD", sb: "DATABASE_URL_OTG_SB" },
  stridekidz:  { prod: "DATABASE_URL_SK_PROD",  sb: "DATABASE_URL_SK_SB" },
};

function getDbUrl(orgId: string, environment: string): string {
  const isProd = environment === "production";
  const mapping = ORG_DB_MAP[orgId];
  if (mapping) {
    return Deno.env.get(isProd ? mapping.prod : mapping.sb) || "";
  }
  return Deno.env.get(isProd ? "DATABASE_URL_PROD" : "DATABASE_URL_DEV") || "";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  // Handle GET requests for presigned URL generation
  if (req.method === "GET") {
    try {
      const url = new URL(req.url);
      const storagePath = url.searchParams.get("path");
      const json = (body: unknown, status: number) =>
        new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

      // 1. Caller must be a signed-in staff member or a system with a valid
      //    API key for this org + environment.
      const orgId = req.headers.get("x-org-id")?.trim() || "";
      const environment = req.headers.get("x-environment")?.trim() || "production";
      const principal = await authenticate(req, { orgId, environment });
      if (!principal) {
        return json({ error: "Please sign in again to open this PDF.", code: "unauthorized" }, 401);
      }

      // 2. Only a clean PDF key — never the bucket root or a traversal path.
      if (!isSafePdfPath(storagePath)) {
        return json({ error: "Invalid PDF path", code: "invalid_path" }, 400);
      }

      // 3. The file must belong to an invoice in the caller's org + environment.
      const dbUrl = ORG_DB_MAP[orgId] ? getDbUrl(orgId, environment) : "";
      if (!dbUrl) return json({ error: "Unknown organisation", code: "invalid_org" }, 400);
      const sql = neon(dbUrl);
      let owned = false;
      const invRows = await sql`
        SELECT 1 FROM invoices
        WHERE invoice_pdf_url = ${storagePath} OR receipt_pdf_url = ${storagePath} LIMIT 1` as unknown[];
      owned = invRows.length > 0;
      if (!owned) {
        try {
          const payRows = await sql`
            SELECT 1 FROM invoice_payments WHERE receipt_pdf_url = ${storagePath} LIMIT 1` as unknown[];
          owned = payRows.length > 0;
        } catch (_e) {
          // invoice_payments table not created yet in this tenant
        }
      }
      if (!owned) return json({ error: "PDF not found", code: "not_found" }, 404);

      const signedUrl = await getR2PresignedUrl(storagePath, 300);
      return json({ signedUrl }, 200);
    } catch (err) {
      console.error("invoice-pdf-webhook GET error:", err);
      return new Response(JSON.stringify({ error: "Could not prepare the PDF link" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  }

  try {
    const contentType = req.headers.get("content-type") || "";
    const url = new URL(req.url);

    let invoiceId: string | null = null;
    let pdfBlob: Blob | null = null;
    let pdfFilename = "invoice.pdf";
    let orgId = req.headers.get("x-org-id") || url.searchParams.get("org_id") || "";
    let environment = req.headers.get("x-environment") || url.searchParams.get("environment") || "production";

    if (contentType.includes("multipart/form-data")) {
      const formData = await req.formData();
      invoiceId = formData.get("invoice_id") as string;
      orgId = orgId || (formData.get("org_id") as string) || "";
      environment = environment || (formData.get("environment") as string) || "production";
      const file = formData.get("pdf") as File | null;
      if (file) {
        pdfBlob = file;
        pdfFilename = file.name || "invoice.pdf";
      }
    } else if (contentType.includes("application/json")) {
      const body = await req.json();
      invoiceId = body.invoice_id;
      orgId = orgId || body.org_id || "";
      environment = environment || body.environment || "production";
      if (body.pdf_base64) {
        const binaryStr = atob(body.pdf_base64);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
        pdfBlob = new Blob([bytes], { type: "application/pdf" });
        pdfFilename = body.filename || "invoice.pdf";
      }
    } else if (contentType.includes("application/pdf") || contentType.includes("application/octet-stream")) {
      invoiceId = req.headers.get("x-invoice-id") || url.searchParams.get("invoice_id");

      const buffer = await req.arrayBuffer();
      pdfBlob = new Blob([buffer], { type: "application/pdf" });
      pdfFilename = "invoice.pdf";
    } else {
      return new Response(JSON.stringify({ error: "Unsupported content type" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const json = (body: unknown, status: number) =>
      new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

    orgId = String(orgId || "").trim();
    environment = String(environment || "production").trim();
    if (!ORG_DB_MAP[orgId] || !["production", "sandbox"].includes(environment)) {
      return json({ error: "Unknown organisation or environment", code: "invalid_org" }, 400);
    }

    // 1. Only a system with a valid API key for this org + environment may
    //    upload. Nothing is written anywhere before this passes.
    const principal = await authenticate(req, { orgId, environment, apiKeyOnly: true });
    if (!principal) {
      return json({ error: "Missing or invalid API key. Send your system API key in the x-api-key header.", code: "unauthorized" }, 401);
    }

    // 2. The id must be a plain invoice id — it becomes part of the file path.
    if (!isInvoiceId(invoiceId)) return json({ error: "invoice_id must be a valid invoice id", code: "invalid_invoice_id" }, 400);
    const invoiceNumber = req.headers.get("x-invoice-number")?.trim() || null;
    if (invoiceNumber && !isInvoiceNumber(invoiceNumber)) {
      return json({ error: "x-invoice-number is not a valid invoice number", code: "invalid_invoice_number" }, 400);
    }
    if (!pdfBlob) {
      return json({ error: "Missing PDF data (use 'pdf' field for multipart or 'pdf_base64' for JSON)" }, 400);
    }
    const originalBytes = new Uint8Array(await pdfBlob.arrayBuffer());
    if (!looksLikePdf(originalBytes)) return json({ error: "The uploaded file is not a PDF", code: "invalid_pdf" }, 400);

    // 3. The invoice must exist in this org's database before any file is written.
    const dbUrl = getDbUrl(orgId, environment);
    if (!dbUrl) return json({ error: "Database not configured for this organisation" }, 500);
    const sql = neon(dbUrl);
    const found = await sql`SELECT 1 FROM invoices WHERE id::text = ${invoiceId} LIMIT 1` as unknown[];
    if (found.length === 0) return json({ error: "Invoice not found", code: "not_found" }, 404);

    // Flat-folder layout: invoices/<invoiceId>.pdf — pdfFilename is intentionally ignored.
    void pdfFilename;
    const storagePath = `invoices/${invoiceId}.pdf`;
    try {
      const cleanBytes = await stripPdfProtection(originalBytes);
      await uploadToR2(storagePath, cleanBytes, "application/pdf");
    } catch (uploadErr) {
      console.error("R2 upload error:", uploadErr);
      return json({ error: "Failed to upload PDF" }, 500);
    }

    if (invoiceNumber) {
      await sql`UPDATE invoices SET invoice_pdf_url = ${storagePath}, invoice_number = ${invoiceNumber} WHERE id::text = ${invoiceId}`;
    } else {
      await sql`UPDATE invoices SET invoice_pdf_url = ${storagePath} WHERE id::text = ${invoiceId}`;
    }

    console.log(`Updated invoice ${invoiceId} in ${orgId}/${environment} with R2 path: ${storagePath} (uploaded by ${principal.id})`);

    // Push to external app if this invoice was submitted via api-submit with a callback_url.
    // Distinguish unpaid vs paid by reading the current status (Xero may re-deliver the PDF after payment).
    try {
      const statusRows = await sql`SELECT status FROM invoices WHERE id = ${invoiceId} LIMIT 1` as any[];
      const currentStatus = (statusRows[0]?.status || "").toString().toLowerCase();
      const event = currentStatus === "paid" ? "paid_invoice_pdf_ready" : "invoice_pdf_ready";
      await dispatchApiPush({ sql: sql as any, invoiceId, orgId, environment, event });
    } catch (pushErr) {
      console.error("invoice-pdf-webhook: api push failed:", pushErr);
    }

    return new Response(
      JSON.stringify({
        success: true,
        invoice_id: invoiceId,
        storage_path: storagePath,
        org_id: orgId,
        environment,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (err) {
    console.error("invoice-pdf-webhook error:", err);
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
