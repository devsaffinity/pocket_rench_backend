/**
 * Lightweight message scanning for the admin Conversations queue. It only raises flags for a
 * human to review; messages are never blocked.
 */
export type SafetyFlag = 'phone' | 'email' | 'off_platform_payment' | 'profanity';

const PHONE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PAYMENT =
  /\b(venmo|cash ?app|zelle|paypal|apple ?cash|pay (me|you) (directly|outside|off)|outside (the )?app|off (the )?app|wire (me|transfer)|bitcoin|crypto)\b/i;
const PROFANITY = /\b(fuck\w*|shit\w*|bitch\w*|asshole\w*|bastard\w*|cunt\w*|dick(head)?s?|motherf\w+)\b/i;

export function scanText(text?: string | null): SafetyFlag[] {
  if (!text) return [];
  const flags: SafetyFlag[] = [];
  if (PHONE.test(text)) flags.push('phone');
  if (EMAIL.test(text)) flags.push('email');
  if (PAYMENT.test(text)) flags.push('off_platform_payment');
  if (PROFANITY.test(text)) flags.push('profanity');
  return flags;
}
