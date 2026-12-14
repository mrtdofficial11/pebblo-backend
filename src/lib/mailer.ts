import type { FastifyBaseLogger } from "fastify";
import nodemailer from "nodemailer";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Lets the provider drop a duplicate if the same email is sent twice (Resend keeps keys for 24 hours). */
  idempotencyKey?: string;
  /** For the provider's dashboard, e.g. "verify_email", "receipt". */
  tag?: string;
  /** Extra headers, e.g. List-Unsubscribe on alerts. */
  headers?: Record<string, string>;
  /** Overrides MAIL_REPLY_TO, e.g. the customer's address on a support message. */
  replyTo?: string;
  attachments?: { filename: string; content: Buffer; contentType: string }[];
}

export interface Mailer {
  /** Never throws: a failed send is logged and returns false, so a mail outage cannot break sign-up or payments. */
  send(mail: Mail): Promise<boolean>;
}

/** A provider refused or failed. `retryable` for rate limits, 5xx and network errors. */
export class MailError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/** A raw driver: throws MailError on failure. */
export interface MailDriver {
  name: string;
  deliver(mail: Mail): Promise<void>;
}

/** Development mailer: writes the email to the log so codes and links can be copied. */
export function consoleMailer(log: FastifyBaseLogger): Mailer {
  return {
    async send(mail) {
      log.info({ mail: { to: mail.to, subject: mail.subject, text: mail.text } }, `Email to ${mail.to}: ${mail.subject}`);
      return true;
    },
  };
}

/** Resend's HTTP API (https://resend.com/docs/api-reference/emails/send-email). */
export function resendDriver(opts: { fetch: typeof fetch; apiUrl: string; apiKey: string; from: string; replyTo?: string }): MailDriver {
  return {
    name: "resend",
    async deliver(mail) {
      let res: Response;
      try {
        res = await opts.fetch(`${opts.apiUrl.replace(/\/$/, "")}/emails`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${opts.apiKey}`,
            "content-type": "application/json",
            ...(mail.idempotencyKey ? { "idempotency-key": mail.idempotencyKey } : {}),
          },
          body: JSON.stringify({
            from: opts.from,
            to: [mail.to],
            subject: mail.subject,
            text: mail.text,
            ...(mail.html ? { html: mail.html } : {}),
            ...((mail.replyTo ?? opts.replyTo) ? { reply_to: mail.replyTo ?? opts.replyTo } : {}),
            ...(mail.attachments?.length ? { attachments: mail.attachments.map((a) => ({ filename: a.filename, content: a.content.toString("base64"), content_type: a.contentType })) } : {}),
            ...(mail.tag ? { tags: [{ name: "category", value: mail.tag }] } : {}),
            ...(mail.headers ? { headers: mail.headers } : {}),
          }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch (e) {
        throw new MailError(`Could not reach Resend: ${(e as Error).message}`, true);
      }
      if (res.ok) return;
      const body = (await res.json().catch(() => ({}))) as { message?: string; name?: string };
      throw new MailError(`Resend answered ${res.status}: ${body.message ?? body.name ?? "unknown error"}`, res.status === 429 || res.status >= 500);
    },
  };
}

/** Any SMTP server: Amazon SES, Postmark, Zoho, Google Workspace, Mailpit for local testing. */
export function smtpDriver(opts: { url: string; from: string; replyTo?: string }): MailDriver {
  const transport = nodemailer.createTransport(opts.url);
  return {
    name: "smtp",
    async deliver(mail) {
      try {
        await transport.sendMail({
          from: opts.from,
          to: mail.to,
          subject: mail.subject,
          text: mail.text,
          ...(mail.html ? { html: mail.html } : {}),
          ...((mail.replyTo ?? opts.replyTo) ? { replyTo: mail.replyTo ?? opts.replyTo } : {}),
          ...(mail.attachments?.length ? { attachments: mail.attachments.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType })) } : {}),
          ...(mail.headers ? { headers: mail.headers } : {}),
          ...(mail.idempotencyKey ? { messageId: `<${mail.idempotencyKey}@pebblo>` } : {}),
        });
      } catch (e) {
        const code = (e as { responseCode?: number }).responseCode;
        // 4xx SMTP replies and connection errors are temporary; 5xx are permanent.
        throw new MailError(`SMTP: ${(e as Error).message}`, code === undefined || code < 500);
      }
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retries temporary failures (3 tries in all), logs the outcome, and never throws. */
export function reliableMailer(driver: MailDriver, log: FastifyBaseLogger, delays = [500, 2000]): Mailer {
  return {
    async send(mail) {
      for (let attempt = 0; ; attempt++) {
        try {
          await driver.deliver(mail);
          log.info({ to: mail.to, tag: mail.tag, driver: driver.name }, "email sent");
          return true;
        } catch (e) {
          const retry = e instanceof MailError && e.retryable && attempt < delays.length;
          log[retry ? "warn" : "error"]({ err: e, to: mail.to, tag: mail.tag, attempt: attempt + 1 }, retry ? "email failed, retrying" : "email not sent");
          if (!retry) return false;
          await sleep(delays[attempt]!);
        }
      }
    },
  };
}

/** Test mailer: keeps sent emails in memory. */
export function memoryMailer(): Mailer & { sent: Mail[]; last(to: string): Mail | undefined } {
  const sent: Mail[] = [];
  return {
    sent,
    async send(mail) {
      sent.push(mail);
      return true;
    },
    last: (to) => [...sent].reverse().find((m) => m.to === to),
  };
}
