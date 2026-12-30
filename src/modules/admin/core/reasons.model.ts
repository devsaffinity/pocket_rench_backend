import { Schema, model } from 'mongoose';

/** Moderation reasons offered in admin dialogs (the `reasons` master-data catalog). */
export interface IAdminReason {
  _id: string;
  category: string;
  label: string;
  description: string;
  active: boolean;
  sortOrder: number;
}

const reasonSchema = new Schema<IAdminReason>(
  {
    _id: { type: String, required: true },
    category: { type: String, required: true, index: true },
    label: { type: String, required: true, maxlength: 120 },
    description: { type: String, default: '', maxlength: 300 },
    active: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
  },
  { timestamps: true },
);

export const AdminReason = model<IAdminReason>('AdminReason', reasonSchema);

export const DEFAULT_REASONS: ReadonlyArray<{ category: string; label: string; description: string }> = [
  { category: "verification_rejection", label: "Illegible or blurry document", description: "Document scan cannot be read clearly" },
  { category: "verification_rejection", label: "Expired credential", description: "Submitted certificate or license is past expiration" },
  { category: "verification_rejection", label: "Name or trade mismatch", description: "Credential holder name does not match applicant profile" },
  { category: "request_removal", label: "Spam or promotional post", description: "Unsolicited commercial promotion" },
  { category: "request_removal", label: "Unsafe / illegal modification", description: "Emissions defeat or unsafe bypass request" },
  { category: "request_cancellation", label: "Car owner asked to cancel", description: "Owner contacted support to withdraw the request" },
  { category: "request_cancellation", label: "Duplicate request", description: "The same problem is already open in another request" },
  { category: "request_cancellation", label: "No mechanic available nearby", description: "No eligible mechanic could take the request in time" },
  { category: "message_removal", label: "Contact details shared", description: "Phone number, email, or social handle used to move off the platform" },
  { category: "message_removal", label: "Off-platform payment request", description: "Asked to pay through Venmo, Zelle, cash, or another channel" },
  { category: "message_removal", label: "Abusive or harassing language", description: "Insults, threats, or harassment toward the other participant" },
  { category: "media_removal", label: "Personal information visible", description: "Licence plate, ID card, address, or another person is identifiable" },
  { category: "media_removal", label: "Inappropriate content", description: "Explicit, violent, or offensive image or recording" },
  { category: "media_removal", label: "Unrelated or spam upload", description: "File has nothing to do with the vehicle problem or is promotional" },
  { category: "block_suspend", label: "Off-platform payment solicitation", description: "Repeatedly steering users to Venmo/Zelle/CashApp" },
  { category: "block_suspend", label: "Harassment or abusive conduct", description: "Violated community conduct guidelines" },
  { category: "block_suspend", label: "Staff / security policy enforcement", description: "Administrative security or compliance action" },
  { category: "report", label: "Suspected scam or impersonation", description: "Misleading credentials or off-app solicitation" },
  { category: "mechanic_decline", label: "Shop at capacity", description: "Mechanic currently unavailable" },
  { category: "mechanic_decline", label: "Outside brand specialty", description: "Requires OEM tooling mechanic does not carry" },
  { category: "conversation_access", label: "Investigating user safety report", description: "Reviewing reported harassment or off-app payment flag" },
  { category: "report_action", label: "Confirmed off-platform payment request", description: "Asked to pay or be paid outside Pocket Wrench" },
  { category: "report_action", label: "Confirmed harassment or abuse", description: "Insults, threats, or repeated unwanted contact" },
  { category: "report_action", label: "Confirmed unsafe or illegal advice", description: "Advice or requests that put a driver or vehicle at risk" },
  { category: "report_action", label: "Confirmed scam, spam, or fake content", description: "Impersonation, promotion, or made-up content" },
  { category: "report_dismissal", label: "No policy was broken", description: "The reported content follows marketplace rules" },
  { category: "report_dismissal", label: "Duplicate of a report already handled", description: "The same issue was decided in another report" },
  { category: "report_dismissal", label: "Not enough evidence", description: "Nothing in the record supports the report" },
  { category: "rating_hide", label: "Fake or paid review", description: "Written by the mechanic, a friend, or in exchange for something" },
  { category: "rating_hide", label: "Review is about a different job", description: "Describes work this mechanic did not do" },
  { category: "rating_hide", label: "Abusive or personal language", description: "Insults or personal details instead of feedback" },
  { category: "rating_restore", label: "Checked and genuine", description: "Review matches the request and conversation" },
  { category: "rating_restore", label: "Hidden by mistake", description: "The earlier decision was wrong" },
  { category: "admin_deactivation", label: "Left the company", description: "No longer works with Pocket Wrench" },
  { category: "admin_deactivation", label: "No longer needs admin access", description: "Moved to work that does not need the admin panel" },
  { category: "admin_deactivation", label: "Security concern", description: "Account may be compromised or misused" },
  { category: "admin_reactivation", label: "Returned to the team", description: "Needs admin access again" },
  { category: "admin_reactivation", label: "Deactivated by mistake", description: "The earlier decision was wrong" },
  { category: "admin_invite_revoke", label: "Sent to the wrong email", description: "The invitation went to the wrong address" },
  { category: "admin_invite_revoke", label: "No longer joining", description: "The person will not need admin access" },
  { category: "admin_security", label: "Lost or replaced phone or laptop", description: "A signed-in device or authenticator is no longer in their hands" },
  { category: "admin_security", label: "Suspicious sign-in", description: "Activity from an unexpected place or device" },
  { category: "admin_security", label: "Requested by the admin", description: "The admin asked for this themselves" },
  { category: "conversation_access", label: "Resolving billing/session dispute", description: "Verifying consultation delivery for refund review" },
  { category: "refund_decision", label: "Customer did not receive the help paid for", description: "Mechanic never answered or the answer did not address the problem" },
  { category: "refund_decision", label: "Charged incorrectly", description: "Duplicate charge or wrong amount" },
  { category: "refund_decision", label: "Mechanic provided the service", description: "Evidence shows the mechanic answered the question in good faith" },
  { category: "refund_decision", label: "Not enough evidence", description: "The customer could not show the service was not delivered" },
];
