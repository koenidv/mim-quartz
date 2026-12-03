export interface AccessGrantedEmailParams {
  to: string
  name?: string | null
  siteUrl?: string
  preppedUrl?: string
  promoCode?: string | null
  includePromo?: boolean
}

export interface PreppedPromoResult {
  promoCode: string | null
  hasAllAccessPass: boolean
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function getFirstName(name?: string | null): string | null {
  if (!name) return null
  const trimmed = name.trim()
  if (!trimmed) return null
  return trimmed.split(/\s+/)[0]
}

function renderElevatedBox({
  content,
  bgColor,
  outerBgColor,
  borderWidth = 3,
  shadowSize = 6,
  contentStyle = "",
}: {
  content: string
  bgColor: string
  outerBgColor: string
  borderWidth?: number
  shadowSize?: number
  contentStyle?: string
}): string {
  const topRightChamfer = `background-color:#131218; background-image:linear-gradient(to top right, #131218 48%, ${outerBgColor} 52%); background-size:${shadowSize}px ${shadowSize}px; background-repeat:no-repeat; background-position:top left;`
  const bottomLeftChamfer = `background-color:#131218; background-image:linear-gradient(to top right, ${outerBgColor} 48%, #131218 52%); background-size:${shadowSize}px ${shadowSize}px; background-repeat:no-repeat; background-position:top left;`
  return `
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
  <tr>
    <td style="background-color:${bgColor}; border:${borderWidth}px solid #131218; ${contentStyle}">
      ${content}
    </td>
    <td width="${shadowSize}" style="width:${shadowSize}px; ${topRightChamfer} font-size:0; line-height:0;">&nbsp;</td>
  </tr>
  <tr>
    <td height="${shadowSize}" style="height:${shadowSize}px; ${bottomLeftChamfer} font-size:0; line-height:0;">&nbsp;</td>
    <td width="${shadowSize}" height="${shadowSize}" style="width:${shadowSize}px; height:${shadowSize}px; background-color:#131218; font-size:0; line-height:0;">&nbsp;</td>
  </tr>
</table>`
}

function withUtmSource(url: string, source = "mgmt-grantmail"): string {
  const parsed = new URL(url)
  parsed.searchParams.set("utm_source", source)
  return parsed.toString()
}

export function buildAccessGrantedEmail({
  to: _to,
  name,
  siteUrl = process.env.BASE_URL || "https://management.koeni.dev",
  preppedUrl = "https://exams.koeni.dev",
  promoCode,
  includePromo = true,
}: AccessGrantedEmailParams): { subject: string; html: string; text: string } {
  const cleanSiteUrl = siteUrl.replace(/\/+$/, "")
  const cleanPreppedUrl = preppedUrl.replace(/\/+$/, "")
  const notesTargetUrl = withUtmSource(cleanSiteUrl)
  const preppedBaseUrl = promoCode
    ? `${cleanPreppedUrl}/?promo=${encodeURIComponent(promoCode)}`
    : cleanPreppedUrl
  const preppedTargetUrl = withUtmSource(preppedBaseUrl)
  const firstName = getFirstName(name)
  const greeting = firstName ? `Welcome ${escapeHtml(firstName)}.` : "Welcome."
  const safeUrl = escapeHtml(notesTargetUrl)
  const safePreppedUrl = escapeHtml(preppedTargetUrl)
  const safePromoCode = promoCode ? escapeHtml(promoCode) : null

  const subject = "Access granted — Flo's Notes"

  const text = [
    firstName ? `Welcome ${firstName}.` : "Welcome.",
    "",
    "I just approved your access to my notes on TUM's Master in Management. You can now open all protected resources.",
    "",
    `Read the notes: ${notesTargetUrl}`,
    ...(includePromo
      ? [
          "",
          "---",
          "Take your exam prep to the next level.",
          "I created realistic mock exams with explanations for every answer. Try it now to get a discount.",
          promoCode
            ? `Get Prepped! — Use Code ${promoCode}: ${preppedTargetUrl}`
            : `Get Prepped!: ${preppedTargetUrl}`,
        ]
      : []),
    "",
    "— Flo's Notes",
  ].join("\n")

  const ctaButton = `
<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="${includePromo ? "margin-bottom:32px;" : "margin-bottom:0;"}">
  <tr>
    <td align="center" style="background-color:#c5fc6f; border:2px solid #131218;">
      <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block; padding:13px 26px; font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:15px; font-weight:700; color:#131218; text-decoration:none;">
        Read the notes &rarr;
      </a>
    </td>
    <td width="4" style="width:4px; background-color:#131218; background-image:linear-gradient(to top right, #131218 48%, #fcfbf7 52%); background-size:4px 4px; background-repeat:no-repeat; background-position:top left; font-size:0; line-height:0;">&nbsp;</td>
  </tr>
  <tr>
    <td height="4" style="height:4px; background-color:#131218; background-image:linear-gradient(to top right, #fcfbf7 48%, #131218 52%); background-size:4px 4px; background-repeat:no-repeat; background-position:top left; font-size:0; line-height:0;">&nbsp;</td>
    <td width="4" height="4" style="width:4px; height:4px; background-color:#131218; font-size:0; line-height:0;">&nbsp;</td>
  </tr>
</table>`

  const promoContent = `
<div style="padding:18px 20px;">
  <div style="font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:16px; font-weight:700; color:#131218; margin-bottom:6px;">
    Take your exam prep to the next level.
  </div>
  <div style="font-size:14px; line-height:1.55; color:#3d3b45; margin-bottom:14px;">
    I created realistic mock exams with explanations for every answer. Try it now to get a discount.
  </div>
  <div style="font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:13px; font-weight:700; color:#131218;">
    <a href="${safePreppedUrl}" target="_blank" rel="noopener noreferrer" style="color:#131218; text-decoration:none; border-bottom:2px solid #131218; padding-bottom:1px;">
      Get Prepped!
    </a>${safePromoCode ? ` &mdash; Use Code <span style="background-color:#c5fc6f; padding:2px 6px; font-family:'Courier New', monospace; font-weight:700;">${safePromoCode}</span>` : ""}
  </div>
</div>`

  const promoBox = renderElevatedBox({
    content: promoContent,
    bgColor: "#f5f0e5",
    outerBgColor: "#fcfbf7",
    borderWidth: 2,
    shadowSize: 4,
  })

  const mainCardContent = `
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
  <tr>
    <td style="height:6px; background-color:#c5fc6f; border-bottom:2px solid #131218; font-size:0; line-height:0;">&nbsp;</td>
  </tr>
</table>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
  <tr>
    <td class="card-pad" style="padding:36px 36px 34px 36px;">
      <div style="margin-bottom:20px;">
        <span style="display:inline-block; background-color:#c5fc6f; color:#131218; border:2px solid #131218; font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; padding:4px 10px;">
          Access Granted
        </span>
      </div>

      <h1 class="hero-title" style="margin:0 0 14px 0; font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:30px; line-height:1.18; font-weight:800; letter-spacing:-0.025em; color:#131218;">
        ${greeting}
      </h1>

      <p style="margin:0 0 28px 0; font-size:16px; line-height:1.6; font-weight:400; color:#3d3b45;">
        I just approved your access to my notes on TUM's Master in Management. You can now open all protected resources.
      </p>

      ${ctaButton}
      ${includePromo ? promoBox : ""}
    </td>
  </tr>
</table>`

  const mainCard = renderElevatedBox({
    content: mainCardContent,
    bgColor: "#fcfbf7",
    outerBgColor: "#f5f0e5",
    borderWidth: 3,
    shadowSize: 6,
  })

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light">
  <meta name="supported-color-schemes" content="light">
  <title>${subject}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Poppins:wght@600;700;800&family=Roboto:wght@400;500;700&display=swap" rel="stylesheet">
  <style>
    @media only screen and (max-width: 600px) {
      .email-container { width: 100% !important; }
      .card-pad { padding: 28px 22px !important; }
      .hero-title { font-size: 26px !important; }
    }
  </style>
</head>
<body style="margin:0; padding:0; background-color:#f5f0e5; color:#131218; font-family:'Roboto', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; -webkit-font-smoothing:antialiased;">
  <div style="display:none; max-height:0; overflow:hidden; opacity:0; mso-hide:all;">
    I just approved your access to my notes on TUM's Master in Management.
  </div>

  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f5f0e5; padding:40px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" class="email-container" width="560" cellspacing="0" cellpadding="0" border="0" style="width:560px; max-width:560px;">
          <!-- Header (outside container) -->
          <tr>
            <td style="padding:0 4px 18px 4px; font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:17px; font-weight:700; letter-spacing:-0.02em; color:#131218;">
              <span style="display:inline-block; width:10px; height:10px; background-color:#c5fc6f; border:2px solid #131218; margin-right:8px; vertical-align:middle;"></span>Flo's Notes
            </td>
          </tr>

          <!-- Main Card -->
          <tr>
            <td>
              ${mainCard}
            </td>
          </tr>

          <!-- Footer (outside container) -->
          <tr>
            <td style="padding:26px 4px 0 4px; text-align:center;">
              <p style="margin:0 0 6px 0; font-size:12px; color:#3d3b45;">
                Flo's Notes &middot; <a href="${safeUrl}" style="color:#3f7d1c; font-weight:600; text-decoration:none;">management.koeni.dev</a>
              </p>
              <p style="margin:0; font-size:11px; color:#6f6a5c;">
                You received this email because your access request was approved.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  return { subject, html, text }
}

export async function createPreppedPromoCode(email: string): Promise<PreppedPromoResult> {
  const secret = process.env.PREPPED_PROMO_SECRET
  if (!secret) {
    return { promoCode: null, hasAllAccessPass: false }
  }

  const endpoint =
    process.env.PREPPED_PROMO_ENDPOINT ||
    "https://wfpcnohqzhpewhctratd.supabase.co/functions/v1/create-campaign-promo"

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-promo-secret": secret,
      },
      body: JSON.stringify({
        email,
        campaign: "management_notes_approval",
      }),
    })

    if (!response.ok) {
      const errorBody = await response.text()
      console.error(`[Auth] Prepped promo creation failed (${response.status}):`, errorBody)
      return { promoCode: null, hasAllAccessPass: false }
    }

    const data = (await response.json()) as { code?: string | null; hasAllAccessPass?: boolean }
    return {
      promoCode: data.code || null,
      hasAllAccessPass: Boolean(data.hasAllAccessPass),
    }
  } catch (err) {
    console.error("[Auth] Failed to create Prepped promo code:", err)
    return { promoCode: null, hasAllAccessPass: false }
  }
}

export async function sendAccessGrantedEmail(params: AccessGrantedEmailParams): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) {
    console.warn(
      `[Auth] RESEND_API_KEY is not configured; skipping access-granted email to ${params.to}`,
    )
    return false
  }

  const from = process.env.RESEND_FROM_EMAIL || "Flo's Notes <noreply@koeni.dev>"
  const { subject, html, text } = buildAccessGrantedEmail(params)

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [params.to],
        subject,
        html,
        text,
      }),
    })

    if (!response.ok) {
      const errorBody = await response.text()
      console.error(
        `[Auth] Resend API error (${response.status}) sending to ${params.to}:`,
        errorBody,
      )
      return false
    }

    const data = (await response.json()) as { id?: string }
    console.log(
      `[Auth] Sent access-granted email to ${params.to} (Resend ID: ${data.id || "unknown"})`,
    )
    return true
  } catch (err) {
    console.error(`[Auth] Failed to send access-granted email to ${params.to}:`, err)
    return false
  }
}
