export interface AccessGrantedEmailParams {
  to: string
  name?: string | null
  siteUrl?: string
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
  to,
  name,
  siteUrl = process.env.BASE_URL || "https://management.koeni.dev",
}: AccessGrantedEmailParams): { subject: string; html: string; text: string } {
  const cleanSiteUrl = siteUrl.replace(/\/+$/, "")
  const firstName = getFirstName(name)
  const greeting = firstName ? `You're in, ${escapeHtml(firstName)}.` : "You're in."
  const safeEmail = escapeHtml(to)
  const safeUrl = escapeHtml(cleanSiteUrl)

  const subject = "Access granted — Flo's Notes"

  const text = [
    firstName ? `Hi ${firstName},` : "Hi,",
    "",
    "Your access request for Flo's Notes has been approved.",
    "You can now view all protected course notes, slides, and resources.",
    "",
    `Open Flo's Notes: ${cleanSiteUrl}`,
    "",
    `Approved account: ${to}`,
    "Tip: Make sure you're signed in with this Google account when opening protected pages.",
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
  <style>
    @media only screen and (max-width: 600px) {
      .email-container { width: 100% !important; }
      .card-pad { padding: 28px 22px !important; }
      .hero-title { font-size: 26px !important; }
    }
  </style>
</head>
<body style="margin:0; padding:0; background-color:#f5f0e5; color:#131218; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; -webkit-font-smoothing:antialiased;">
  <div style="display:none; max-height:0; overflow:hidden; opacity:0; mso-hide:all;">
    Your access request for Flo's Notes has been approved — you now have full access.
  </div>

  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f5f0e5; padding:40px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" class="email-container" width="560" cellspacing="0" cellpadding="0" border="0" style="width:560px; max-width:560px;">
          <!-- Header -->
          <tr>
            <td style="padding:0 8px 20px 8px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td style="font-size:17px; font-weight:700; letter-spacing:-0.02em; color:#131218;">
                    <span style="display:inline-block; width:10px; height:10px; border-radius:999px; background-color:#c5fc6f; border:1.5px solid #3f7d1c; margin-right:8px; vertical-align:middle;"></span>Flo's Notes
                  </td>
                  <td align="right" style="font-size:12px; color:#6f6a5c; font-weight:500;">
                    management.koeni.dev
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Card -->
          <tr>
            <td style="background-color:#ffffff; border:1px solid #e3d8bf; border-radius:16px; box-shadow:0 8px 30px rgba(19, 18, 24, 0.05); overflow:hidden;">
              <!-- Lime Accent Top Bar -->
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td style="height:5px; background-color:#c5fc6f; font-size:0; line-height:0;">&nbsp;</td>
                </tr>
              </table>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td class="card-pad" style="padding:40px 40px 36px 40px;">
                    <!-- Badge -->
                    <div style="margin-bottom:20px;">
                      <span style="display:inline-block; background-color:#c5fc6f; color:#131218; font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; padding:5px 12px; border-radius:999px;">
                        Access Granted
                      </span>
                    </div>

                    <!-- Headline -->
                    <h1 class="hero-title" style="margin:0 0 14px 0; font-size:30px; line-height:1.2; font-weight:700; letter-spacing:-0.025em; color:#131218;">
                      ${greeting}
                    </h1>

                    <!-- Copy -->
                    <p style="margin:0 0 28px 0; font-size:16px; line-height:1.6; color:#2b2a31;">
                      Your access request for <strong>Flo's Notes</strong> has been approved. You can now open all protected course notes, slides, and resources.
                    </p>

                    <!-- CTA Button -->
                    <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin-bottom:32px;">
                      <tr>
                        <td align="center" style="border-radius:10px; background-color:#131218;">
                          <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block; padding:14px 28px; font-size:15px; font-weight:700; color:#f5f0e5; text-decoration:none; border-radius:10px;">
                            Open Flo's Notes &rarr;
                          </a>
                        </td>
                      </tr>
                    </table>

                    <!-- Account Details Box -->
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#faf7f0; border:1px solid #e3d8bf; border-radius:10px;">
                      <tr>
                        <td style="padding:16px 18px;">
                          <div style="font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.06em; color:#6f6a5c; margin-bottom:4px;">
                            Approved Account
                          </div>
                          <div style="font-size:14px; font-weight:600; color:#131218; margin-bottom:6px;">
                            ${safeEmail}
                          </div>
                          <div style="font-size:13px; line-height:1.5; color:#6f6a5c;">
                            Sign in with this Google account if prompted when visiting a protected page.
                          </div>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:24px 8px 0 8px; text-align:center;">
              <p style="margin:0 0 6px 0; font-size:12px; color:#6f6a5c;">
                Flo's Notes &middot; <a href="${safeUrl}" style="color:#3f7d1c; text-decoration:none;">${safeUrl.replace(/^https?:\/\//, "")}</a>
              </p>
              <p style="margin:0; font-size:11px; color:#6f6a5c; opacity:0.85;">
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
