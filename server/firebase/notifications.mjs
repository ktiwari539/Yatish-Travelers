import { ApiError } from "./repository.mjs";
/**
 * Format an alert for Resend. The safety copy is BCC on business notifications
 * only. Never include internal BCC recipients in customer acknowledgements.
 */
export function buildEmailPayload(env, job, reference, message) {
  const businessAlert = job.recipient === env.CRM_EMAIL_TO &&
    ['new_enquiry', 'confirmed_quote'].includes(job.purpose);
  return {
    from: env.CRM_EMAIL_FROM,
    to: [job.recipient],
    ...(businessAlert && env.CRM_EMAIL_BCC ? { bcc: [env.CRM_EMAIL_BCC] } : {}),
    ...(env.CRM_EMAIL_TO ? { reply_to: env.CRM_EMAIL_TO } : {}),
    subject: "Mateshwari Travellers — " + reference,
    text: message,
  };
}
/** Explicit owner-approved dispatch: reserve a job once; never retry uncertain sends automatically. */
export async function dispatchNotification(runtime, id) {
  const env = runtime.env;
  if (
    env.CRM_NOTIFICATIONS_MODE !== "live" ||
    env.CRM_NOTIFICATION_APPROVAL !== "owner-approved"
  )
    throw new ApiError("NOTIFICATIONS_DISABLED", 403);
  const ref = runtime.repository.docs.doc("notification_" + id);
  const job = await runtime.db.runTransaction(async (tx) => {
    const control = (
      await tx.get(runtime.repository.docs.doc("control"))
    ).data();
    if (control?.maintenance) throw new ApiError("MAINTENANCE", 503);
    const doc = await tx.get(ref);
    if (!doc.exists) throw new ApiError("NOT_FOUND", 404);
    const value = doc.data();
    if (value.status !== "preview")
      throw new ApiError("ALREADY_ATTEMPTED_RECONCILE_PROVIDER", 409);
    if (
      value.channel === "email" &&
      (!env.RESEND_API_KEY || !env.CRM_EMAIL_FROM)
    )
      throw new ApiError("EMAIL_NOT_CONFIGURED", 503);
    if (
      value.channel === "whatsapp" &&
      (!env.WHATSAPP_BUSINESS_TOKEN ||
        !env.WHATSAPP_PHONE_NUMBER_ID ||
        !env.WHATSAPP_TEMPLATE_NAME ||
        !env.WHATSAPP_GRAPH_VERSION)
    )
      throw new ApiError("WHATSAPP_NOT_CONFIGURED", 503);
    tx.update(ref, {
      status: "sending",
      attemptedAt: new Date().toISOString(),
      detail: "One attempt reserved. Reconcile provider before any retry.",
    });
    return value;
  });
  const record = await runtime.repository.get(job.enquiryId),
    reference = job.enquiryId.slice(0, 8).toUpperCase();
  const message = [
    "Mateshwari Travellers",
    "Reference: " + reference,
    "Customer: " + record.name,
    "Phone: " + (record.phone || "Not provided"),
    "Vehicle: " + (record.vehicle || "To be confirmed"),
    record.pickup + " → " + record.destination,
    job.quote
      ? "Quotation: ₹" + job.quote.amount
      : "Enquiry received. Staff will confirm availability.",
    "This is not a confirmed booking.",
  ].join("\n");
  let outcome;
  try {
    const response =
      job.channel === "email"
        ? await fetch("https://api.resend.com/emails", {
            method: "POST",
            signal: AbortSignal.timeout(10000),
            headers: {
              Authorization: "Bearer " + env.RESEND_API_KEY,
              "Content-Type": "application/json",
              "Idempotency-Key": job.id,
            },
            body: JSON.stringify(buildEmailPayload(env, job, reference, message)),
          })
        : await fetch(
            "https://graph.facebook.com/" +
              encodeURIComponent(env.WHATSAPP_GRAPH_VERSION) +
              "/" +
              encodeURIComponent(env.WHATSAPP_PHONE_NUMBER_ID) +
              "/messages",
            {
              method: "POST",
              signal: AbortSignal.timeout(10000),
              headers: {
                Authorization: "Bearer " + env.WHATSAPP_BUSINESS_TOKEN,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                messaging_product: "whatsapp",
                to: job.recipient,
                type: "template",
                template: {
                  name: env.WHATSAPP_TEMPLATE_NAME,
                  language: { code: env.WHATSAPP_TEMPLATE_LANG || "en" },
                  components: [
                    {
                      type: "body",
                      parameters: [{ type: "text", text: reference }],
                    },
                  ],
                },
              }),
            },
          );
    const result = await response.json().catch(() => ({}));
    outcome = response.ok
      ? {
          status: "accepted",
          providerId: result.id || result.messages?.[0]?.id || "",
          detail: "Provider accepted; inbox/device delivery is not confirmed.",
        }
      : {
          status: "failed",
          detail: "Provider rejected request. Reconcile before retry.",
        };
  } catch {
    outcome = {
      status: "unknown",
      detail:
        "Network outcome unknown. Reconcile provider before retry; no automatic resend.",
    };
  }
  await ref.update(outcome);
  return { id, ...outcome };
}


/** Dispatch only business alerts, never unapproved customer acknowledgements.
 * The transaction has already saved the enquiry/quote; failures must not lose it.
 * One equality query avoids needing a new composite Firestore index.
 */
export async function dispatchBusinessAlerts(runtime, enquiryId, purpose, quoteId = null, send = dispatchNotification) {
  const env = runtime.env;
  if (env.CRM_NOTIFICATIONS_MODE !== 'live' || env.CRM_NOTIFICATION_APPROVAL !== 'owner-approved') return [];
  if (!['new_enquiry', 'confirmed_quote'].includes(purpose)) throw new ApiError('INVALID_NOTIFICATION_PURPOSE');
  if (!/^[\w-]{16,100}$/.test(enquiryId)) throw new ApiError('INVALID_ID');
  const snapshot = await runtime.repository.docs.where('enquiryId', '==', enquiryId).get();
  const queued = snapshot.docs.map(d => d.data()).filter(job =>
    job.kind === 'notification' && job.enquiryId === enquiryId &&
    job.purpose === purpose && job.status === 'preview' &&
    (purpose !== 'confirmed_quote' || (quoteId && job.quote?.id === quoteId)) &&
    ((job.channel === 'email' && job.recipient === env.CRM_EMAIL_TO) ||
     (job.channel === 'whatsapp' && job.recipient === env.CRM_WHATSAPP_TO))
  ).slice(0, 2);
  return Promise.all(queued.map(async job => {
    try {
      const sent = await send(runtime, job.id);
      return {channel: job.channel, purpose: job.purpose, status: sent.status};
    } catch {
      return {channel: job.channel, purpose: job.purpose, status: 'error'};
    }
  }));
}
