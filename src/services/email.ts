import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { env } from '../config/env';
import { logger } from '../config/logger';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

let ses: SESv2Client | null = null;

export async function sendEmail(msg: EmailMessage): Promise<void> {
  if (env.EMAIL_DRIVER === 'console') {
    logger.info({ to: msg.to, subject: msg.subject, text: msg.text }, '[email:console]');
    return;
  }
  ses ??= new SESv2Client({ region: env.AWS_REGION });
  await ses.send(
    new SendEmailCommand({
      FromEmailAddress: env.EMAIL_FROM,
      Destination: { ToAddresses: [msg.to] },
      Content: {
        Simple: {
          Subject: { Data: msg.subject },
          Body: { Text: { Data: msg.text }, ...(msg.html ? { Html: { Data: msg.html } } : {}) },
        },
      },
    }),
  );
}

const layout = (title: string, body: string) => `<!doctype html><html><body style="margin:0;background:#000;font-family:Arial,sans-serif;color:#fff">
<div style="max-width:480px;margin:0 auto;padding:32px 24px">
<h2 style="color:#E6F100;margin:0 0 16px">Pocket Wrench</h2>
<h3 style="margin:0 0 12px">${title}</h3>${body}
<p style="color:#888;font-size:12px;margin-top:32px">If you didn't request this, you can ignore this email.</p>
</div></body></html>`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const emailTemplates = {
  adminLink(kind: 'invite' | 'reset', url: string, extra: { roleName?: string; inviterName?: string } = {}) {
    const title = kind === 'invite' ? 'You are invited to Pocket Wrench Admin' : 'Reset your admin password';
    const intro =
      kind === 'invite'
        ? `${extra.inviterName ?? 'An administrator'} invited you to join Pocket Wrench Admin as ${extra.roleName ?? 'an admin'}.`
        : 'Use the link below to choose a new admin password.';
    const cta = kind === 'invite' ? 'Accept invitation' : 'Reset password';
    const expiry = kind === 'invite' ? 'The link expires in 7 days.' : 'The link expires in 1 hour.';
    return {
      subject: title,
      text: `${intro}\n${cta}: ${url}\n${expiry}`,
      html: layout(
        title,
        `<p>${esc(intro)}</p><p><a href="${esc(url)}" style="display:inline-block;background:#E6F100;color:#000;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">${cta}</a></p><p style="color:#aaa">${expiry}</p>`,
      ),
    };
  },

  otp(code: string, purpose: 'verify' | 'reset', minutes: number): Omit<EmailMessage, 'to'> {
    const title = purpose === 'verify' ? 'Verify your email' : 'Reset your password';
    const intro =
      purpose === 'verify'
        ? 'Use this code to verify your Pocket Wrench account:'
        : 'Use this code to reset your Pocket Wrench password:';
    return {
      subject: `${title}: ${code}`,
      text: `${intro} ${code}\nThe code expires in ${minutes} minutes.`,
      html: layout(
        title,
        `<p>${intro}</p><p style="font-size:32px;letter-spacing:8px;font-weight:bold">${code}</p><p>The code expires in ${minutes} minutes.</p>`,
      ),
    };
  },
};
