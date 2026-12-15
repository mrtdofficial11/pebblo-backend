/**
 * Every email Pebblo sends, as subject + plain text + HTML. The HTML is a single table layout with
 * inline styles, which is what email clients (Gmail, Outlook, Apple Mail) render reliably.
 */

export interface Rendered {
  subject: string;
  text: string;
  html: string;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

interface Block {
  /** Hidden preview line shown next to the subject in the inbox. */
  preheader: string;
  heading: string;
  /** Plain paragraphs. */
  body: string[];
  /** A big code (sign-up code). */
  code?: string;
  button?: { label: string; url: string };
  /** Label/value rows, e.g. a receipt. */
  rows?: [string, string][];
  /** Small print under the button. */
  note?: string;
  /** Replaces the default footer, e.g. with a link to notification settings. */
  footer?: { text: string; label: string; url: string };
  /** A bulleted list, e.g. new issues. */
  list?: string[];
}

function render(subject: string, b: Block): Rendered {
  const text = [
    b.heading,
    "",
    ...b.body.flatMap((p) => [p, ""]),
    ...(b.code ? [b.code, ""] : []),
    ...(b.rows ? [...b.rows.map(([k, v]) => `${k}: ${v}`), ""] : []),
    ...(b.list ? [...b.list.map((x) => `- ${x}`), ""] : []),
    ...(b.button ? [`${b.button.label}: ${b.button.url}`, ""] : []),
    ...(b.note ? [b.note, ""] : []),
    "Pebblo",
    ...(b.footer ? [`${b.footer.text} ${b.footer.label}: ${b.footer.url}`] : []),
  ].join("\n");

  const p = (s: string) => `<p style="margin:0 0 16px;font-size:15px;line-height:24px;color:#2a2a35">${esc(s)}</p>`;
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(b.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f7;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px;border:1px solid #e6e6ec">
<tr><td style="padding:24px 32px 0;font-size:17px;font-weight:700;color:#7c5cff">Pebblo</td></tr>
<tr><td style="padding:16px 32px 8px">
<h1 style="margin:0 0 16px;font-size:21px;line-height:28px;color:#14141a">${esc(b.heading)}</h1>
${b.body.map(p).join("\n")}
${b.code ? `<p style="margin:8px 0 24px;font-size:32px;letter-spacing:8px;font-weight:700;font-family:Menlo,Consolas,monospace;color:#14141a">${esc(b.code)}</p>` : ""}
${
  b.rows
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;border:1px solid #e6e6ec;border-radius:8px">${b.rows
        .map(([k, v], i) => `<tr><td style="padding:10px 14px;font-size:14px;color:#6b6b78${i ? ";border-top:1px solid #e6e6ec" : ""}">${esc(k)}</td><td align="right" style="padding:10px 14px;font-size:14px;color:#14141a;font-weight:600${i ? ";border-top:1px solid #e6e6ec" : ""}">${esc(v)}</td></tr>`)
        .join("")}</table>`
    : ""
}
${b.list ? `<ul style="margin:0 0 20px;padding-left:20px">${b.list.map((x) => `<li style="margin:0 0 6px;font-size:14px;line-height:21px;color:#2a2a35">${esc(x)}</li>`).join("")}</ul>` : ""}
${b.button ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px"><tr><td style="border-radius:8px;background:#7c5cff"><a href="${esc(b.button.url)}" style="display:inline-block;padding:12px 22px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none">${esc(b.button.label)}</a></td></tr></table>
<p style="margin:0 0 16px;font-size:12px;line-height:18px;color:#6b6b78">If the button does not work, copy this link: <a href="${esc(b.button.url)}" style="color:#7c5cff;word-break:break-all">${esc(b.button.url)}</a></p>` : ""}
${b.note ? `<p style="margin:0 0 16px;font-size:13px;line-height:20px;color:#6b6b78">${esc(b.note)}</p>` : ""}
</td></tr></table>
<p style="margin:16px 0 0;font-size:12px;color:#9a9aa5">${b.footer ? `Pebblo · ${esc(b.footer.text)} <a href="${esc(b.footer.url)}" style="color:#9a9aa5">${esc(b.footer.label)}</a>` : "Pebblo · You get this email because of your Pebblo account."}</p>
</td></tr></table></body></html>`;
  return { subject, text, html };
}

export const money = (amount: number, currency: "INR" | "USD") =>
  new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", { style: "currency", currency, maximumFractionDigits: 0 }).format(amount);
export const day = (d: Date | string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" }).format(new Date(d));

const severityLabel: Record<string, string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low", info: "Info" };
const settingsFooter = (url: string, what: string) => ({ text: `You get ${what} because they are on in your notification settings.`, label: "Change which emails you get", url });

export const emails = {
  /** A message to many customers from the admin console. Paragraphs are separated by blank lines. */
  announcement: (o: { name: string; subject: string; body: string; button?: { label: string; url: string }; settings: string; kind: "news" | "service" }) => {
    const paras = o.body.split(/\n\s*\n/).map((x) => x.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean);
    return render(o.subject, {
      preheader: paras[0]?.slice(0, 120) ?? o.subject,
      heading: o.subject,
      body: [`Hi ${o.name},`, ...paras],
      ...(o.button ? { button: o.button } : {}),
      footer:
        o.kind === "news"
          ? settingsFooter(o.settings, "product news")
          : { text: "This is a service notice that every Pebblo customer gets.", label: "Your email settings", url: o.settings },
    });
  },

  verifyCode: (o: { name: string; code: string; minutes: number }) =>
    render(`${o.code} is your Pebblo code`, {
      preheader: `Your code works for ${o.minutes} minutes.`,
      heading: `Hi ${o.name}, here is your code`,
      body: ["Enter this code in Pebblo to confirm your email."],
      code: o.code,
      note: `It works for ${o.minutes} minutes. If you did not sign up, you can ignore this email.`,
    }),

  passwordReset: (o: { name: string; link: string; minutes: number }) =>
    render("Reset your Pebblo password", {
      preheader: "Choose a new password.",
      heading: "Reset your password",
      body: [`Hi ${o.name}, use the button below to choose a new password. Every device will be signed out.`],
      button: { label: "Choose a new password", url: o.link },
      note: `The link works for ${o.minutes} minutes. If you did not ask for this, you can ignore this email; your password stays the same.`,
    }),

  /** Sent whenever two-factor sign-in changes, or a recovery code is used, so a stranger's change is noticed. */
  securityChange: (o: { name: string; what: "on" | "off" | "recovery_used" | "codes_renewed"; device: string; left?: number; link: string }) => {
    const title = { on: "Two-factor sign-in is on", off: "Two-factor sign-in was turned off", recovery_used: "A recovery code was used to sign in", codes_renewed: "New recovery codes were made" }[o.what];
    const body = {
      on: "From now on, signing in needs your password and a code from your authenticator app. Keep your recovery codes somewhere safe.",
      off: "Signing in now needs only your password.",
      recovery_used: `Someone signed in to your account with a recovery code. ${o.left ?? 0} of your codes are left.`,
      codes_renewed: "Your old recovery codes no longer work. Use the new ones you just saved.",
    }[o.what];
    return render(`${title} on your Pebblo account`, {
      preheader: body,
      heading: title,
      body: [`Hi ${o.name}, ${body.charAt(0).toLowerCase()}${body.slice(1)}`],
      rows: [["Device", o.device]],
      button: { label: "Review security settings", url: o.link },
      note: "If this was not you, change your password now and sign out the devices you do not know.",
    });
  },

  workspaceDeleted: (o: { name: string; workspace: string; by: string }) =>
    render(`The workspace ${o.workspace} was deleted`, {
      preheader: `${o.by} deleted it.`,
      heading: `${o.workspace} was deleted`,
      body: [`Hi ${o.name}, ${o.by} deleted the Pebblo workspace ${o.workspace}. Its projects, reports and live sites are gone, and its plan has ended. Code already on GitHub stays in its repositories.`],
      note: "Invoices are kept for tax records. Write to support if you need a copy.",
    }),

  siteTakenDown: (o: { name: string; project: string; url: string | null; reason: string; contact?: string }) =>
    render(`${o.project} has been taken down`, {
      preheader: "It broke Pebblo's terms of service.",
      heading: `${o.project} has been taken down`,
      body: [
        `Hi ${o.name}, we have taken down ${o.url ? `${o.project} (${o.url.replace(/^https?:\/\//, "")})` : o.project} because it breaks Pebblo's terms of service. It is no longer shown to visitors and cannot be published again.`,
        `Reason: ${o.reason}`,
      ],
      note: o.contact ? `If you think this is a mistake, reply to ${o.contact} with the project name.` : "If you think this is a mistake, reply to this email with the project name.",
    }),

  accountSuspended: (o: { name: string; reason: string; contact?: string }) =>
    render("Your Pebblo account has been suspended", {
      preheader: "You can no longer sign in.",
      heading: "Your account has been suspended",
      body: [`Hi ${o.name}, we have suspended your Pebblo account because it broke our terms of service. You have been signed out and cannot sign in.`, `Reason: ${o.reason}`],
      note: o.contact ? `If you think this is a mistake, write to ${o.contact}.` : "If you think this is a mistake, reply to this email.",
    }),

  emailChanged: (o: { name: string; to: string; contact?: string }) =>
    render("Your Pebblo email address was changed", {
      preheader: "Sign-in emails now go to a new address.",
      heading: "Your email address was changed",
      body: [`Hi ${o.name}, the email address on your Pebblo account was changed to ${o.to}. Sign-in codes, password resets and receipts now go there.`],
      note: o.contact ? `If you did not do this, write to ${o.contact} straight away.` : "If you did not do this, reply to this email straight away.",
    }),

  invite: (o: { inviter: string; workspace: string; role: string; link: string }) =>
    render(`${o.inviter} invited you to ${o.workspace} on Pebblo`, {
      preheader: `Join ${o.workspace} as ${o.role}.`,
      heading: `Join ${o.workspace}`,
      body: [`${o.inviter} invited you to work on apps in ${o.workspace} as ${o.role === "admin" ? "an" : "a"} ${o.role}.`, "Sign up or log in with this email address to join."],
      button: { label: "Accept the invite", url: o.link },
    }),

  receipt: (o: { item: string; number: string; date: Date; amount: number; tax: number; currency: "INR" | "USD"; provider: string; link: string }) =>
    render(`Receipt ${o.number}: ${o.item}`, {
      preheader: `Paid ${money(o.amount + o.tax, o.currency)}. Thank you.`,
      heading: "Payment received, thank you",
      body: [`We received your payment for ${o.item}. It is already applied to your workspace.`],
      rows: [
        ["Invoice", o.number],
        ["Date", day(o.date)],
        ["Amount", money(o.amount, o.currency)],
        ...(o.tax > 0 ? ([["GST", money(o.tax, o.currency)]] as [string, string][]) : []),
        ["Total paid", money(o.amount + o.tax, o.currency)],
        ["Paid with", o.provider],
      ],
      button: { label: "View invoices", url: o.link },
      note: "The invoice is attached as a PDF, and you can download it again from Billing. Reply to this email if anything looks wrong.",
    }),

  renewalSoon: (o: { plan: string; renewsAt: Date; amount: number; currency: "INR" | "USD"; method?: string; total?: number; link: string; gst?: boolean }) =>
    o.method
      ? render(`Your ${o.plan} plan renews on ${day(o.renewsAt)}`, {
          preheader: `We will charge ${money(o.total ?? o.amount, o.currency)} to ${o.method}.`,
          heading: `${o.plan} renews on ${day(o.renewsAt)}`,
          body: [
            `Automatic renewal is on. Around ${day(o.renewsAt)} we will charge ${o.method}, and the receipt will arrive by email.`,
            "To stop it, turn off automatic renewal or cancel the plan in Billing before then. Payments are not refunded once charged.",
          ],
          rows: [
            ["Renewal", money(o.total ?? o.amount, o.currency)],
            ["Charged to", o.method],
          ],
          button: { label: "Open Billing", url: o.link },
        })
      : render(`Your ${o.plan} plan renews on ${day(o.renewsAt)}`, {
          preheader: `Pay ${money(o.amount, o.currency)} to keep ${o.plan}.`,
          heading: `${o.plan} renews on ${day(o.renewsAt)}`,
          body: [
            `Your current period ends on ${day(o.renewsAt)}. Automatic renewal is off, so the renewal is paid from Billing.`,
            "You can pay from the renewal date. After it, your plan keeps working for 7 days while the payment is due. To skip this step next time, turn on automatic renewal in Billing.",
          ],
          rows: [["Renewal", `${money(o.amount, o.currency)}${o.gst !== false && o.currency === "INR" ? " + GST" : ""}`]],
          button: { label: "Open Billing", url: o.link },
        }),

  autopayFailed: (o: { plan: string; reason: string; method: string; total: number; currency: "INR" | "USD"; graceUntil: Date; link: string }) =>
    render(`We could not renew your ${o.plan} plan`, {
      preheader: `The automatic payment on ${o.method} did not go through.`,
      heading: "Your automatic payment did not go through",
      body: [
        `We tried to charge ${money(o.total, o.currency)} to ${o.method} for your ${o.plan} renewal. The payment service said: ${o.reason}`,
        `We will try again once a day. You can also pay now from Billing. Your plan keeps working until ${day(o.graceUntil)}; if the renewal is not paid by then, the workspace moves to the Free plan.`,
      ],
      rows: [
        ["Amount", money(o.total, o.currency)],
        ["Payment method", o.method],
      ],
      button: { label: "Pay the renewal", url: o.link },
    }),

  renewalDue: (o: { plan: string; graceUntil: Date; amount: number; currency: "INR" | "USD"; link: string; gst?: boolean }) =>
    render(`Action needed: pay your ${o.plan} renewal by ${day(o.graceUntil)}`, {
      preheader: `Your plan moves to Free on ${day(o.graceUntil)} if unpaid.`,
      heading: `Your ${o.plan} renewal is due`,
      body: [`Your plan keeps working until ${day(o.graceUntil)}. If the renewal is not paid by then, the workspace moves to the Free plan. Your projects stay, but Free limits apply.`],
      rows: [["Amount due", `${money(o.amount, o.currency)}${o.gst !== false && o.currency === "INR" ? " + GST" : ""}`]],
      button: { label: "Pay the renewal", url: o.link },
    }),

  scanDrop: (o: { projectName: string; before: number; after: number; newIssues: { title: string; severity: string }[]; moreIssues: number; link: string; settings: string }) =>
    render(`${o.projectName}: Launch Check score dropped from ${o.before} to ${o.after}`, {
      preheader: o.newIssues.length ? `${o.newIssues.length + o.moreIssues} new issue(s) since last week.` : "The weekly check scored lower than last week.",
      heading: `${o.projectName} dropped to ${o.after}/100`,
      body: [
        `This week's automatic Launch Check scored ${o.after}, down from ${o.before}. Something changed in the code since the last check.`,
        ...(o.newIssues.length ? ["New since the last check:"] : ["No new issues were found, but existing ones count for more now. Open the report to see what changed."]),
      ],
      ...(o.newIssues.length ? { list: [...o.newIssues.map((i) => `${severityLabel[i.severity] ?? i.severity}: ${i.title}`), ...(o.moreIssues ? [`and ${o.moreIssues} more`] : [])] } : {}),
      button: { label: "Open the report", url: o.link },
      footer: settingsFooter(o.settings, "re-scan alerts"),
    }),

  scanReport: (o: { projectName: string; score: number; previous: number | null; critical: number; high: number; link: string; settings: string }) =>
    render(`${o.projectName}: weekly Launch Check ${o.score}/100`, {
      preheader: o.critical || o.high ? `${o.critical} critical and ${o.high} high issue(s) open.` : "No critical or high issues open.",
      heading: `Weekly Launch Check: ${o.score}/100`,
      body: [
        o.previous == null
          ? `The automatic Launch Check on ${o.projectName} finished.`
          : o.score > o.previous
            ? `The automatic Launch Check on ${o.projectName} finished. The score went up from ${o.previous}.`
            : `The automatic Launch Check on ${o.projectName} finished. The score is the same as last week.`,
      ],
      rows: [
        ["Score", `${o.score}/100`],
        ["Critical issues open", String(o.critical)],
        ["High issues open", String(o.high)],
      ],
      button: { label: "Open the report", url: o.link },
      footer: settingsFooter(o.settings, "Launch Check results"),
    }),

  planEnded: (o: { plan: string; reason: "unpaid" | "cancelled" | "pause_ended"; link: string }) =>
    render(`Your workspace is now on the Free plan`, {
      preheader: `${o.plan} has ended.`,
      heading: `${o.plan} has ended`,
      body: [
        o.reason === "unpaid"
          ? `The ${o.plan} renewal was not paid within 7 days, so the workspace moved to the Free plan.`
          : o.reason === "pause_ended"
            ? `Your 3-month pause of ${o.plan} has ended without resuming, so the workspace stays on the Free plan.`
            : `You cancelled ${o.plan}, and the period has now ended. The workspace is on the Free plan.`,
        "Your projects and reports are kept. Free limits apply to new work, and you can upgrade again at any time.",
      ],
      button: { label: "Choose a plan", url: o.link },
    }),
};
