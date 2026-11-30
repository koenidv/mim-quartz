export interface AccessGrantedEmailParams {
  to: string
  name?: string | null
  siteUrl?: string
  preppedUrl?: string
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

export function buildAccessGrantedEmail({
  to: _to,
  name,
  siteUrl = process.env.BASE_URL || "https://management.koeni.dev",
  preppedUrl = "https://exams.koeni.dev",
}: AccessGrantedEmailParams): { subject: string; html: string; text: string } {
  const cleanSiteUrl = siteUrl.replace(/\/+$/, "")
  const cleanPreppedUrl = preppedUrl.replace(/\/+$/, "")
  const firstName = getFirstName(name)
  const greeting = firstName ? `Welcome ${escapeHtml(firstName)}.` : "Welcome."
  const safeUrl = escapeHtml(cleanSiteUrl)
  const safePreppedUrl = escapeHtml(cleanPreppedUrl)

  const subject = "Access granted — Flo's Notes"

  const text = [
    firstName ? `Welcome ${firstName}.` : "Welcome.",
    "",
    "I just approved your access to my notes on TUM's Master in Management. You can now open all protected resources.",
    "",
    `Read the notes: ${cleanSiteUrl}`,
    "",
    "---",
    "Practice with interactive mock exams.",
    "I guess you're studying for the exams - I created realistic mock exams with explanations for every answer, so you can prepare more effectively.",
    `Get Prepped!: ${cleanPreppedUrl}`,
    "",
    "— Flo's Notes",
  ].join("\n")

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
            <td style="padding:0 4px 18px 4px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td style="font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:17px; font-weight:700; letter-spacing:-0.02em; color:#131218;">
                    <span style="display:inline-block; width:10px; height:10px; background-color:#c5fc6f; border:2px solid #131218; margin-right:8px; vertical-align:middle;"></span>Flo's Notes
                  </td>
                  <td align="right" style="font-size:12px; color:#3d3b45; font-weight:500;">
                    management.koeni.dev
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Card (email-safe elevated ink frame) -->
          <tr>
            <td style="background-color:#fcfbf7; border-top:3px solid #131218; border-left:3px solid #131218; border-right:8px solid #131218; border-bottom:8px solid #131218;">
              <!-- Mojito Top Strip -->
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td style="height:6px; background-color:#c5fc6f; border-bottom:2px solid #131218; font-size:0; line-height:0;">&nbsp;</td>
                </tr>
              </table>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td class="card-pad" style="padding:36px 36px 34px 36px;">
                    <!-- Top Tag -->
                    <div style="margin-bottom:20px;">
                      <span style="display:inline-block; background-color:#c5fc6f; color:#131218; border:2px solid #131218; font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; padding:4px 10px;">
                        Access Granted
                      </span>
                    </div>

                    <!-- Headline -->
                    <h1 class="hero-title" style="margin:0 0 14px 0; font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:30px; line-height:1.18; font-weight:800; letter-spacing:-0.025em; color:#131218;">
                      ${greeting}
                    </h1>

                    <!-- Copy -->
                    <p style="margin:0 0 28px 0; font-size:16px; line-height:1.6; font-weight:400; color:#3d3b45;">
                      I just approved your access to my notes on TUM's Master in Management. You can now open all protected resources.
                    </p>

                    <!-- Primary CTA Button -->
                    <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin-bottom:32px;">
                      <tr>
                        <td align="center" style="background-color:#c5fc6f; border-top:2px solid #131218; border-left:2px solid #131218; border-right:5px solid #131218; border-bottom:5px solid #131218;">
                          <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block; padding:13px 26px; font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:15px; font-weight:700; color:#131218; text-decoration:none;">
                            Read the notes &rarr;
                          </a>
                        </td>
                      </tr>
                    </table>

                    <!-- Prepped Promotion Box -->
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f5f0e5; border-top:2px solid #131218; border-left:2px solid #131218; border-right:5px solid #131218; border-bottom:5px solid #131218;">
                      <tr>
                        <td style="padding:18px 20px;">
                          <div style="margin-bottom:8px;">
                            <span style="display:inline-block; background-color:#131218; color:#c5fc6f; font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:10px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; padding:3px 8px;">
                              Prepped
                            </span>
                          </div>
                          <div style="font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:16px; font-weight:700; color:#131218; margin-bottom:6px;">
                            Practice with interactive mock exams.
                          </div>
                          <div style="font-size:14px; line-height:1.55; color:#3d3b45; margin-bottom:14px;">
                            I guess you're studying for the exams - I created realistic mock exams with explanations for every answer, so you can prepare more effectively.
                          </div>
                          <a href="${safePreppedUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block; font-family:'Poppins', -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size:13px; font-weight:700; color:#131218; text-decoration:none; border-bottom:2px solid #131218; padding-bottom:1px;">
                            Get Prepped!
                          </a>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer (outside container) -->
          <tr>
            <td style="padding:26px 4px 0 4px; text-align:center;">
              <p style="margin:0 0 6px 0; font-size:12px; color:#3d3b45;">
                Flo's Notes &middot; <a href="${safeUrl}" style="color:#3f7d1c; font-weight:600; text-decoration:none;">${safeUrl.replace(/^https?:\/\//, "")}</a>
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
