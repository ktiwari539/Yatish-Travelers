import {
  initializeApp,
  getApps,
  applicationDefault,
  cert,
} from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getStore } from "@netlify/blobs";
import { identityPolicy } from "../../experiments/firebase/integration/owner-policy.mjs";
import { createFirebaseAdminAuthorizer } from "../../experiments/firebase/firebase-admin-auth.mjs";
import { ApiError, createCrmRepository } from "./repository.mjs";
import { createSiteContentStore } from "./site-content.mjs";
import { createMedia } from "./media.mjs";
export function validateCrmConfig(env, context = {}) {
  const emulator = Boolean(
    env.FIRESTORE_EMULATOR_HOST || env.FIREBASE_AUTH_EMULATOR_HOST,
  );
  if (emulator) {
    if (
      env.NETLIFY === "true" ||
      env.CRM_FIREBASE_PROJECT_ID !== "demo-mateshwari-poc" ||
      ![env.FIRESTORE_EMULATOR_HOST, env.FIREBASE_AUTH_EMULATOR_HOST].every(
        (v) => /^127\.0\.0\.1:\d+$/.test(v || ""),
      )
    )
      throw Error(
        "Only both loopback emulators and demo project allowed locally",
      );
  } else if (
    env.NETLIFY !== "true" ||
    context.site?.id !== "20dab8cd-fdc1-4196-937f-7c779661cf47" ||
    context.deploy?.context !== "production" ||
    env.CRM_FIREBASE_PROJECT_ID !== "mateshwari-travellers" ||
    env.CRM_RELEASE_ENABLED !== "true"
  )
    throw Error("Explicit single-project release configuration required");
  if (!/^[a-f0-9]{64}$/.test(env.CRM_RATE_SALT || ""))
    throw Error("Runtime rate salt required");
  if (!/^[a-f0-9]{64}$/.test(env.CRM_BACKUP_KEY || ""))
    throw Error("Runtime backup key required");
  if (env.CRM_RATE_SALT === env.CRM_BACKUP_KEY)
    throw Error("Runtime security keys must be independent");
  if (!emulator && Boolean(env.FIREBASE_CLIENT_EMAIL) !== Boolean(env.FIREBASE_PRIVATE_KEY))
    throw Error("Incomplete Firebase service account configuration");
  if (!["disabled", "live"].includes(env.CRM_NOTIFICATIONS_MODE || "disabled"))
    throw Error("Invalid notification mode");
  if (env.CRM_NOTIFICATIONS_MODE === "live") {
    if (env.CRM_NOTIFICATION_APPROVAL !== "owner-approved")
      throw Error("Notification approval required");
    if (!env.RESEND_API_KEY || !env.CRM_EMAIL_FROM || !env.CRM_EMAIL_TO ||
        !env.WHATSAPP_BUSINESS_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID ||
        !env.WHATSAPP_TEMPLATE_NAME || !env.WHATSAPP_GRAPH_VERSION ||
        !/^\d{10,15}$/.test(env.CRM_WHATSAPP_TO || ""))
      throw Error("Both business alert providers must be configured before live mode");
    // Owner-required backup copy must be configured and distinct from the primary.
    const validEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value || "");
    if (!validEmail(env.CRM_EMAIL_TO) || !validEmail(env.CRM_EMAIL_BCC) ||
        env.CRM_EMAIL_TO.toLowerCase() === env.CRM_EMAIL_BCC.toLowerCase())
      throw Error("Distinct valid primary email and backup BCC are required before live mode");
  }
  return {
    emulator,
    projectId: env.CRM_FIREBASE_PROJECT_ID,
    backupKey: env.CRM_BACKUP_KEY,
  };
}
export function createRuntime(env, context, { mediaStore, backupStore } = {}) {
  const config = validateCrmConfig(env, context),
    policy = identityPolicy(config.projectId, env.CRM_ADMIN_UIDS);
  // Privileged credentials are consumed only inside the provider runtime.
  const credential = !config.emulator
    ? env.FIREBASE_PRIVATE_KEY
      ? cert({
          projectId: config.projectId,
          clientEmail: env.FIREBASE_CLIENT_EMAIL,
          privateKey: env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
        })
      : applicationDefault()
    : undefined;
  const app =
    getApps().find((a) => a.name === "mateshwari-crm") ||
    initializeApp(
      { projectId: config.projectId, ...(credential ? { credential } : {}) },
      "mateshwari-crm",
    );
  const db = getFirestore(app),
    auth = getAuth(app);
  const repository = createCrmRepository(db, {
    timestamp: () => FieldValue.serverTimestamp(),
    rateSalt: env.CRM_RATE_SALT,
    businessEmail: env.CRM_EMAIL_TO,
    businessWhatsApp: env.CRM_WHATSAPP_TO,
  });
  const authorize = createFirebaseAdminAuthorizer({
    verifyIdToken: (token, revoked) => auth.verifyIdToken(token, revoked),
    ...policy,
  });
  const media = createMedia(
    mediaStore ||
      getStore({ name: "mateshwari-crm-media", consistency: "strong" }),
    repository,
  );
  return {
    ...config,
    db,
    auth,
    repository,
    siteContent: createSiteContentStore(db, () => FieldValue.serverTimestamp(), async (path) => {
      if (!(await media.read(path.slice(5)))) throw new ApiError('CONTENT_IMAGE_NOT_FOUND', 422);
    }),
    authorize,
    media,
    backups:
      backupStore ||
      getStore({ name: "mateshwari-crm-backups", consistency: "strong" }),
    notificationConfig: {
      mode: env.CRM_NOTIFICATIONS_MODE || "disabled",
      businessEmail: env.CRM_EMAIL_TO || "",
      businessEmailBcc: env.CRM_EMAIL_BCC || "",
      businessWhatsApp: env.CRM_WHATSAPP_TO || "",
      emailReady: Boolean(env.RESEND_API_KEY && env.CRM_EMAIL_FROM),
      whatsappReady: Boolean(
        env.WHATSAPP_BUSINESS_TOKEN &&
          env.WHATSAPP_PHONE_NUMBER_ID &&
          env.WHATSAPP_TEMPLATE_NAME &&
          env.WHATSAPP_GRAPH_VERSION,
      ),
    },
    env,
  };
}
