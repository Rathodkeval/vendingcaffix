import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore, Firestore, FieldPath } from 'firebase-admin/firestore';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { getConfiguredMachineSeeds } from '../config/db';
import { AppError, ConflictError, ServiceUnavailableError } from './errors';
import { reconcileOrderRefundRecords } from './refunds';
import logger from './logger';

let firestore: Firestore | null = null;
let testFirestoreOverride: any | null = null;
let testInitErrorOverride: Error | null = null;
let lastInitializedSignature: string | null = null;
let moduleInitError: Error | null = null;
let firestoreSeededForInstance: any | null = null;
let firestoreSeedPromise: Promise<void> | null = null;
const analyticsInvalidationListeners = new Set<() => void>();

export function registerAnalyticsCacheInvalidator(fn: () => void): void {
  analyticsInvalidationListeners.add(fn);
}

export function notifyAnalyticsMutation(): void {
  for (const fn of analyticsInvalidationListeners) {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  }
}

class VersionedMirrorStore {
  private readonly store = new Map<string, any>();
  private readonly epochs = new Map<string, number>();
  private counter = 0;

  has(id: string): boolean {
    return this.store.has(id);
  }

  get(id: string): any | undefined {
    return this.store.get(id);
  }

  set(id: string, value: any): void {
    this.store.set(id, value);
    this.epochs.set(id, ++this.counter);
  }

  delete(id: string): void {
    this.store.delete(id);
    this.epochs.set(id, ++this.counter);
  }

  clear(): void {
    this.store.clear();
    this.epochs.clear();
    this.counter = 0;
  }

  keys(): IterableIterator<string> {
    return this.store.keys();
  }

  values(): IterableIterator<any> {
    return this.store.values();
  }

  entries(): IterableIterator<[string, any]> {
    return this.store.entries();
  }

  getEpoch(id: string): number {
    return this.epochs.get(id) ?? 0;
  }

  captureEpochs(): Map<string, number> {
    const snapshot = new Map<string, number>();
    for (const key of this.store.keys()) {
      snapshot.set(key, this.getEpoch(key));
    }
    return snapshot;
  }

  setIfUnchanged(id: string, expectedEpoch: number, value: any): void {
    if (this.getEpoch(id) === expectedEpoch) {
      this.set(id, value);
    }
  }

  deleteIfUnchanged(id: string, expectedEpoch: number): void {
    if (this.getEpoch(id) === expectedEpoch) {
      this.delete(id);
    }
  }

  /**
   * Reconciles an authoritative Firestore collection snapshot into the cache
   * without discarding concurrent mutations made while the fetch was in flight.
   */
  reconcileSnapshot(preFetchEpochs: Map<string, number>, fetchedEntries: Map<string, any>): void {
    for (const [id, record] of fetchedEntries.entries()) {
      const epochBefore = preFetchEpochs.get(id) ?? 0;
      this.setIfUnchanged(id, epochBefore, record);
    }
    for (const [id, epochBefore] of preFetchEpochs.entries()) {
      if (!fetchedEntries.has(id)) {
        this.deleteIfUnchanged(id, epochBefore);
      }
    }
  }
}

// In-memory mirror of synced Firebase orders, machines, and users (for local verification and testing when Firebase Admin credentials are not configured)
const syncedOrdersStore = new VersionedMirrorStore();
const syncedMachinesStore = new VersionedMirrorStore();
const syncedUsersStore = new Map<string, any>();

export function isStrictFirebaseEnvironment(): boolean {
  const vercelEnv = (process.env.VERCEL_ENV || '').trim().toLowerCase();
  if (vercelEnv === 'preview' || vercelEnv === 'production') {
    return true;
  }
  if (process.env.STRICT_FIREBASE_VALIDATION === 'true') {
    return true;
  }
  return false;
}

export function isFirestoreActive(): boolean {
  return Boolean(firestore);
}

export function getFirestoreInstance(): Firestore | null {
  return firestore;
}

function handleFirestoreFailure(context: string, error: unknown): never {
  if (error instanceof ServiceUnavailableError) {
    logger.error(`${context}: ${error.message}`);
    throw error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  logger.error(`${context}: ${detail}`);
  throw new ServiceUnavailableError(`Firestore service unavailable (${context}): ${detail}`);
}

export function setFirestoreForTesting(options: {
  firestoreInstance?: any | null;
  initError?: Error | null;
  clearStores?: boolean;
}): void {
  if ('firestoreInstance' in options) {
    testFirestoreOverride = options.firestoreInstance ?? null;
  }
  if ('initError' in options) {
    testInitErrorOverride = options.initError ?? null;
  }
  firestore = testFirestoreOverride as Firestore | null;
  lastInitializedSignature = null;
  moduleInitError = null;
  firestoreSeededForInstance = null;
  firestoreSeedPromise = null;
  if (options.clearStores) {
    syncedOrdersStore.clear();
    syncedMachinesStore.clear();
    syncedUsersStore.clear();
  }
  notifyAnalyticsMutation();
}

export function resetFirestoreSeedStateForTesting(): void {
  firestoreSeededForInstance = null;
  firestoreSeedPromise = null;
  syncedOrdersStore.clear();
  syncedMachinesStore.clear();
  syncedUsersStore.clear();
  notifyAnalyticsMutation();
}

export const PRODUCTION_FIREBASE_PROJECT_ID = 'caffix-vending';
export const STAGING_FIREBASE_PROJECT_ID = 'caffix-staging';

/**
 * Validates the Firebase environment and initializes the Firebase Admin Firestore client.
 * - Fails closed (HTTP 503 ServiceUnavailableError) when credentials are missing or invalid in
 *   Vercel Preview/Production (`VERCEL_ENV=preview|production`), when `STRICT_FIREBASE_VALIDATION=true`,
 *   or when partial/invalid Firebase credentials are provided.
 * - Enforces strict environment isolation:
 *   - `VERCEL_ENV=production` accepts ONLY `FIREBASE_PROJECT_ID=caffix-vending`
 *   - `VERCEL_ENV=preview` accepts ONLY `FIREBASE_PROJECT_ID=caffix-staging`
 */
export function ensureFirebaseReady(): void {
  const vercelEnv = (process.env.VERCEL_ENV || '').trim().toLowerCase();
  const projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKey = process.env.FIREBASE_PRIVATE_KEY
    ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n').trim()
    : '';

  // 0. Official Firestore Emulator Host Support (Local Development & Integration Testing only)
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    if (vercelEnv === 'production' || vercelEnv === 'preview') {
      firestore = null;
      throw new ServiceUnavailableError(
        `Firebase environment guard: FIRESTORE_EMULATOR_HOST is strictly forbidden in Vercel ${vercelEnv} (HTTP 503).`
      );
    }
    const emuProjectId = projectId || 'demo-caffix-emulator';
    const forbiddenProjectIds = new Set(['caffix-vending', 'caffix-staging']);
    if (forbiddenProjectIds.has(emuProjectId.toLowerCase())) {
      firestore = null;
      throw new ServiceUnavailableError(
        `Firebase environment guard: Emulator cannot connect to production/staging project ID "${emuProjectId}" (HTTP 503).`
      );
    }
    if (!emuProjectId.startsWith('demo-') && emuProjectId !== 'caffix-emulator') {
      firestore = null;
      throw new ServiceUnavailableError(
        `Firebase environment guard: Emulator project ID must start with "demo-" or be "caffix-emulator"; received "${emuProjectId}" (HTTP 503).`
      );
    }
    const signature = `emulator|${emuProjectId}|${process.env.FIRESTORE_EMULATOR_HOST}`;
    if (firestore && lastInitializedSignature === signature && !moduleInitError) {
      return;
    }
    try {
      const appName = `caffix-emulator-${emuProjectId}`;
      const existingApp = getApps().find(
        (a) => a?.name === appName || a?.options?.projectId === emuProjectId
      );
      const appInstance = existingApp || initializeApp({ projectId: emuProjectId }, appName);
      firestore = getFirestore(appInstance);
      lastInitializedSignature = signature;
      moduleInitError = null;
      logger.info(
        `Firebase Admin SDK connected to local Firestore Emulator at ${process.env.FIRESTORE_EMULATOR_HOST} (project: ${emuProjectId})`
      );
      return;
    } catch (err: any) {
      firestore = null;
      moduleInitError = err;
      throw new ServiceUnavailableError(`Failed to connect to local Firestore Emulator: ${err?.message || err}`);
    }
  }

  const strictMode = isStrictFirebaseEnvironment();
  const hasAnyCredential = Boolean(projectId || clientEmail || privateKey);
  const hasAllCredentials = Boolean(projectId && clientEmail && privateKey);

  // 1. Missing or incomplete credentials check
  if ((strictMode || hasAnyCredential) && !hasAllCredentials) {
    firestore = null;
    throw new ServiceUnavailableError(
      'Firebase credentials (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY) are missing or incomplete. Failing closed (HTTP 503) instead of falling back to MockDatabase.'
    );
  }

  // 2. Strict Production & Preview Firebase Project-ID Isolation Guards
  if (vercelEnv === 'production' || vercelEnv === 'preview') {
    const envProdOverride = (process.env.PRODUCTION_FIREBASE_PROJECT_ID || '').trim();
    const envStagingOverride = (process.env.STAGING_FIREBASE_PROJECT_ID || '').trim();
    const forbiddenIds = new Set(
      String(process.env.FORBIDDEN_FIREBASE_PROJECT_ID || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
    const lowerProjectId = projectId.toLowerCase();

    if (forbiddenIds.has(lowerProjectId)) {
      firestore = null;
      throw new ServiceUnavailableError(
        `Firebase environment guard: Refusing forbidden Firebase project "${projectId}" in ${vercelEnv} (HTTP 503).`
      );
    }

    if (vercelEnv === 'production') {
      if (
        envProdOverride &&
        envProdOverride !== PRODUCTION_FIREBASE_PROJECT_ID
      ) {
        firestore = null;
        throw new ServiceUnavailableError(
          `Production environment guard: Conflicting PRODUCTION_FIREBASE_PROJECT_ID ("${envProdOverride}"); only "${PRODUCTION_FIREBASE_PROJECT_ID}" is permitted (HTTP 503).`
        );
      }
      if (envStagingOverride && envStagingOverride.toLowerCase() === lowerProjectId) {
        firestore = null;
        throw new ServiceUnavailableError(
          `Production environment guard: Refusing staging Firebase project "${projectId}" in Vercel Production (HTTP 503).`
        );
      }
      if (projectId !== PRODUCTION_FIREBASE_PROJECT_ID) {
        firestore = null;
        throw new ServiceUnavailableError(
          `Production environment guard: FIREBASE_PROJECT_ID ("${projectId}") must be "${PRODUCTION_FIREBASE_PROJECT_ID}" in Vercel Production (HTTP 503).`
        );
      }
    }

    if (vercelEnv === 'preview') {
      if (
        envStagingOverride &&
        envStagingOverride !== STAGING_FIREBASE_PROJECT_ID
      ) {
        firestore = null;
        throw new ServiceUnavailableError(
          `Preview environment guard: Conflicting STAGING_FIREBASE_PROJECT_ID ("${envStagingOverride}"); only "${STAGING_FIREBASE_PROJECT_ID}" is permitted (HTTP 503).`
        );
      }
      if (
        (envProdOverride && envProdOverride.toLowerCase() === lowerProjectId) ||
        lowerProjectId === PRODUCTION_FIREBASE_PROJECT_ID
      ) {
        firestore = null;
        throw new ServiceUnavailableError(
          `Preview environment guard: Refusing to connect to production Firebase project "${projectId}" in Vercel Preview (HTTP 503).`
        );
      }
      if (projectId !== STAGING_FIREBASE_PROJECT_ID) {
        firestore = null;
        throw new ServiceUnavailableError(
          `Preview environment guard: FIREBASE_PROJECT_ID ("${projectId}") must be "${STAGING_FIREBASE_PROJECT_ID}" in Vercel Preview (HTTP 503).`
        );
      }
    }
  }

  // 3. Test overrides (evaluated after credential & Preview project ID guards)
  if (testInitErrorOverride) {
    firestore = null;
    throw new ServiceUnavailableError(
      `Firebase Admin initialization failed: ${testInitErrorOverride.message}`
    );
  }

  if (testFirestoreOverride) {
    firestore = testFirestoreOverride as Firestore;
    return;
  }

  // 4. Local development / unit tests without Firebase credentials
  if (!hasAllCredentials) {
    firestore = null;
    return;
  }

  // 5. Real Firebase Admin SDK initialization (fail-closed on invalid certificate or init error)
  const keyDigest = crypto.createHash('sha256').update(privateKey).digest('hex');
  const signature = `${projectId}|${clientEmail}|${keyDigest}`;
  if (firestore && lastInitializedSignature === signature && !moduleInitError) {
    return;
  }

  try {
    const credential = cert({
      projectId,
      clientEmail,
      privateKey
    });
    const appName = `caffix-${projectId}`;
    const existingApp = getApps().find(
      (a) => a?.name === appName || a?.options?.projectId === projectId
    );
    const appInstance = existingApp || initializeApp({ credential, projectId }, appName);
    firestore = getFirestore(appInstance);
    lastInitializedSignature = signature;
    moduleInitError = null;
    logger.info(`Firebase Admin SDK initialized successfully for project ${projectId}`);
  } catch (error: any) {
    firestore = null;
    moduleInitError = new Error('Invalid Firebase Admin service account credential configuration');
    logger.error(
      `Failed to initialize Firebase Admin SDK for project ${projectId} (code: ${error?.code || 'invalid-credential'})`
    );
    throw new ServiceUnavailableError(
      'Firebase Admin initialization failed: invalid service account configuration (HTTP 503).'
    );
  }
}

// Attempt initial load-time setup only when all credentials are provided and valid, capturing any error for request-time fail-closed handling
try {
  if (
    process.env.FIREBASE_PROJECT_ID &&
    process.env.FIREBASE_CLIENT_EMAIL &&
    process.env.FIREBASE_PRIVATE_KEY
  ) {
    ensureFirebaseReady();
  } else {
    logger.warn('Firebase credentials not set. Firestore synchronization is disabled for local non-strict mode.');
  }
} catch (error: any) {
  moduleInitError = error instanceof Error ? error : new Error(String(error));
}

export const HEARTBEAT_TIMEOUT_MS = 90 * 1000; // 90 seconds offline timeout
export type DesiredMode = 'RUNNING' | 'MAINTENANCE';
export type ConnectionStatus = 'ONLINE' | 'OFFLINE';

export function normalizeDesiredMode(modeOrStatus?: string | null): DesiredMode {
  if (!modeOrStatus) return 'RUNNING';
  const normalized = String(modeOrStatus).trim().toUpperCase();
  if (normalized === 'MAINTENANCE') {
    return 'MAINTENANCE';
  }
  return 'RUNNING';
}

export function desiredModeToLegacyStatus(desiredMode: DesiredMode): 'online' | 'maintenance' {
  return desiredMode === 'MAINTENANCE' ? 'maintenance' : 'online';
}

export function computeConnectionStatus(
  lastSeen?: string | null,
  nowMs: number = Date.now()
): ConnectionStatus {
  if (!lastSeen || typeof lastSeen !== 'string' || !lastSeen.trim()) {
    return 'OFFLINE';
  }
  const parsedMs = Date.parse(lastSeen);
  if (Number.isNaN(parsedMs)) {
    return 'OFFLINE';
  }
  const elapsedMs = nowMs - parsedMs;
  // Allow small clock skew up to 30s into the future, and up to 90s in the past
  return elapsedMs <= HEARTBEAT_TIMEOUT_MS && elapsedMs >= -30_000 ? 'ONLINE' : 'OFFLINE';
}

export function getSyncedFirebaseOrder(orderId: string): any | undefined {
  return syncedOrdersStore.get(orderId);
}

export function getAllSyncedFirebaseOrders(): any[] {
  return Array.from(syncedOrdersStore.values());
}

export function updateSyncedFirebaseOrder(orderId: string, partial: any): void {
  const normalizedId = String(orderId).trim();
  const existing = syncedOrdersStore.get(normalizedId);
  if (existing) {
    syncedOrdersStore.set(normalizedId, { ...existing, ...partial });
  }
  notifyAnalyticsMutation();
}

export function getSyncedFirebaseMachine(machineId: string): any | undefined {
  return syncedMachinesStore.get(machineId);
}

export async function checkOrderExistsInFirebase(orderId: string): Promise<boolean> {
  if (!orderId) return false;
  const normalizedId = String(orderId).trim();

  ensureFirebaseReady();
  if (!firestore) {
    return syncedOrdersStore.has(normalizedId);
  }

  const epochBefore = syncedOrdersStore.getEpoch(normalizedId);
  try {
    const snap = await firestore.collection('orders').doc(normalizedId).get();
    if (!snap.exists) {
      syncedOrdersStore.deleteIfUnchanged(normalizedId, epochBefore);
      return false;
    }
    return true;
  } catch (error) {
    handleFirestoreFailure(`Failed to check order uniqueness for ${normalizedId} in Firestore`, error);
    return false;
  }
}

function sanitizeOrderPayload(order: any): any {
  const sanitizedOrder: any = {};
  for (const key of Object.keys(order || {})) {
    if (order[key] !== undefined) {
      sanitizedOrder[key] = order[key];
    }
  }

  // Keep only extra_sugar in Firebase console (always 1)
  delete sanitizedOrder.sugar;
  sanitizedOrder.extra_sugar = 1;

  // Ensure coffee field is populated alongside product_name for Raspberry Pi compatibility
  if (sanitizedOrder.product_name && !sanitizedOrder.coffee) {
    sanitizedOrder.coffee = sanitizedOrder.product_name;
  }

  return sanitizedOrder;
}

export interface AtomicOrderTransitionInput {
  order: any;
  targetStatus: string;
  productName?: string;
  razorpayPaymentId?: string | null;
  razorpaySignature?: string | null;
  capturedAmountPaise?: number | null;
  paidAtIso?: string | null;
  expiresAtIso?: string | null;
  allowPaidOrderRecovery?: boolean;
  webhookFencing?: { provider: string; eventId: string; claimCount: number } | null;
}

export interface AtomicOrderTransitionResult {
  didTransition: boolean;
  didTransitionFromPendingToActive: boolean;
  alreadyProcessed: boolean;
  rejectedByStateGuard?: boolean;
  alreadyClaimedOrDispensed: boolean;
  authoritativeOrder: any;
}

/**
 * Executes an atomic cross-instance order status transition inside a Firestore transaction.
 * Returns null when Firestore is disabled (local non-strict mode).
 * Prevents concurrent Vercel instances or duplicate webhooks from double-processing paid transitions,
 * overwriting paid/completed/dispensing orders with late FAILED/CANCELLED events,
 * or resetting Raspberry Pi dispense_status ('DISPENSING' | 'DISPENSED') back to 'QUEUED'.
 */
export async function commitOrderTransitionInFirebase(
  input: AtomicOrderTransitionInput
): Promise<AtomicOrderTransitionResult | null> {
  ensureFirebaseReady();
  if (!firestore) {
    return null;
  }

  const sanitizedOrder = sanitizeOrderPayload(input.order);
  const orderId = String(sanitizedOrder.id);
  const targetStatus = String(input.targetStatus).toUpperCase();
  const nowIso = new Date().toISOString();

  try {
    const result = await firestore.runTransaction(async (tx) => {
      // F-1 Fencing Guard: Validate webhook claim generation inside authoritative transaction
      if (input.webhookFencing) {
        const whDocRef = firestore!.collection('webhook_events').doc(`${input.webhookFencing.provider}_${input.webhookFencing.eventId}`);
        const whSnap = await tx.get(whDocRef);
        if (whSnap.exists) {
          const whData = whSnap.data() as any;
          if (whData.claim_count !== undefined && whData.claim_count !== input.webhookFencing.claimCount) {
            throw new ConflictError(
              `[STALE_WEBHOOK_WORKER] Webhook claim generation superseded for event ${input.webhookFencing.eventId}: current=${whData.claim_count}, worker=${input.webhookFencing.claimCount}`
            );
          }
        }
      }

      const orderRef = firestore!.collection('orders').doc(orderId);
      const orderSnap = await tx.get(orderRef);
      const existingData = orderSnap.exists ? orderSnap.data() || {} : {};

      if (existingData.machine_id && existingData.machine_id !== sanitizedOrder.machine_id) {
        logger.warn(
          `Prevented machine_id overwrite on order ${orderId}: existing=${existingData.machine_id}, attempted=${sanitizedOrder.machine_id}`
        );
        sanitizedOrder.machine_id = existingData.machine_id;
      }

      const currentStatus = String(
        existingData.status || sanitizedOrder.status || 'PENDING'
      ).toUpperCase();
      const currentDispenseStatus = String(existingData.dispense_status || '').toUpperCase();
      const alreadyClaimedOrDispensed =
        existingData.dispensed === true ||
        currentDispenseStatus === 'CLAIMING' ||
        currentDispenseStatus === 'DISPENSING' ||
        currentDispenseStatus === 'DISPENSED' ||
        currentDispenseStatus === 'FAILED' ||
        currentDispenseStatus === 'EXPIRED';
      const isPaidOrActive =
        ['PAID', 'PREPARING', 'COMPLETED'].includes(currentStatus) ||
        ['QUEUED', 'DISPENSING', 'DISPENSED'].includes(currentDispenseStatus) ||
        existingData.dispensed === true;

      const isAlreadyProcessed =
        currentStatus === targetStatus ||
        (currentStatus === 'COMPLETED' &&
          (targetStatus === 'PAID' || targetStatus === 'PREPARING')) ||
        ((currentStatus === 'PAID' || currentStatus === 'PREPARING') && targetStatus === 'PAID');

      if (isAlreadyProcessed) {
        if (input.capturedAmountPaise !== undefined && input.capturedAmountPaise !== null) {
          const incomingCap = Number(input.capturedAmountPaise);
          const currentCap = existingData.captured_amount_paise;
          if (Number.isInteger(incomingCap) && incomingCap > 0) {
            if (currentCap === undefined || currentCap === null) {
              const capUpdates: any = {
                captured_amount_paise: incomingCap,
                updated_at: nowIso
              };
              if (input.razorpayPaymentId && !existingData.razorpay_payment_id) {
                capUpdates.razorpay_payment_id = input.razorpayPaymentId;
              }
              if (input.razorpaySignature && !existingData.razorpay_signature) {
                capUpdates.razorpay_signature = input.razorpaySignature;
              }
              tx.set(orderRef, capUpdates, { merge: true });
              existingData.captured_amount_paise = incomingCap;
              if (capUpdates.razorpay_payment_id) existingData.razorpay_payment_id = capUpdates.razorpay_payment_id;
              if (capUpdates.razorpay_signature) existingData.razorpay_signature = capUpdates.razorpay_signature;
            } else if (currentCap !== incomingCap) {
              logger.warn(
                `Conflicting captured_amount_paise for order ${orderId}: existing=${currentCap}, incoming=${incomingCap}. Rejecting overwrite.`
              );
            }
          }
        }

        return {
          didTransition: false,
          didTransitionFromPendingToActive: false,
          alreadyProcessed: true,
          rejectedByStateGuard: false,
          alreadyClaimedOrDispensed,
          authoritativeOrder: { ...existingData, id: existingData.id || orderId }
        };
      }

      // E-1 Dispensing Safety Guard (Authoritative Atomic Firestore Transaction)
      // Strictly block dispensing transitions (PREPARING, DISPENSING, COMPLETED)
      // if order is fully refunded or has an active in-flight pending refund reservation.
      const isDispensingTransition =
        ['PREPARING', 'DISPENSING', 'COMPLETED'].includes(targetStatus) ||
        String(sanitizedOrder.dispense_status || '').toUpperCase() === 'DISPENSING';

      if (isDispensingTransition) {
        const orderRefundStatus = String(existingData.refund_status || '').toUpperCase();
        const pendingRefundPaise = Number(existingData.pending_refund_amount_paise || 0);

        if (orderRefundStatus === 'FULL') {
          logger.warn(
            `Dispensing transition to ${targetStatus} rejected for fully refunded order ${orderId} (refund_status=FULL)`
          );
          return {
            didTransition: false,
            didTransitionFromPendingToActive: false,
            alreadyProcessed: true,
            rejectedByStateGuard: true,
            conflictReason: `Cannot dispense order ${orderId}: order is fully refunded (refund_status=FULL)`,
            alreadyClaimedOrDispensed,
            authoritativeOrder: { ...existingData, id: existingData.id || orderId }
          };
        }

        if (pendingRefundPaise > 0) {
          logger.warn(
            `Dispensing transition to ${targetStatus} rejected for order ${orderId} with pending refund of ${pendingRefundPaise} paise`
          );
          return {
            didTransition: false,
            didTransitionFromPendingToActive: false,
            alreadyProcessed: true,
            rejectedByStateGuard: true,
            conflictReason: `Cannot dispense order ${orderId}: order has pending refund reservation (${pendingRefundPaise} paise)`,
            alreadyClaimedOrDispensed,
            authoritativeOrder: { ...existingData, id: existingData.id || orderId }
          };
        }
      }

      // Guard against overwriting paid/preparing/completed/dispensing/dispensed orders with FAILED, CANCELLED, or PENDING,
      // mutating already-COMPLETED/DISPENSED orders (except finalizing PAID/PREPARING -> COMPLETED once DISPENSED),
      // or transitioning CLOSED unpaid orders without verified payment recovery.
      const isNonPaidTarget = ['FAILED', 'CANCELLED', 'PENDING'].includes(targetStatus);
      const transitionToActive = ['PAID', 'PREPARING', 'COMPLETED'].includes(targetStatus);
      const isClosedUnpaidOrigin = currentStatus === 'FAILED' || currentStatus === 'CANCELLED';
      const isFinalizingDispensedOrder =
        (currentStatus === 'PAID' || currentStatus === 'PREPARING') &&
        targetStatus === 'COMPLETED' &&
        (currentDispenseStatus === 'DISPENSED' || existingData.dispensed === true);

      if (
        (isNonPaidTarget && isPaidOrActive) ||
        currentStatus === 'COMPLETED' ||
        (!isFinalizingDispensedOrder &&
          (currentDispenseStatus === 'DISPENSED' || existingData.dispensed === true)) ||
        (isNonPaidTarget && currentStatus !== 'PENDING') ||
        (isClosedUnpaidOrigin && !(input.allowPaidOrderRecovery && targetStatus === 'PAID'))
      ) {
        return {
          didTransition: false,
          didTransitionFromPendingToActive: false,
          alreadyProcessed: true,
          rejectedByStateGuard: !(isNonPaidTarget && isClosedUnpaidOrigin),
          alreadyClaimedOrDispensed,
          authoritativeOrder: { ...existingData, id: existingData.id || orderId }
        };
      }

      const canPromoteToActive =
        currentStatus === 'PENDING' ||
        (Boolean(input.allowPaidOrderRecovery) && isClosedUnpaidOrigin && targetStatus === 'PAID');
      const didTransitionFromPendingToActive = canPromoteToActive && transitionToActive;

      const payloadToWrite: any = {
        ...sanitizedOrder,
        status: targetStatus,
        refund_status: existingData.refund_status || sanitizedOrder.refund_status || 'NONE',
        updated_at: nowIso
      };

      if (didTransitionFromPendingToActive && targetStatus === 'PAID') {
        const resolvedPaidAt = existingData.paid_at || input.paidAtIso || nowIso;
        payloadToWrite.paid_at = resolvedPaidAt;
        if (!alreadyClaimedOrDispensed) {
          payloadToWrite.expires_at =
            input.expiresAtIso ||
            existingData.expires_at ||
            sanitizedOrder.expires_at ||
            null;
        }
      }

      if (existingData.razorpay_payment_id) {
        payloadToWrite.razorpay_payment_id = existingData.razorpay_payment_id;
      } else if (input.razorpayPaymentId && !isNonPaidTarget) {
        payloadToWrite.razorpay_payment_id = input.razorpayPaymentId;
      }

      if (existingData.razorpay_signature) {
        payloadToWrite.razorpay_signature = existingData.razorpay_signature;
      } else if (input.razorpaySignature && !isNonPaidTarget) {
        payloadToWrite.razorpay_signature = input.razorpaySignature;
      }

      if (existingData.captured_amount_paise !== undefined && existingData.captured_amount_paise !== null) {
        payloadToWrite.captured_amount_paise = existingData.captured_amount_paise;
      } else if (input.capturedAmountPaise !== undefined && input.capturedAmountPaise !== null && !isNonPaidTarget) {
        payloadToWrite.captured_amount_paise = Number(input.capturedAmountPaise);
      }

      if (alreadyClaimedOrDispensed) {
        if (existingData.dispense_status) {
          payloadToWrite.dispense_status = existingData.dispense_status;
        }
        if (existingData.dispensed !== undefined) {
          payloadToWrite.dispensed = existingData.dispensed;
        }
      } else if (targetStatus === 'PAID' || targetStatus === 'COMPLETED') {
        payloadToWrite.dispense_status = 'QUEUED';
      } else if (targetStatus === 'PENDING' && !existingData.dispense_status) {
        payloadToWrite.dispense_status = 'PENDING';
      } else if (targetStatus === 'CANCELLED' || targetStatus === 'FAILED') {
        payloadToWrite.dispense_status = targetStatus;
      }

      tx.set(orderRef, payloadToWrite, { merge: true });

      return {
        didTransition: true,
        didTransitionFromPendingToActive,
        alreadyProcessed: false,
        rejectedByStateGuard: false,
        alreadyClaimedOrDispensed,
        authoritativeOrder: { ...existingData, ...payloadToWrite, id: orderId }
      };
    });

    if (result.authoritativeOrder) {
      syncedOrdersStore.set(orderId, result.authoritativeOrder);
    }
    notifyAnalyticsMutation();

    return result;
  } catch (error: any) {
    if (error instanceof AppError) {
      throw error;
    }
    handleFirestoreFailure(`Failed atomic order transition for ${orderId}`, error);
  }
}

export async function syncOrderToFirebase(
  order: any,
  options: { createOnly?: boolean } = {}
): Promise<void> {
  ensureFirebaseReady();

  // Sanitize order properties to remove undefined values before uploading to Firestore
  const sanitizedOrder = sanitizeOrderPayload(order);

  const nowIso = new Date().toISOString();

  // Maintain local mirror for deterministic inspection
  const existingLocal = syncedOrdersStore.get(order.id) || {};
  const terminalDispenseStates = ['DISPENSING', 'DISPENSED'];
  let nextDispenseStatus = sanitizedOrder.dispense_status || existingLocal.dispense_status;
  if (!nextDispenseStatus && !terminalDispenseStates.includes(existingLocal.dispense_status)) {
    if (sanitizedOrder.status === 'PAID' || sanitizedOrder.status === 'COMPLETED') {
      nextDispenseStatus = 'QUEUED';
    } else if (sanitizedOrder.status === 'PENDING') {
      nextDispenseStatus = 'PENDING';
    } else if (sanitizedOrder.status === 'CANCELLED' || sanitizedOrder.status === 'FAILED') {
      nextDispenseStatus = sanitizedOrder.status;
    }
  }

  const mergedPayload = {
    ...existingLocal,
    ...sanitizedOrder,
    ...(nextDispenseStatus ? { dispense_status: nextDispenseStatus } : {}),
    updated_at: nowIso
  };
  if (options.createOnly && !firestore && syncedOrdersStore.has(order.id)) {
    throw new Error(`ORDER_ID_COLLISION: Order ID ${order.id} already exists in Firestore mirror`);
  }

  if (!firestore) {
    syncedOrdersStore.set(order.id, mergedPayload);
    logger.debug(`Firebase Firestore not initialized. Stored order in local mirror: ${order.id} (machine_id: ${sanitizedOrder.machine_id})`);
    return;
  }

  try {
    const docRef = firestore.collection('orders').doc(order.id);
    const committedPayload = await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (options.createOnly && snap.exists) {
        throw new Error(`ORDER_ID_COLLISION: Order ID ${order.id} already exists in Firestore`);
      }
      const existingData = snap.exists ? snap.data() || {} : {};

      // Never overwrite machine_id once an order document exists in Firestore
      if (existingData.machine_id && existingData.machine_id !== sanitizedOrder.machine_id) {
        logger.warn(`Prevented machine_id overwrite on order ${order.id}: existing=${existingData.machine_id}, attempted=${sanitizedOrder.machine_id}`);
        sanitizedOrder.machine_id = existingData.machine_id;
      }

      // Prevent duplicate dispensing or reverting failed/expired orders back to QUEUED
      const existingDispenseUpper = String(existingData.dispense_status || '').toUpperCase();
      const alreadyClaimedOrDispensed =
        existingData.dispensed === true ||
        existingDispenseUpper === 'CLAIMING' ||
        existingDispenseUpper === 'DISPENSING' ||
        existingDispenseUpper === 'DISPENSED' ||
        existingDispenseUpper === 'FAILED' ||
        existingDispenseUpper === 'EXPIRED';

      const payloadToWrite: any = {
        ...sanitizedOrder,
        updated_at: nowIso
      };

      if (!alreadyClaimedOrDispensed) {
        if (sanitizedOrder.dispense_status) {
          payloadToWrite.dispense_status = sanitizedOrder.dispense_status;
        } else if (sanitizedOrder.status === 'PAID' || sanitizedOrder.status === 'COMPLETED') {
          payloadToWrite.dispense_status = 'QUEUED';
        } else if (sanitizedOrder.status === 'PENDING' && !existingData.dispense_status) {
          payloadToWrite.dispense_status = 'PENDING';
        } else if (
          (sanitizedOrder.status === 'CANCELLED' || sanitizedOrder.status === 'FAILED') &&
          !['PAID', 'PREPARING', 'COMPLETED'].includes(String(existingData.status || '').toUpperCase())
        ) {
          payloadToWrite.dispense_status = sanitizedOrder.status;
        }
      }

      tx.set(docRef, payloadToWrite, { merge: true });
      return { ...existingData, ...payloadToWrite };
    });

    syncedOrdersStore.set(order.id, { ...mergedPayload, ...committedPayload });
    logger.info(`Successfully synced order ${order.id} (machine_id: ${sanitizedOrder.machine_id}) to Firestore`);
  } catch (error: any) {
    if (typeof error?.message === 'string' && error.message.startsWith('ORDER_ID_COLLISION:')) {
      throw error;
    }
    handleFirestoreFailure(`Failed to sync order ${order.id} to Firestore`, error);
  }
}

/**
 * Targeted partial update for Owner/Admin desired_mode ('RUNNING' | 'MAINTENANCE').
 * Strictly preserves `last_seen`, `owner_id`, `estimated_inventory`, and `products`.
 */
export async function updateMachineDesiredModeInFirebase(
  machineId: string,
  desiredMode: DesiredMode
): Promise<void> {
  if (!machineId) return;
  ensureFirebaseReady();
  const normalizedMode = normalizeDesiredMode(desiredMode);
  const legacyStatus = desiredModeToLegacyStatus(normalizedMode);
  const nowIso = new Date().toISOString();

  const existingLocal = syncedMachinesStore.get(machineId) || { id: machineId };
  syncedMachinesStore.set(machineId, {
    ...existingLocal,
    id: machineId,
    desired_mode: normalizedMode,
    status: legacyStatus,
    mode_updated_at: nowIso,
    updated_at: nowIso
  });

  if (!firestore) {
    return;
  }

  try {
    await firestore.collection('machines').doc(machineId).set(
      {
        id: machineId,
        desired_mode: normalizedMode,
        status: legacyStatus,
        mode_updated_at: nowIso,
        updated_at: nowIso
      },
      { merge: true }
    );
    logger.info(`Updated machine ${machineId} desired_mode=${normalizedMode} in Firestore`);
  } catch (error) {
    handleFirestoreFailure(`Failed to update desired_mode for machine ${machineId} in Firestore`, error);
  }
}

export type CupStockStatus = 'AVAILABLE' | 'EMPTY' | 'UNKNOWN';

export function normalizeCupStockStatus(raw: unknown): CupStockStatus {
  const val = String(raw ?? '').trim().toUpperCase();
  if (val === 'AVAILABLE' || val === 'EMPTY') {
    return val;
  }
  return 'UNKNOWN';
}

/**
 * Targeted partial update for Raspberry Pi heartbeat (`last_seen`, plus optional cup stock telemetry).
 * Strictly preserves `desired_mode`, `status`, `owner_id`, `estimated_inventory`, and `products`.
 */
export async function updateMachineHeartbeatInFirebase(
  machineId: string,
  lastSeenIso: string = new Date().toISOString(),
  cupStock?: { status?: CupStockStatus; updatedAt?: string }
): Promise<void> {
  if (!machineId) return;
  ensureFirebaseReady();

  const hasValidCupStock =
    cupStock?.status === 'AVAILABLE' || cupStock?.status === 'EMPTY';
  const cupStockUpdatedAt = hasValidCupStock
    ? (cupStock?.updatedAt && String(cupStock.updatedAt).trim()) || lastSeenIso
    : undefined;

  const existingLocal = syncedMachinesStore.get(machineId) || { id: machineId };
  syncedMachinesStore.set(machineId, {
    ...existingLocal,
    id: machineId,
    last_seen: lastSeenIso,
    ...(hasValidCupStock
      ? {
          cup_stock_status: cupStock!.status,
          cup_stock_updated_at: cupStockUpdatedAt
        }
      : {})
  });

  if (!firestore) {
    return;
  }

  try {
    await firestore.collection('machines').doc(machineId).set(
      {
        id: machineId,
        last_seen: lastSeenIso,
        ...(hasValidCupStock
          ? {
              cup_stock_status: cupStock!.status,
              cup_stock_updated_at: cupStockUpdatedAt
            }
          : {})
      },
      { merge: true }
    );
    logger.debug(`Updated heartbeat last_seen for machine ${machineId} in Firestore`);
  } catch (error) {
    handleFirestoreFailure(`Failed to update heartbeat for machine ${machineId} in Firestore`, error);
  }
}

/**
 * Targeted partial update for machine ownership (`owner_id` ONLY).
 * Strictly preserves `desired_mode`, `status`, `last_seen`, `estimated_inventory`, and `products`.
 */
export async function updateMachineOwnerInFirebase(
  machineId: string,
  ownerId: string | null
): Promise<void> {
  if (!machineId) return;
  ensureFirebaseReady();
  const normalizedOwnerId = ownerId && String(ownerId).trim() !== '' ? String(ownerId).trim() : null;
  const nowIso = new Date().toISOString();

  const existingLocal = syncedMachinesStore.get(machineId) || { id: machineId };
  syncedMachinesStore.set(machineId, {
    ...existingLocal,
    id: machineId,
    owner_id: normalizedOwnerId,
    owner_updated_at: nowIso,
    updated_at: nowIso
  });

  if (!firestore) {
    return;
  }

  try {
    await firestore.collection('machines').doc(machineId).set(
      {
        id: machineId,
        owner_id: normalizedOwnerId,
        owner_updated_at: nowIso,
        updated_at: nowIso
      },
      { merge: true }
    );
    logger.info(`Updated machine ${machineId} owner_id=${normalizedOwnerId ?? 'null'} in Firestore`);
    notifyAnalyticsMutation();
  } catch (error) {
    handleFirestoreFailure(`Failed to update owner_id for machine ${machineId} in Firestore`, error);
  }
}

/**
 * Targeted partial update for a single product's price and availability on a specific machine.
 * Strictly preserves all other products in `products` as well as `desired_mode`, `status`,
 * `last_seen`, `owner_id`, and `estimated_inventory`.
 */
export async function updateMachineProductInFirebase(
  machineId: string,
  productId: number,
  productConfig: {
    price: number;
    is_available: boolean;
    updated_at?: string;
  }
): Promise<void> {
  if (!machineId || !productId) return;
  ensureFirebaseReady();
  const pidKey = String(Number(productId));
  const nowIso = productConfig.updated_at || new Date().toISOString();
  const entry = {
    product_id: Number(productId),
    price: Number(productConfig.price),
    is_available: Boolean(productConfig.is_available),
    updated_at: nowIso
  };

  const existingLocal = syncedMachinesStore.get(machineId) || { id: machineId };
  const existingProducts =
    existingLocal.products && typeof existingLocal.products === 'object'
      ? { ...existingLocal.products }
      : {};
  existingProducts[pidKey] = entry;

  syncedMachinesStore.set(machineId, {
    ...existingLocal,
    id: machineId,
    products: existingProducts,
    updated_at: nowIso
  });

  if (!firestore) {
    return;
  }

  try {
    await firestore.collection('machines').doc(machineId).set(
      {
        id: machineId,
        products: {
          [pidKey]: entry
        },
        updated_at: nowIso
      },
      { merge: true }
    );
    logger.info(
      `Updated machine ${machineId} product ${pidKey} (price=₹${entry.price}, is_available=${entry.is_available}) in Firestore`
    );
    notifyAnalyticsMutation();
  } catch (error) {
    handleFirestoreFailure(
      `Failed to update product ${pidKey} for machine ${machineId} in Firestore`,
      error
    );
  }
}

/**
 * Authoritative read-through & hydration for per-machine product prices and availability.
 * Uses the global `products` catalog as default, overlaid with machine-specific overrides
 * from Firestore (`machines/{machineId}.products`) and `machine_products` in SQLite/MockDatabase.
 */
export function getAuthoritativeMachineProducts(
  machineId: string,
  db: any,
  preloadedRemoteMachine?: any
): Promise<
  Array<{
    id: number;
    product_id: number;
    machine_id: string;
    name: string;
    default_price: number;
    price: number;
    is_available: boolean;
    description: string;
    image: string;
    updated_at: string | null;
  }>
>;
export async function getAuthoritativeMachineProducts(
  machineId: string,
  db: any,
  preloadedRemoteMachine?: any
): Promise<
  Array<{
    id: number;
    product_id: number;
    machine_id: string;
    name: string;
    default_price: number;
    price: number;
    is_available: boolean;
    description: string;
    image: string;
    updated_at: string | null;
  }>
> {
  ensureFirebaseReady();
  const catalogProducts = await db.all('SELECT * FROM products');
  const sortedCatalog = [...catalogProducts].sort((a, b) => Number(a.id) - Number(b.id));

  const remoteMachine =
    preloadedRemoteMachine !== undefined
      ? preloadedRemoteMachine
      : await getMachineFromFirebase(machineId);
  const remoteProductsMap =
    remoteMachine?.products && typeof remoteMachine.products === 'object'
      ? remoteMachine.products
      : null;

  // Hydrate local `machine_products` table from Firestore overrides when Firestore is authoritative or newer
  if (firestore && remoteMachine) {
    const remoteProductIds = new Set<number>();
    if (remoteProductsMap) {
      for (const [key, rawVal] of Object.entries(remoteProductsMap)) {
        const val = rawVal as any;
        const pid = Number(val?.product_id ?? key);
        if (!Number.isInteger(pid) || pid <= 0 || val?.price === undefined) continue;

        remoteProductIds.add(pid);
        const remotePrice = Number(val.price);
        const remoteAvailInt = val.is_available === false || val.is_available === 0 ? 0 : 1;
        const remoteUpdated = val.updated_at || remoteMachine?.updated_at || new Date().toISOString();

        await db.run(
          'INSERT OR REPLACE INTO machine_products (machine_id, product_id, price, is_available, updated_at) VALUES (?, ?, ?, ?, ?)',
          [machineId, pid, remotePrice, remoteAvailInt, remoteUpdated]
        );
      }
    }

    // Prune stale local overrides that were removed from Firestore for this machine
    const existingLocal = await db.all(
      'SELECT product_id FROM machine_products WHERE machine_id = ?',
      [machineId]
    );
    for (const row of existingLocal) {
      const localPid = Number(row.product_id);
      if (!remoteProductIds.has(localPid)) {
        await db.run(
          'DELETE FROM machine_products WHERE machine_id = ? AND product_id = ?',
          [machineId, localPid]
        );
      }
    }
  } else if (remoteProductsMap) {
    for (const [key, rawVal] of Object.entries(remoteProductsMap)) {
      const val = rawVal as any;
      const pid = Number(val?.product_id ?? key);
      if (!Number.isInteger(pid) || pid <= 0 || val?.price === undefined) continue;

      const remotePrice = Number(val.price);
      const remoteAvailInt = val.is_available === false || val.is_available === 0 ? 0 : 1;
      const remoteUpdated = val.updated_at || remoteMachine?.updated_at || new Date().toISOString();

      const localOverride = await db.get(
        'SELECT * FROM machine_products WHERE machine_id = ? AND product_id = ?',
        [machineId, pid]
      );

      if (
        !localOverride ||
        !localOverride.updated_at ||
        remoteUpdated >= localOverride.updated_at
      ) {
        await db.run(
          'INSERT OR REPLACE INTO machine_products (machine_id, product_id, price, is_available, updated_at) VALUES (?, ?, ?, ?, ?)',
          [machineId, pid, remotePrice, remoteAvailInt, remoteUpdated]
        );
      }
    }
  }

  const localOverrides = await db.all(
    'SELECT * FROM machine_products WHERE machine_id = ?',
    [machineId]
  );
  const overrideByProductId = new Map<number, any>();
  for (const row of localOverrides) {
    overrideByProductId.set(Number(row.product_id), row);
  }

  return sortedCatalog.map((p: any) => {
    const pid = Number(p.id);
    const override = overrideByProductId.get(pid);
    const effectivePrice =
      override && override.price !== undefined && override.price !== null
        ? Number(override.price)
        : Number(p.price);
    const effectiveAvailable =
      override && override.is_available !== undefined && override.is_available !== null
        ? Number(override.is_available) !== 0
        : true;

    return {
      id: pid,
      product_id: pid,
      machine_id: machineId,
      name: p.name,
      default_price: Number(p.price),
      price: effectivePrice,
      is_available: effectiveAvailable,
      description: p.description,
      image: p.image,
      updated_at: override?.updated_at || null
    };
  });
}

export async function getAuthoritativeMachineProduct(
  machineId: string,
  productId: number,
  db: any,
  preloadedRemoteMachine?: any
): Promise<{
  id: number;
  product_id: number;
  machine_id: string;
  name: string;
  default_price: number;
  price: number;
  is_available: boolean;
  description: string;
  image: string;
  updated_at: string | null;
} | null> {
  const products = await getAuthoritativeMachineProducts(machineId, db, preloadedRemoteMachine);
  return products.find((p) => Number(p.id) === Number(productId)) || null;
}

/**
 * Safe registration/metadata sync to Firestore.
 * - When `options.createOnly` is true, enforces exclusive creation inside a Firestore transaction and throws
 *   `MACHINE_ID_CONFLICT` if the machine document already exists (never overwriting existing state).
 * - Otherwise uses a transaction so existing Firestore fields (`desired_mode`, `last_seen`, `owner_id`, `estimated_inventory`, `products`)
 *   are NEVER overwritten by local default seed values.
 */
export async function syncMachineToFirebase(
  machine: any,
  options: { createOnly?: boolean } = {}
): Promise<void> {
  if (!machine || !machine.id) {
    return;
  }
  ensureFirebaseReady();

  const desiredMode = normalizeDesiredMode(machine.desired_mode || machine.status);
  const legacyStatus = desiredModeToLegacyStatus(desiredMode);
  const nowIso = new Date().toISOString();

  if (options.createOnly && !firestore && syncedMachinesStore.has(machine.id)) {
    throw new Error(`MACHINE_ID_CONFLICT: Machine with ID ${machine.id} already exists`);
  }

  const previousMirror = syncedMachinesStore.get(machine.id);
  const existingMirror = previousMirror || {};
  const nextMirrorRecord: any = {
    ...existingMirror,
    id: machine.id,
    machine_name: machine.machine_name ?? existingMirror.machine_name,
    location: machine.location ?? existingMirror.location,
    desired_mode: existingMirror.desired_mode ?? desiredMode,
    status: existingMirror.status ?? legacyStatus,
    last_seen: existingMirror.last_seen ?? (machine.last_seen || null),
    owner_id: 'owner_id' in existingMirror ? existingMirror.owner_id : (machine.owner_id ?? null),
    ...(machine.kiosk_token ? { kiosk_token: machine.kiosk_token } : {}),
    ...(machine.products ? { products: machine.products } : {}),
    updated_at: existingMirror.updated_at || nowIso
  };

  if (!firestore) {
    syncedMachinesStore.set(machine.id, nextMirrorRecord);
    return;
  }

  try {
    const docRef = firestore.collection('machines').doc(machine.id);
    const committedRecord = await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (options.createOnly && snap.exists) {
        throw new Error(`MACHINE_ID_CONFLICT: Machine with ID ${machine.id} already exists in Firestore`);
      }

      const existing = snap.exists ? snap.data() || {} : {};
      const resolvedMode = existing.desired_mode
        ? normalizeDesiredMode(existing.desired_mode)
        : existing.status
        ? normalizeDesiredMode(existing.status)
        : desiredMode;

      const payload: any = {
        id: machine.id,
        machine_name: existing.machine_name || machine.machine_name,
        location: existing.location || machine.location,
        desired_mode: resolvedMode,
        status: desiredModeToLegacyStatus(resolvedMode),
        last_seen: existing.last_seen ?? (machine.last_seen || null),
        owner_id: 'owner_id' in existing ? existing.owner_id : (machine.owner_id ?? null),
        updated_at: existing.updated_at || nowIso
      };
      if (machine.kiosk_token && !existing.kiosk_token) {
        payload.kiosk_token = machine.kiosk_token;
      }
      if (options.createOnly) {
        payload.products = machine.products || {};
        tx.set(docRef, payload);
      } else {
        tx.set(docRef, payload, { merge: true });
      }
      return { ...existing, ...payload };
    });
    syncedMachinesStore.set(machine.id, committedRecord);
    logger.info(
      options.createOnly
        ? `Created exclusive machine document ${machine.id} in Firestore`
        : `Synced machine metadata ${machine.id} to Firestore without overwriting state`
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes('MACHINE_ID_CONFLICT')) {
      throw error;
    }
    handleFirestoreFailure(`Failed to sync machine ${machine.id} to Firestore`, error);
  }
}

export async function getMachineFromFirebase(machineId: string): Promise<any | null> {
  if (!machineId) {
    return null;
  }
  ensureFirebaseReady();
  if (!firestore) {
    return syncedMachinesStore.get(machineId) || null;
  }
  const epochBefore = syncedMachinesStore.getEpoch(machineId);
  try {
    const snap = await firestore.collection('machines').doc(machineId).get();
    if (snap.exists) {
      const data = snap.data() || null;
      if (data) {
        syncedMachinesStore.setIfUnchanged(machineId, epochBefore, data);
      } else {
        syncedMachinesStore.deleteIfUnchanged(machineId, epochBefore);
      }
      return data;
    }
    syncedMachinesStore.deleteIfUnchanged(machineId, epochBefore);
    return null;
  } catch (error) {
    handleFirestoreFailure(`Failed to fetch machine ${machineId} from Firestore`, error);
  }
}

export async function getAllMachinesFromFirebase(): Promise<Map<string, any>> {
  ensureFirebaseReady();
  const result = new Map<string, any>();
  if (!firestore) {
    for (const [k, v] of syncedMachinesStore.entries()) {
      result.set(k, v);
    }
    return result;
  }
  const preFetchEpochs = syncedMachinesStore.captureEpochs();
  try {
    const snapshot = await firestore.collection('machines').get();
    snapshot.forEach((doc) => {
      const data = doc.data();
      if (data) {
        const id = data.id || doc.id;
        result.set(id, { ...data, id });
      }
    });
    syncedMachinesStore.reconcileSnapshot(preFetchEpochs, result);
  } catch (error) {
    handleFirestoreFailure('Failed to fetch all machines from Firestore', error);
  }
  return result;
}

/**
 * Authoritative read-through & hydration for a single machine.
 * Uses Firestore (or syncedMachinesStore in local tests) as the authoritative source of truth,
 * prevents local SQLite/MockDatabase seed defaults from overwriting newer Firestore data,
 * and computes real-time `connection_status` from `last_seen` (90s timeout) separately from `desired_mode`.
 */
export async function getAuthoritativeMachineState(
  machineId: string,
  db: any,
  preloadedRemoteMachine?: any
): Promise<any | null> {
  if (!machineId) return null;
  ensureFirebaseReady();

  const remoteMachine =
    preloadedRemoteMachine !== undefined
      ? preloadedRemoteMachine
      : await getMachineFromFirebase(machineId);
  let localMachine = await db.get('SELECT * FROM machines WHERE id = ?', [machineId]);

  if (firestore && !remoteMachine) {
    return null;
  }

  if (!localMachine && !remoteMachine) {
    return null;
  }

  // Merge with Firestore taking precedence over local seed defaults
  const resolvedMachineName =
    remoteMachine?.machine_name || localMachine?.machine_name || `Kiosk-${machineId}`;
  const resolvedLocation =
    remoteMachine?.location || localMachine?.location || 'Registered Location';

  // Determine desired_mode: prefer Firestore if present, otherwise local DB
  const resolvedDesiredMode: DesiredMode =
    remoteMachine?.desired_mode !== undefined
      ? normalizeDesiredMode(remoteMachine.desired_mode)
      : remoteMachine?.status !== undefined
      ? normalizeDesiredMode(remoteMachine.status)
      : normalizeDesiredMode(localMachine?.desired_mode || localMachine?.status);

  const resolvedLegacyStatus = desiredModeToLegacyStatus(resolvedDesiredMode);

  // Determine last_seen: pick whichever timestamp is newer between Firestore and local DB
  const remoteLastSeen = remoteMachine?.last_seen && String(remoteMachine.last_seen).trim() ? String(remoteMachine.last_seen).trim() : null;
  const localLastSeen = localMachine?.last_seen && String(localMachine.last_seen).trim() ? String(localMachine.last_seen).trim() : null;
  let resolvedLastSeen: string | null = remoteLastSeen || localLastSeen || null;
  if (remoteLastSeen && localLastSeen) {
    const rMs = Date.parse(remoteLastSeen);
    const lMs = Date.parse(localLastSeen);
    if (!Number.isNaN(rMs) && !Number.isNaN(lMs)) {
      resolvedLastSeen = rMs >= lMs ? remoteLastSeen : localLastSeen;
    }
  }

  const resolvedKioskToken = remoteMachine?.kiosk_token || localMachine?.kiosk_token || null;

  // Determine owner_id: if remoteMachine has an explicit owner_id property (including null after unassignment), use it;
  // otherwise fall back to localMachine.owner_id. Preserve string UUIDs ('usr_...').
  let resolvedOwnerId: string | null = null;
  if (remoteMachine && 'owner_id' in remoteMachine) {
    resolvedOwnerId =
      remoteMachine.owner_id !== null && remoteMachine.owner_id !== undefined && String(remoteMachine.owner_id).trim() !== ''
        ? String(remoteMachine.owner_id).trim()
        : null;
  } else if (localMachine?.owner_id !== null && localMachine?.owner_id !== undefined && String(localMachine.owner_id).trim() !== '') {
    resolvedOwnerId = String(localMachine.owner_id).trim();
  }

  const resolvedUpdatedAt =
    remoteMachine?.updated_at || localMachine?.updated_at || new Date().toISOString();

  const resolvedCupStockStatus: CupStockStatus =
    remoteMachine?.cup_stock_status !== undefined
      ? normalizeCupStockStatus(remoteMachine.cup_stock_status)
      : normalizeCupStockStatus(localMachine?.cup_stock_status);

  const resolvedCupStockUpdatedAt: string | null =
    (remoteMachine?.cup_stock_updated_at && String(remoteMachine.cup_stock_updated_at).trim()) ||
    (localMachine?.cup_stock_updated_at && String(localMachine.cup_stock_updated_at).trim()) ||
    null;

  // Hydrate local DB cache from authoritative state
  if (!localMachine) {
    await db.run(
      'INSERT INTO machines (id, machine_name, location, status, last_seen, kiosk_token, desired_mode, owner_id, cup_stock_status, cup_stock_updated_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        machineId,
        resolvedMachineName,
        resolvedLocation,
        resolvedLegacyStatus,
        resolvedLastSeen || '',
        resolvedKioskToken,
        resolvedDesiredMode,
        resolvedOwnerId,
        resolvedCupStockStatus,
        resolvedCupStockUpdatedAt,
        resolvedUpdatedAt
      ]
    );
  } else {
    await db.run(
      'UPDATE machines SET machine_name = ?, location = ?, desired_mode = ?, status = ?, last_seen = ?, kiosk_token = ?, owner_id = ?, cup_stock_status = ?, cup_stock_updated_at = ?, updated_at = ? WHERE id = ?',
      [
        resolvedMachineName,
        resolvedLocation,
        resolvedDesiredMode,
        resolvedLegacyStatus,
        resolvedLastSeen || '',
        resolvedKioskToken,
        resolvedOwnerId,
        resolvedCupStockStatus,
        resolvedCupStockUpdatedAt,
        resolvedUpdatedAt,
        machineId
      ]
    );
  }

  const connectionStatus = computeConnectionStatus(resolvedLastSeen);

  const machineState = {
    id: machineId,
    machine_name: resolvedMachineName,
    location: resolvedLocation,
    desired_mode: resolvedDesiredMode,
    connection_status: connectionStatus,
    status: resolvedLegacyStatus,
    maintenance: resolvedDesiredMode === 'MAINTENANCE',
    last_seen: resolvedLastSeen,
    kiosk_token: resolvedKioskToken,
    owner_id: resolvedOwnerId,
    cup_stock_status: resolvedCupStockStatus,
    cup_stock_updated_at: resolvedCupStockUpdatedAt,
    updated_at: resolvedUpdatedAt
  };

  if (remoteMachine) {
    Object.defineProperty(machineState, '_remoteMachine', {
      value: remoteMachine,
      enumerable: false,
      configurable: true
    });
  }

  return machineState;
}

/**
 * Authoritative read-through & hydration for all machines.
 */
export async function getAuthoritativeMachinesList(db: any): Promise<any[]> {
  ensureFirebaseReady();
  const remoteMachinesMap = await getAllMachinesFromFirebase();
  const localMachines = firestore ? [] : await db.all('SELECT * FROM machines');

  const allMachineIds = new Set<string>();
  for (const m of localMachines) {
    if (m?.id) allMachineIds.add(m.id);
  }
  for (const mId of remoteMachinesMap.keys()) {
    if (mId) allMachineIds.add(mId);
  }

  const results: any[] = [];
  for (const mId of allMachineIds) {
    const preloadedRemote = remoteMachinesMap.has(mId) ? remoteMachinesMap.get(mId) : null;
    const state = await getAuthoritativeMachineState(mId, db, preloadedRemote);
    if (state) {
      results.push(state);
    }
  }
  return results;
}

/**
 * Authoritative Firestore Synchronization & Read-Through for Users (Owner & Admin accounts)
 */
export async function syncUserToFirebase(user: {
  id: string;
  name: string;
  email: string;
  password: string;
  role: 'admin' | 'kiosk' | 'owner';
  setup_token_hash?: string | null;
  setup_token_expires_at?: string | null;
  must_change_password?: number;
  updated_at?: string;
}): Promise<void> {
  if (!user || !user.id) return;
  ensureFirebaseReady();
  const userId = String(user.id);
  const nowIso = user.updated_at || new Date().toISOString();

  const payload = {
    id: userId,
    name: user.name,
    email: String(user.email).toLowerCase(),
    password: user.password,
    role: user.role,
    setup_token_hash: user.setup_token_hash ?? null,
    setup_token_expires_at: user.setup_token_expires_at ?? null,
    must_change_password: user.must_change_password ?? 0,
    updated_at: nowIso
  };

  syncedUsersStore.set(userId, payload);

  if (!firestore) {
    return;
  }

  try {
    await firestore.collection('users').doc(userId).set(payload, { merge: true });
    logger.info(`Synced user ${payload.email} (id=${userId}, role=${payload.role}) to Firestore`);
  } catch (error) {
    handleFirestoreFailure(`Failed to sync user ${userId} to Firestore`, error);
  }
}

async function hydrateLocalUserFromAuthoritativeRecord(record: any, db: any): Promise<any> {
  if (!record || !record.id) return null;
  const userId = String(record.id);
  const email = String(record.email).toLowerCase();
  const existingById = await db.get('SELECT * FROM users WHERE id = ?', [userId]);
  const existingByEmail = existingById || (await db.get('SELECT * FROM users WHERE email = ?', [email]));

  if (!existingByEmail) {
    await db.run(
      'INSERT INTO users (id, name, email, password, role, setup_token_hash, setup_token_expires_at, must_change_password, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        userId,
        record.name,
        email,
        record.password,
        record.role,
        record.setup_token_hash ?? null,
        record.setup_token_expires_at ?? null,
        record.must_change_password ?? 0,
        record.updated_at || new Date().toISOString()
      ]
    );
  } else {
    await db.run(
      'UPDATE users SET name = ?, email = ?, password = ?, role = ?, setup_token_hash = ?, setup_token_expires_at = ?, must_change_password = ?, updated_at = ? WHERE id = ?',
      [
        record.name,
        email,
        record.password,
        record.role,
        record.setup_token_hash ?? null,
        record.setup_token_expires_at ?? null,
        record.must_change_password ?? 0,
        record.updated_at || new Date().toISOString(),
        String(existingByEmail.id)
      ]
    );
  }
  return await db.get('SELECT * FROM users WHERE email = ?', [email]);
}

export async function getAuthoritativeUserByEmail(email: string, db: any): Promise<any | null> {
  if (!email) return null;
  ensureFirebaseReady();
  const normalizedEmail = String(email).trim().toLowerCase();
  const isProductionEnv = (process.env.VERCEL_ENV || '').trim().toLowerCase() === 'production';

  if (firestore) {
    let remoteUser: any = null;
    try {
      const snap = await firestore
        .collection('users')
        .where('email', '==', normalizedEmail)
        .limit(1)
        .get();
      if (!snap.empty) {
        const doc = snap.docs[0];
        const data = doc.data();
        remoteUser = { ...data, id: data.id || doc.id };
        syncedUsersStore.set(String(remoteUser.id), remoteUser);
      }
    } catch (error) {
      handleFirestoreFailure(`Failed to query user by email ${normalizedEmail} from Firestore`, error);
    }

    if (remoteUser) {
      // Never allow default staging/development passwords ('admin123' / 'kiosk123') to authenticate in Production
      if (
        isProductionEnv &&
        typeof remoteUser.password === 'string' &&
        (bcrypt.compareSync('admin123', remoteUser.password) ||
          bcrypt.compareSync('kiosk123', remoteUser.password))
      ) {
        logger.warn(
          `Blocked authentication attempt for ${normalizedEmail} in Production: account is still using default staging/development credentials.`
        );
        return null;
      }
      return await hydrateLocalUserFromAuthoritativeRecord(remoteUser, db);
    }
    return null;
  }

  let remoteUser: any = null;
  for (const u of syncedUsersStore.values()) {
    if (String(u.email).toLowerCase() === normalizedEmail) {
      remoteUser = u;
      break;
    }
  }

  if (remoteUser) {
    return await hydrateLocalUserFromAuthoritativeRecord(remoteUser, db);
  }

  return await db.get('SELECT * FROM users WHERE email = ?', [normalizedEmail]);
}

export async function getAuthoritativeUserById(userId: string | number, db: any): Promise<any | null> {
  if (userId === undefined || userId === null) return null;
  ensureFirebaseReady();
  const normalizedId = String(userId).trim();

  if (firestore) {
    let remoteUser: any = null;
    try {
      const snap = await firestore.collection('users').doc(normalizedId).get();
      if (snap.exists) {
        const data = snap.data();
        if (data) {
          remoteUser = { ...data, id: data.id || snap.id };
          syncedUsersStore.set(normalizedId, remoteUser);
        }
      }
    } catch (error) {
      handleFirestoreFailure(`Failed to fetch user by id ${normalizedId} from Firestore`, error);
    }

    if (remoteUser) {
      return await hydrateLocalUserFromAuthoritativeRecord(remoteUser, db);
    }
    return null;
  }

  const remoteUser: any = syncedUsersStore.get(normalizedId) || null;
  if (remoteUser) {
    return await hydrateLocalUserFromAuthoritativeRecord(remoteUser, db);
  }

  return await db.get('SELECT * FROM users WHERE id = ?', [normalizedId]);
}

export async function getAuthoritativeUserBySetupTokenHash(tokenHash: string, db: any): Promise<any | null> {
  if (!tokenHash) return null;
  ensureFirebaseReady();

  if (firestore) {
    let remoteUser: any = null;
    try {
      const snap = await firestore
        .collection('users')
        .where('setup_token_hash', '==', tokenHash)
        .limit(1)
        .get();
      if (!snap.empty) {
        const doc = snap.docs[0];
        const data = doc.data();
        remoteUser = { ...data, id: data.id || doc.id };
        syncedUsersStore.set(String(remoteUser.id), remoteUser);
      }
    } catch (error) {
      handleFirestoreFailure('Failed to query user by setup_token_hash from Firestore', error);
    }

    if (remoteUser) {
      return await hydrateLocalUserFromAuthoritativeRecord(remoteUser, db);
    }
    return null;
  }

  let remoteUser: any = null;
  for (const u of syncedUsersStore.values()) {
    if (u.setup_token_hash && u.setup_token_hash === tokenHash) {
      remoteUser = u;
      break;
    }
  }

  if (remoteUser) {
    return await hydrateLocalUserFromAuthoritativeRecord(remoteUser, db);
  }

  return await db.get('SELECT * FROM users WHERE setup_token_hash = ?', [tokenHash]);
}

export async function getAuthoritativeOwnersList(db: any): Promise<any[]> {
  ensureFirebaseReady();
  if (firestore) {
    const owners: any[] = [];
    try {
      const snap = await firestore.collection('users').where('role', '==', 'owner').get();
      snap.forEach((doc) => {
        const data = doc.data();
        if (data) {
          const id = String(data.id || doc.id);
          const record = { ...data, id };
          syncedUsersStore.set(id, record);
          owners.push(record);
        }
      });
    } catch (error) {
      handleFirestoreFailure('Failed to query owners from Firestore', error);
    }
    const hydrated: any[] = [];
    for (const u of owners) {
      const h = await hydrateLocalUserFromAuthoritativeRecord(u, db);
      if (h) hydrated.push(h);
    }
    return hydrated;
  }

  for (const u of syncedUsersStore.values()) {
    if (u.role === 'owner') {
      await hydrateLocalUserFromAuthoritativeRecord(u, db);
    }
  }

  return await db.all('SELECT * FROM users WHERE role = ?', ['owner']);
}

// Per-token-hash atomic lock to serialize concurrent password setup attempts within an instance
const setupTokenLocks = new Map<string, Promise<any>>();

export interface ConsumeSetupTokenResult {
  success: boolean;
  reason?: 'INVALID_OR_USED' | 'EMAIL_MISMATCH' | 'EXPIRED';
  user?: {
    id: string;
    name: string;
    email: string;
    role: 'admin' | 'kiosk' | 'owner';
  };
}

async function performAtomicSetupTokenConsumption(
  tokenHash: string,
  hashedPassword: string,
  expectedEmail: string | undefined,
  db: any
): Promise<ConsumeSetupTokenResult> {
  ensureFirebaseReady();
  const normalizedExpectedEmail = expectedEmail ? String(expectedEmail).trim().toLowerCase() : undefined;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // 1. Locate candidate user by tokenHash across Firestore, in-memory mirror, or local DB
  const candidateUser = await getAuthoritativeUserBySetupTokenHash(tokenHash, db);
  if (!candidateUser || !candidateUser.setup_token_hash || candidateUser.setup_token_hash !== tokenHash) {
    return { success: false, reason: 'INVALID_OR_USED' };
  }

  const userId = String(candidateUser.id);

  // 2. If Firestore is connected, execute an atomic Firestore transaction on users/{userId}
  if (firestore) {
    let txOutcome: ConsumeSetupTokenResult;
    try {
      const docRef = firestore.collection('users').doc(userId);
      txOutcome = await firestore.runTransaction(async (tx): Promise<ConsumeSetupTokenResult> => {
        const snap = await tx.get(docRef);
        if (!snap.exists) {
          return { success: false, reason: 'INVALID_OR_USED' };
        }
        const data = snap.data() || {};
        if (!data.setup_token_hash || data.setup_token_hash !== tokenHash) {
          return { success: false, reason: 'INVALID_OR_USED' };
        }
        if (
          normalizedExpectedEmail &&
          String(data.email || '').toLowerCase() !== normalizedExpectedEmail
        ) {
          return { success: false, reason: 'EMAIL_MISMATCH' };
        }
        const expMs = data.setup_token_expires_at ? Date.parse(data.setup_token_expires_at) : NaN;
        if (Number.isNaN(expMs) || nowMs > expMs) {
          return { success: false, reason: 'EXPIRED' };
        }

        tx.set(
          docRef,
          {
            password: hashedPassword,
            setup_token_hash: null,
            setup_token_expires_at: null,
            must_change_password: 0,
            updated_at: nowIso
          },
          { merge: true }
        );

        return {
          success: true,
          user: {
            id: userId,
            name: data.name || candidateUser.name,
            email: String(data.email || candidateUser.email).toLowerCase(),
            role: data.role || candidateUser.role
          }
        };
      });
    } catch (error) {
      handleFirestoreFailure(`Failed to consume setup token for user ${userId} in Firestore`, error);
    }

    if (!txOutcome.success) {
      return txOutcome;
    }
  } else {
    // 3. In-memory Firestore mirror check & atomic consumption
    const mirrorUser = syncedUsersStore.get(userId) || candidateUser;
    if (!mirrorUser.setup_token_hash || mirrorUser.setup_token_hash !== tokenHash) {
      return { success: false, reason: 'INVALID_OR_USED' };
    }
    if (
      normalizedExpectedEmail &&
      String(mirrorUser.email || '').toLowerCase() !== normalizedExpectedEmail
    ) {
      return { success: false, reason: 'EMAIL_MISMATCH' };
    }
    const expMs = mirrorUser.setup_token_expires_at ? Date.parse(mirrorUser.setup_token_expires_at) : NaN;
    if (Number.isNaN(expMs) || nowMs > expMs) {
      return { success: false, reason: 'EXPIRED' };
    }
  }

  // 4. Conditional atomic SQL update in SQLite / MockDatabase (`WHERE id = ? AND setup_token_hash = ?`)
  const dbResult = await db.run(
    'UPDATE users SET password = ?, setup_token_hash = NULL, setup_token_expires_at = NULL, must_change_password = 0, updated_at = ? WHERE id = ? AND setup_token_hash = ?',
    [hashedPassword, nowIso, userId, tokenHash]
  );

  if (!dbResult || dbResult.changes !== 1) {
    return { success: false, reason: 'INVALID_OR_USED' };
  }

  // 5. Update in-memory Firestore mirror with invalidated token
  syncedUsersStore.set(userId, {
    id: userId,
    name: candidateUser.name,
    email: String(candidateUser.email).toLowerCase(),
    password: hashedPassword,
    role: candidateUser.role,
    setup_token_hash: null,
    setup_token_expires_at: null,
    must_change_password: 0,
    updated_at: nowIso
  });

  return {
    success: true,
    user: {
      id: userId,
      name: candidateUser.name,
      email: String(candidateUser.email).toLowerCase(),
      role: candidateUser.role
    }
  };
}

export async function consumeSetupTokenAtomically(
  tokenHash: string,
  hashedPassword: string,
  expectedEmail: string | undefined,
  db: any
): Promise<ConsumeSetupTokenResult> {
  const prevLock = setupTokenLocks.get(tokenHash) || Promise.resolve();
  const nextPromise = prevLock
    .catch(() => {})
    .then(() => performAtomicSetupTokenConsumption(tokenHash, hashedPassword, expectedEmail, db));

  setupTokenLocks.set(tokenHash, nextPromise);
  try {
    return await nextPromise;
  } finally {
    if (setupTokenLocks.get(tokenHash) === nextPromise) {
      setupTokenLocks.delete(tokenHash);
    }
  }
}

function normalizeOrderMachineId(value: any): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'undefined' || lower === 'null') return null;
  return trimmed;
}

function parseOrderProductId(value: any): number | null {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

function buildNormalizedAuthoritativeFallbackOrder(remoteOrder: any): any {
  const orderId = String(remoteOrder.id);
  const machineId = normalizeOrderMachineId(remoteOrder.machine_id);
  const productId = parseOrderProductId(remoteOrder.product_id ?? remoteOrder.productId);
  const rawCreatedAt =
    typeof remoteOrder.created_at === 'string' && remoteOrder.created_at.trim().length > 0
      ? remoteOrder.created_at
      : null;
  const isMalformed = !machineId || productId === null || remoteOrder.is_malformed === true;

  return {
    ...remoteOrder,
    id: orderId,
    machine_id: machineId,
    product_id: productId,
    product_name: remoteOrder.product_name || remoteOrder.coffee || '',
    amount: Number(remoteOrder.amount ?? 0),
    status: String(remoteOrder.status || 'PENDING').toUpperCase(),
    created_at: rawCreatedAt,
    is_malformed: isMalformed,
    ...(isMalformed && !remoteOrder.malformed_reason
      ? { malformed_reason: !machineId ? 'MISSING_MACHINE_ID' : 'MISSING_PRODUCT_ID' }
      : {})
  };
}

/**
 * Authoritative Firestore Order Read-Through & Hydration
 * Preserves historical charged `amount` on each order across Vercel serverless cold starts.
 */
async function hydrateLocalOrderFromAuthoritativeRecord(
  remoteOrder: any,
  db: any,
  options: { reconcileRefunds?: boolean } = {}
): Promise<any | null> {
  if (!remoteOrder || !remoteOrder.id) return null;
  const shouldReconcileRefunds = options.reconcileRefunds !== false;
  const orderId = String(remoteOrder.id);
  const machineId = normalizeOrderMachineId(remoteOrder.machine_id);
  const productId = parseOrderProductId(remoteOrder.product_id ?? remoteOrder.productId);
  const createdAt =
    typeof remoteOrder.created_at === 'string' && remoteOrder.created_at.trim().length > 0
      ? remoteOrder.created_at
      : null;

  const existing = await db.get('SELECT * FROM orders WHERE id = ?', [orderId]);

  if (!existing) {
    if (!machineId || productId === null) {
      logger.warn(
        `Skipping local order hydration for malformed Firestore document ${orderId}: machine_id=${String(
          remoteOrder.machine_id ?? 'missing'
        )}, product_id=${String(remoteOrder.product_id ?? remoteOrder.productId ?? 'missing')}`
      );
      return null;
    }

    if (!createdAt) {
      logger.warn(
        `Skipping local SQL hydration for order ${orderId}: missing authoritative created_at timestamp`
      );
      return null;
    }

    const localMachine = await db.get('SELECT id FROM machines WHERE id = ?', [machineId]).catch(() => null);
    const localProduct = await db.get('SELECT id FROM products WHERE id = ?', [productId]).catch(() => null);
    if (!localMachine || !localProduct) {
      logger.warn(
        `Skipping local SQL hydration for order ${orderId}: missing local reference (machine=${Boolean(
          localMachine
        )}, product=${Boolean(localProduct)})`
      );
      return null;
    }

    await db.run(
      'INSERT OR IGNORE INTO orders (id, product_id, amount, status, machine_id, created_at, razorpay_order_id, extra_sugar, base) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        orderId,
        productId,
        Number(remoteOrder.amount ?? 0),
        String(remoteOrder.status || 'PENDING').toUpperCase(),
        machineId,
        createdAt,
        remoteOrder.razorpay_order_id || null,
        remoteOrder.extra_sugar ?? 1,
        remoteOrder.base || 'water'
      ]
    );
    if (remoteOrder.razorpay_payment_id || remoteOrder.razorpay_signature) {
      await db.run(
        'UPDATE orders SET razorpay_payment_id = ?, razorpay_signature = ? WHERE id = ?',
        [
          remoteOrder.razorpay_payment_id || null,
          remoteOrder.razorpay_signature || null,
          orderId
        ]
      );
    }
    if (remoteOrder.dispense_status) {
      await db.run('UPDATE orders SET dispense_status = ? WHERE id = ?', [
        String(remoteOrder.dispense_status).toUpperCase(),
        orderId
      ]).catch(() => {});
    }
    if (remoteOrder.customer_name || remoteOrder.customer_email) {
      await db.run('UPDATE orders SET customer_name = ?, customer_email = ? WHERE id = ?', [
        remoteOrder.customer_name || null,
        remoteOrder.customer_email || null,
        orderId
      ]).catch(() => {});
    }
    if (remoteOrder.updated_at || remoteOrder.dispensed_at || remoteOrder.dispense_started_at) {
      await db.run('UPDATE orders SET updated_at = ?, dispensed_at = ?, dispense_started_at = ? WHERE id = ?', [
        remoteOrder.updated_at || null,
        remoteOrder.dispensed_at || null,
        remoteOrder.dispense_started_at || null,
        orderId
      ]).catch(() => {});
    }
    if (
      remoteOrder.refund_status ||
      remoteOrder.total_refunded_amount_paise !== undefined ||
      remoteOrder.pending_refund_amount_paise !== undefined
    ) {
      if (shouldReconcileRefunds) {
        await reconcileOrderRefundRecords(orderId, remoteOrder, db, firestore);
      } else {
        await db
          .run(
            `UPDATE orders
             SET pending_refund_amount_paise = ?,
                 total_refunded_amount_paise = ?,
                 last_refunded_at = ?,
                 refund_status = ?
             WHERE id = ?`,
            [
              Number(remoteOrder.pending_refund_amount_paise ?? 0),
              Number(remoteOrder.total_refunded_amount_paise ?? remoteOrder.refunded_amount_paise ?? 0),
              remoteOrder.last_refunded_at || null,
              String(remoteOrder.refund_status || 'NONE').toUpperCase(),
              orderId
            ]
          )
          .catch(() => {});
      }
    }
    if (remoteOrder.captured_amount_paise !== undefined && remoteOrder.captured_amount_paise !== null) {
      await db.run('UPDATE orders SET captured_amount_paise = ? WHERE id = ?', [
        Number(remoteOrder.captured_amount_paise),
        orderId
      ]).catch(() => {});
    }
  } else {
    if (remoteOrder.status && remoteOrder.status !== existing.status) {
      await db.run('UPDATE orders SET status = ? WHERE id = ?', [
        String(remoteOrder.status).toUpperCase(),
        orderId
      ]);
    }
    if (remoteOrder.dispense_status && remoteOrder.dispense_status !== existing.dispense_status) {
      await db.run('UPDATE orders SET dispense_status = ? WHERE id = ?', [
        String(remoteOrder.dispense_status).toUpperCase(),
        orderId
      ]).catch(() => {});
    }
    if (remoteOrder.razorpay_payment_id && !existing.razorpay_payment_id) {
      await db.run(
        'UPDATE orders SET razorpay_payment_id = ?, razorpay_signature = ? WHERE id = ?',
        [
          remoteOrder.razorpay_payment_id,
          remoteOrder.razorpay_signature || existing.razorpay_signature || null,
          orderId
        ]
      );
    }
    if (remoteOrder.captured_amount_paise !== undefined && remoteOrder.captured_amount_paise !== null) {
      await db.run('UPDATE orders SET captured_amount_paise = ? WHERE id = ?', [
        Number(remoteOrder.captured_amount_paise),
        orderId
      ]).catch(() => {});
    }
    if (remoteOrder.customer_name || remoteOrder.customer_email) {
      await db.run('UPDATE orders SET customer_name = ?, customer_email = ? WHERE id = ?', [
        remoteOrder.customer_name || existing.customer_name || null,
        remoteOrder.customer_email || existing.customer_email || null,
        orderId
      ]).catch(() => {});
    }
    if (remoteOrder.updated_at || remoteOrder.dispensed_at || remoteOrder.dispense_started_at) {
      await db.run('UPDATE orders SET updated_at = ?, dispensed_at = ?, dispense_started_at = ? WHERE id = ?', [
        remoteOrder.updated_at || existing.updated_at || null,
        remoteOrder.dispensed_at || existing.dispensed_at || null,
        remoteOrder.dispense_started_at || existing.dispense_started_at || null,
        orderId
      ]).catch(() => {});
    }

    // Reconcile individual refund documents and calculate authoritative balances (Parts B & C)
    if (shouldReconcileRefunds) {
      await reconcileOrderRefundRecords(orderId, remoteOrder, db, firestore);
    } else if (
      remoteOrder.refund_status ||
      remoteOrder.total_refunded_amount_paise !== undefined ||
      remoteOrder.pending_refund_amount_paise !== undefined
    ) {
      await db
        .run(
          `UPDATE orders
           SET pending_refund_amount_paise = ?,
               total_refunded_amount_paise = ?,
               last_refunded_at = ?,
               refund_status = ?
           WHERE id = ?`,
          [
            Number(remoteOrder.pending_refund_amount_paise ?? existing.pending_refund_amount_paise ?? 0),
            Number(
              remoteOrder.total_refunded_amount_paise ??
                remoteOrder.refunded_amount_paise ??
                existing.total_refunded_amount_paise ??
                0
            ),
            remoteOrder.last_refunded_at ?? existing.last_refunded_at ?? null,
            String(remoteOrder.refund_status || existing.refund_status || 'NONE').toUpperCase(),
            orderId
          ]
        )
        .catch(() => {});
    }
  }

  return await db.get(
    `SELECT o.*, p.name as product_name, p.description as product_desc
     FROM orders o
     LEFT JOIN products p ON o.product_id = p.id
     WHERE o.id = ?`,
    [orderId]
  );
}

export async function getAuthoritativeOrderById(orderId: string, db: any): Promise<any | null> {
  if (!orderId) return null;
  ensureFirebaseReady();
  const normalizedId = String(orderId).trim();

  if (firestore) {
    let remoteOrder: any = null;
    const epochBefore = syncedOrdersStore.getEpoch(normalizedId);
    try {
      const snap = await firestore.collection('orders').doc(normalizedId).get();
      if (snap.exists) {
        const data = snap.data();
        if (data) {
          remoteOrder = { ...data, id: data.id || snap.id };
        } else {
          syncedOrdersStore.deleteIfUnchanged(normalizedId, epochBefore);
        }
      } else {
        syncedOrdersStore.deleteIfUnchanged(normalizedId, epochBefore);
      }
    } catch (error) {
      handleFirestoreFailure(`Failed to fetch order ${normalizedId} from Firestore`, error);
    }

    if (remoteOrder) {
      const hydrated = await hydrateLocalOrderFromAuthoritativeRecord(remoteOrder, db);
      const fallbackBase = buildNormalizedAuthoritativeFallbackOrder(remoteOrder);
      const combined = hydrated ? { ...fallbackBase, ...hydrated } : fallbackBase;
      syncedOrdersStore.setIfUnchanged(normalizedId, epochBefore, combined);
      return enrichAuthoritativeOrderRecord(combined);
    }
    return null;
  }

  const remoteOrder: any = syncedOrdersStore.get(normalizedId) || null;
  if (remoteOrder) {
    const hydrated = await hydrateLocalOrderFromAuthoritativeRecord(remoteOrder, db);
    const fallbackBase = buildNormalizedAuthoritativeFallbackOrder(remoteOrder);
    const combined = hydrated ? { ...fallbackBase, ...hydrated } : fallbackBase;
    syncedOrdersStore.set(normalizedId, combined);
    return enrichAuthoritativeOrderRecord(combined);
  }

  const row = await db.get(
    `SELECT o.*, p.name as product_name, p.description as product_desc
     FROM orders o
     LEFT JOIN products p ON o.product_id = p.id
     WHERE o.id = ?`,
    [normalizedId]
  );
  return enrichAuthoritativeOrderRecord(row);
}

export async function getAuthoritativeOrderByRazorpayOrderId(
  rpOrderId: string,
  db: any
): Promise<any | null> {
  if (!rpOrderId) return null;
  ensureFirebaseReady();
  const normalizedRpId = String(rpOrderId).trim();

  if (firestore) {
    let remoteOrder: any = null;
    try {
      const snap = await firestore
        .collection('orders')
        .where('razorpay_order_id', '==', normalizedRpId)
        .limit(1)
        .get();
      if (!snap.empty) {
        const doc = snap.docs[0];
        const data = doc.data();
        if (data) {
          remoteOrder = { ...data, id: data.id || doc.id };
          syncedOrdersStore.set(String(remoteOrder.id), remoteOrder);
        }
      }
    } catch (error) {
      handleFirestoreFailure(
        `Failed to query order by razorpay_order_id ${normalizedRpId} from Firestore`,
        error
      );
    }

    if (remoteOrder) {
      const hydrated = await hydrateLocalOrderFromAuthoritativeRecord(remoteOrder, db);
      const fallbackBase = buildNormalizedAuthoritativeFallbackOrder(remoteOrder);
      const combined = hydrated ? { ...fallbackBase, ...hydrated } : fallbackBase;
      syncedOrdersStore.set(String(combined.id), combined);
      return enrichAuthoritativeOrderRecord(combined);
    }
    return null;
  }

  let remoteOrder: any = null;
  for (const o of syncedOrdersStore.values()) {
    if (o.razorpay_order_id && o.razorpay_order_id === normalizedRpId) {
      remoteOrder = o;
      break;
    }
  }

  if (remoteOrder) {
    const hydrated = await hydrateLocalOrderFromAuthoritativeRecord(remoteOrder, db);
    const fallbackBase = buildNormalizedAuthoritativeFallbackOrder(remoteOrder);
    const combined = hydrated ? { ...fallbackBase, ...hydrated } : fallbackBase;
    syncedOrdersStore.set(String(combined.id), combined);
    return enrichAuthoritativeOrderRecord(combined);
  }

  const row = await db.get('SELECT * FROM orders WHERE razorpay_order_id = ?', [normalizedRpId]);
  return row ? enrichAuthoritativeOrderRecord(row) : null;
}

export function enrichAuthoritativeOrderRecord(o: any): any {
  if (!o) return o;
  const synced = syncedOrdersStore.get(String(o.id));
  const machineId = normalizeOrderMachineId(o.machine_id ?? synced?.machine_id);
  const productId = parseOrderProductId(o.product_id ?? o.productId ?? synced?.product_id ?? synced?.productId);
  const createdAt =
    typeof (o.created_at ?? synced?.created_at) === 'string' && String(o.created_at ?? synced?.created_at).trim().length > 0
      ? (o.created_at ?? synced?.created_at)
      : null;
  const isMalformed =
    o.is_malformed === true ||
    !machineId ||
    productId === null;

  return {
    ...o,
    machine_id: machineId,
    product_id: productId,
    product_name: o.product_name || synced?.product_name || o.coffee || synced?.coffee || '',
    created_at: createdAt,
    is_malformed: isMalformed,
    captured_amount_paise: o.captured_amount_paise !== undefined && o.captured_amount_paise !== null
      ? Number(o.captured_amount_paise)
      : (synced?.captured_amount_paise !== undefined && synced?.captured_amount_paise !== null
          ? Number(synced.captured_amount_paise)
          : null),
    dispense_status: o.dispense_status || synced?.dispense_status || 'PENDING',
    razorpay_order_id: o.razorpay_order_id || synced?.razorpay_order_id || null,
    razorpay_payment_id: o.razorpay_payment_id || synced?.razorpay_payment_id || null,
    razorpay_signature: o.razorpay_signature || synced?.razorpay_signature || null,
    customer_name: o.customer_name || synced?.customer_name || null,
    customer_email: o.customer_email || synced?.customer_email || null,
    updated_at: o.updated_at || synced?.updated_at || createdAt || null,
    dispensed_at: o.dispensed_at || synced?.dispensed_at || null,
    dispense_started_at: o.dispense_started_at || synced?.dispense_started_at || null,
    claimed_at: o.claimed_at || synced?.claimed_at || null,
    paid_at: o.paid_at || synced?.paid_at || null,
    expires_at: o.expires_at || synced?.expires_at || null,
    dispense_expires_at: o.dispense_expires_at || synced?.dispense_expires_at || null,
    expired_at: o.expired_at || synced?.expired_at || null,
    ...(o.command_transmitted !== undefined
      ? { command_transmitted: o.command_transmitted }
      : synced?.command_transmitted !== undefined
        ? { command_transmitted: synced.command_transmitted }
        : {}),
    command_transmitted_at: o.command_transmitted_at || synced?.command_transmitted_at || null,
    late_dispense_reported_at: o.late_dispense_reported_at || synced?.late_dispense_reported_at || null,
    late_dispense_signal: o.late_dispense_signal || synced?.late_dispense_signal || null,
    dispense_outcome: o.dispense_outcome || synced?.dispense_outcome || null,
    failure_stage: o.failure_stage || synced?.failure_stage || null,
    failure_reason: o.failure_reason || synced?.failure_reason || null,
    refund_status: o.refund_status || synced?.refund_status || 'NONE',
    total_refunded_amount_paise: Number(o.total_refunded_amount_paise ?? synced?.total_refunded_amount_paise ?? 0),
    pending_refund_amount_paise: Number(o.pending_refund_amount_paise ?? synced?.pending_refund_amount_paise ?? 0),
    last_refunded_at: o.last_refunded_at || synced?.last_refunded_at || null
  };
}

export interface AuthoritativeOrdersQueryOptions {
  limit?: number;
  startDate?: string;
  endDate?: string;
  cursor?: string;
}

export interface PaginatedAuthoritativeOrdersResult {
  orders: any[];
  hasMore: boolean;
  nextCursor: string | null;
}

function normalizeIsoBound(raw?: string): string | null {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

export async function getAuthoritativeOrdersPaginated(
  db: any,
  filterMachineIds?: string[],
  queryOptions?: AuthoritativeOrdersQueryOptions
): Promise<PaginatedAuthoritativeOrdersResult> {
  ensureFirebaseReady();

  if (filterMachineIds !== undefined && filterMachineIds.length === 0) {
    return { orders: [], hasMore: false, nextCursor: null };
  }

  const rawLimit = queryOptions?.limit;
  const normalizedLimit =
    rawLimit !== undefined && Number.isFinite(Number(rawLimit)) && Number(rawLimit) > 0
      ? Math.min(500, Math.max(1, Math.floor(Number(rawLimit))))
      : undefined;
  const fetchLimit = normalizedLimit !== undefined ? normalizedLimit + 1 : undefined;
  const startIso = normalizeIsoBound(queryOptions?.startDate);
  const endIso = normalizeIsoBound(queryOptions?.endDate);
  const cursorIso = normalizeIsoBound(queryOptions?.cursor);

  const isScopedOrPaginated = Boolean(
    filterMachineIds !== undefined ||
      normalizedLimit !== undefined ||
      startIso ||
      endIso ||
      cursorIso
  );

  const allowedSet =
    filterMachineIds !== undefined
      ? new Set(filterMachineIds.map((m) => String(m).trim()).filter(Boolean))
      : null;

  if (allowedSet && allowedSet.size === 0) {
    return { orders: [], hasMore: false, nextCursor: null };
  }

  let fetchedOrders: Map<string, any> | null = null;

  if (firestore) {
    const preFetchEpochs = syncedOrdersStore.captureEpochs();
    fetchedOrders = new Map<string, any>();
    try {
      const applyBounds = (baseQuery: FirebaseFirestore.Query): FirebaseFirestore.Query => {
        let q = baseQuery;
        if (startIso) q = q.where('created_at', '>=', startIso);
        if (endIso) q = q.where('created_at', '<=', endIso);
        if (cursorIso) q = q.where('created_at', '<', cursorIso);
        if (fetchLimit !== undefined) {
          q = q.orderBy('created_at', 'desc').limit(fetchLimit);
        }
        return q;
      };

      if (allowedSet) {
        const machineList = Array.from(allowedSet);
        const chunks: string[][] = [];
        for (let i = 0; i < machineList.length; i += 30) {
          chunks.push(machineList.slice(i, i + 30));
        }
        const chunkSnaps = await Promise.all(
          chunks.map((chunk) => {
            const base =
              chunk.length === 1
                ? firestore!.collection('orders').where('machine_id', '==', chunk[0])
                : firestore!.collection('orders').where('machine_id', 'in', chunk);
            return applyBounds(base).get();
          })
        );
        for (const snap of chunkSnaps) {
          snap.forEach((doc) => {
            const data = doc.data();
            if (data) {
              const id = String(data.id || doc.id);
              fetchedOrders!.set(id, { ...data, id });
            }
          });
        }
      } else {
        const snap = await applyBounds(firestore.collection('orders')).get();
        snap.forEach((doc) => {
          const data = doc.data();
          if (data) {
            const id = String(data.id || doc.id);
            fetchedOrders!.set(id, { ...data, id });
          }
        });
      }

      if (!isScopedOrPaginated) {
        syncedOrdersStore.reconcileSnapshot(preFetchEpochs, fetchedOrders);
      } else {
        for (const [id, record] of fetchedOrders.entries()) {
          const epochBefore = preFetchEpochs.get(id) ?? 0;
          syncedOrdersStore.setIfUnchanged(id, epochBefore, record);
        }
      }
    } catch (error) {
      handleFirestoreFailure('Failed to fetch orders from Firestore', error);
    }
  }

  // Hydrate fetched/cached orders WITHOUT triggering N+1 subcollection refund queries
  const ordersToHydrate =
    firestore && isScopedOrPaginated && fetchedOrders
      ? fetchedOrders.values()
      : syncedOrdersStore.values();

  for (const o of ordersToHydrate) {
    if (allowedSet) {
      const mId = normalizeOrderMachineId(o?.machine_id);
      if (!mId || !allowedSet.has(mId)) continue;
    }
    await hydrateLocalOrderFromAuthoritativeRecord(o, db, { reconcileRefunds: false });
  }

  let results: any[] = [];
  if (allowedSet !== null) {
    const machineList = Array.from(allowedSet);
    if (machineList.length === 1) {
      results = await db.all(
        `SELECT o.*, p.name as product_name
         FROM orders o
         LEFT JOIN products p ON o.product_id = p.id
         WHERE o.machine_id = ?
         ORDER BY o.created_at DESC`,
        [machineList[0]]
      );
    } else {
      const allOrders = await db.all(
        `SELECT o.*, p.name as product_name
         FROM orders o
         LEFT JOIN products p ON o.product_id = p.id
         ORDER BY o.created_at DESC`
      );
      results = allOrders.filter((o: any) => allowedSet.has(String(o.machine_id || '').trim()));
    }
  } else {
    results = await db.all(
      `SELECT o.*, p.name as product_name
       FROM orders o
       LEFT JOIN products p ON o.product_id = p.id
       ORDER BY o.created_at DESC`
    );
  }

  const mergedById = new Map<string, any>();
  for (const localRow of results) {
    const enriched = enrichAuthoritativeOrderRecord(localRow);
    if (enriched && enriched.id) {
      mergedById.set(String(enriched.id), enriched);
    }
  }

  // Merge authoritative Firestore records (and in offline mode, preserve syncedOrdersStore entries)
  const remoteMergeSource =
    firestore && isScopedOrPaginated && fetchedOrders
      ? fetchedOrders.values()
      : syncedOrdersStore.values();

  for (const remoteOrder of remoteMergeSource) {
    const fallback = buildNormalizedAuthoritativeFallbackOrder(remoteOrder);
    if (allowedSet !== null) {
      if (!fallback.machine_id || !allowedSet.has(fallback.machine_id)) {
        continue;
      }
    }
    const existingRow = mergedById.get(fallback.id);
    if (!existingRow) {
      mergedById.set(fallback.id, enrichAuthoritativeOrderRecord(fallback));
    } else {
      mergedById.set(
        fallback.id,
        enrichAuthoritativeOrderRecord({
          ...fallback,
          ...existingRow,
          product_name: existingRow.product_name || fallback.product_name || ''
        })
      );
    }
  }

  let finalOrders = Array.from(mergedById.values());

  if (firestore && isScopedOrPaginated && fetchedOrders) {
    finalOrders = finalOrders.filter((o) => fetchedOrders!.has(String(o.id)));
  } else {
    if (startIso) {
      finalOrders = finalOrders.filter((o) => o.created_at && String(o.created_at) >= startIso);
    }
    if (endIso) {
      finalOrders = finalOrders.filter((o) => o.created_at && String(o.created_at) <= endIso);
    }
    if (cursorIso) {
      finalOrders = finalOrders.filter((o) => o.created_at && String(o.created_at) < cursorIso);
    }
  }

  finalOrders.sort((a, b) =>
    String(b.created_at || '').localeCompare(String(a.created_at || ''))
  );

  let hasMore = false;
  let nextCursor: string | null = null;
  if (normalizedLimit !== undefined && finalOrders.length > normalizedLimit) {
    hasMore = true;
    finalOrders = finalOrders.slice(0, normalizedLimit);
    nextCursor = finalOrders[finalOrders.length - 1]?.created_at || null;
  }

  return {
    orders: finalOrders,
    hasMore,
    nextCursor
  };
}

export async function getAuthoritativeOrders(
  db: any,
  filterMachineIds?: string[],
  queryOptions?: AuthoritativeOrdersQueryOptions
): Promise<any[]> {
  const result = await getAuthoritativeOrdersPaginated(db, filterMachineIds, queryOptions);
  return result.orders;
}

/**
 * Fetches all currently PENDING orders from the authoritative store (Firestore when initialized,
 * otherwise synced cache / local DB) and hydrates them into local DB for safe reconciliation.
 */
export async function getPendingOrdersFromFirebase(db: any): Promise<any[]> {
  ensureFirebaseReady();
  const pendingById = new Map<string, any>();

  if (firestore) {
    try {
      const snap = await firestore.collection('orders').where('status', '==', 'PENDING').get();
      snap.forEach((doc) => {
        const data = doc.data();
        if (data) {
          const id = String(data.id || doc.id);
          const normalized = { ...data, id };
          syncedOrdersStore.set(id, normalized);
          pendingById.set(id, normalized);
        }
      });
    } catch (error) {
      handleFirestoreFailure('Failed to query PENDING orders from Firestore', error);
    }

    const hydrated: any[] = [];
    for (const remoteOrder of pendingById.values()) {
      const row = await hydrateLocalOrderFromAuthoritativeRecord(remoteOrder, db);
      if (row) {
        hydrated.push(row);
      } else {
        hydrated.push(remoteOrder);
      }
    }
    return hydrated;
  }

  for (const cachedOrder of syncedOrdersStore.values()) {
    if (String(cachedOrder.status || '').toUpperCase() === 'PENDING') {
      await hydrateLocalOrderFromAuthoritativeRecord(cachedOrder, db);
    }
  }

  return await db.all(
    `SELECT o.*, p.name as product_name
     FROM orders o
     LEFT JOIN products p ON o.product_id = p.id
     WHERE o.status = ?
     ORDER BY o.created_at ASC`,
    ['PENDING']
  );
}

/**
 * Bounded Firestore query for `runAutoRefundSweep`:
 * Queries ONLY orders with `status == 'PAID'` (and optional `machine_id == machineId`),
 * avoiding full-collection scans of historical CANCELLED/FAILED/PENDING/COMPLETED orders.
 */
function isPaidOrderActionableForAutoRefund(order: any): boolean {
  if (!order || order.is_malformed) return false;
  const status = String(order.status || '').toUpperCase();
  const refundStatus = String(order.refund_status || 'NONE').toUpperCase();
  const dispenseStatus = String(order.dispense_status ?? '').trim().toUpperCase();
  const dispenseOutcome = String(order.dispense_outcome || '').toUpperCase();
  const pendingPaise = Number(order.pending_refund_amount_paise ?? 0);

  if (status !== 'PAID') return false;
  if (pendingPaise > 0) return true;
  if (!dispenseStatus) return false;
  if (refundStatus === 'FULL' || refundStatus === 'PARTIAL' || refundStatus === 'FAILED') return false;
  if (order.dispensed === true || dispenseStatus === 'DISPENSED') return false;
  if (dispenseOutcome === 'UNCERTAIN' || dispenseStatus === 'CLAIMING') return false;
  if (dispenseStatus === 'DISPENSING') {
    return Boolean(order.dispense_started_at || order.dispense_expires_at);
  }
  if (dispenseStatus === 'QUEUED' && (order.claimed_at || order.dispense_started_at)) return false;

  return (
    dispenseStatus === 'QUEUED' ||
    dispenseStatus === 'FAILED' ||
    dispenseStatus === 'EXPIRED'
  );
}

export async function getActiveMachineIdsForAutoRefundFromFirebase(): Promise<string[]> {
  ensureFirebaseReady();

  if (firestore) {
    try {
      const snap = await firestore.collection('machines').get();
      const ids = new Set<string>();
      snap.forEach((doc: any) => {
        const data = typeof doc.data === 'function' ? doc.data() : doc.data;
        const id = String(data?.id || doc.id || '').trim();
        if (id) ids.add(id);
      });
      return Array.from(ids).sort((a, b) => a.localeCompare(b));
    } catch (error) {
      handleFirestoreFailure('Failed to list machines for auto-refund sweep from Firestore', error);
    }
  }

  const ids = new Set<string>();
  for (const m of syncedMachinesStore.values()) {
    const id = String(m?.id || '').trim();
    if (id) ids.add(id);
  }
  for (const seed of getConfiguredMachineSeeds()) {
    const id = String(seed?.id || '').trim();
    if (id) ids.add(id);
  }
  return Array.from(ids).sort((a, b) => a.localeCompare(b));
}

export async function getPaidOrdersPageForAutoRefundFromFirebase(
  db: any,
  options: {
    machineId: string;
    cursor?: AutoRefundCursorPosition | null;
    pageSize?: number;
    hydrateLocal?: boolean;
  }
): Promise<{
  orders: any[];
  rawCount: number;
  reachedEnd: boolean;
  lastPosition: AutoRefundCursorPosition | null;
}> {
  ensureFirebaseReady();

  const targetMachineId = String(options.machineId || '').trim();
  const pageSize =
    options.pageSize !== undefined && Number.isFinite(Number(options.pageSize)) && Number(options.pageSize) > 0
      ? Math.min(AUTO_REFUND_PAGE_SIZE, Math.max(1, Math.floor(Number(options.pageSize))))
      : AUTO_REFUND_PAGE_SIZE;
  const shouldHydrateLocal = options.hydrateLocal !== false;
  const cursor = options.cursor && isValidCursorPosition(options.cursor) ? options.cursor : null;

  if (firestore) {
    try {
      let pageQuery: any = firestore
        .collection('orders')
        .where('machine_id', '==', targetMachineId)
        .where('status', '==', 'PAID')
        .where('refund_status', 'in', ['NONE', 'PARTIAL'])
        .where('dispense_status', 'in', ['QUEUED', 'FAILED', 'EXPIRED', 'DISPENSING'])
        .orderBy('created_at', 'asc')
        .orderBy(FieldPath.documentId(), 'asc');

      if (cursor && typeof pageQuery.startAfter === 'function') {
        pageQuery = pageQuery.startAfter(cursor.last_created_at, cursor.last_order_id);
      }
      if (typeof pageQuery.limit === 'function') {
        pageQuery = pageQuery.limit(pageSize);
      }

      const snap = await pageQuery.get();
      const docs = Array.isArray(snap?.docs) ? snap.docs : [];
      const orders: any[] = [];
      let lastPosition: AutoRefundCursorPosition | null = null;

      for (const doc of docs) {
        const data = typeof doc.data === 'function' ? doc.data() : doc.data;
        if (!data) continue;
        const id = String(data.id || doc.id);
        const rawCreatedAt = data.created_at;
        lastPosition = {
          last_created_at: rawCreatedAt ?? null,
          last_order_id: id
        };
        const rawOrder = { ...data, id };
        if (shouldHydrateLocal) {
          syncedOrdersStore.set(id, rawOrder);
        }
        const enriched = enrichAuthoritativeOrderRecord(rawOrder);
        if (enriched.is_malformed) continue;

        if (shouldHydrateLocal) {
          const row = await hydrateLocalOrderFromAuthoritativeRecord(enriched, db, {
            reconcileRefunds: false
          });
          orders.push(enrichAuthoritativeOrderRecord({ ...(row || {}), ...enriched }));
        } else {
          orders.push(enriched);
        }
      }

      return {
        orders,
        rawCount: docs.length,
        reachedEnd: docs.length < pageSize,
        lastPosition
      };
    } catch (error) {
      handleFirestoreFailure(
        `Failed to query paginated PAID orders for machine ${targetMachineId} from Firestore`,
        error
      );
    }
  }

  const all = (await getAuthoritativeOrders(db, [targetMachineId]))
    .filter((o) => {
      const status = String(o?.status || '').toUpperCase();
      const refundStatus = String(o?.refund_status || 'NONE').toUpperCase();
      const dispenseStatus = String(o?.dispense_status ?? '').trim().toUpperCase();
      return (
        status === 'PAID' &&
        (refundStatus === 'NONE' || refundStatus === 'PARTIAL') &&
        ['QUEUED', 'FAILED', 'EXPIRED', 'DISPENSING'].includes(dispenseStatus)
      );
    })
    .sort((a, b) => {
      const cmp = compareCursorTimestamps(a.created_at, b.created_at);
      return cmp !== 0 ? cmp : String(a.id || '').localeCompare(String(b.id || ''));
    });

  const filtered = cursor
    ? all.filter((o) => {
        const cmp = compareCursorTimestamps(o.created_at, cursor.last_created_at);
        if (cmp !== 0) return cmp > 0;
        return String(o.id || '').localeCompare(String(cursor.last_order_id || '')) > 0;
      })
    : all;

  const slice = filtered.slice(0, pageSize);
  const lastDoc = slice.length > 0 ? slice[slice.length - 1] : null;
  return {
    orders: slice,
    rawCount: slice.length,
    reachedEnd: slice.length < pageSize,
    lastPosition: lastDoc
      ? { last_created_at: lastDoc.created_at ?? null, last_order_id: String(lastDoc.id) }
      : null
  };
}

export async function getManualReviewAnomalyOrdersFromFirebase(
  db: any,
  options?: { machineId?: string; limit?: number }
): Promise<any[]> {
  ensureFirebaseReady();

  const targetMachineId = options?.machineId ? String(options.machineId).trim() : '';
  const maxLimit =
    options?.limit !== undefined && Number.isFinite(Number(options.limit)) && Number(options.limit) > 0
      ? Math.min(50, Math.max(1, Math.floor(Number(options.limit))))
      : 20;
  const anomaliesById = new Map<string, any>();

  const isAnomalyOrder = (raw: any): boolean => {
    if (!raw) return false;
    const status = String(raw.status || '').toUpperCase();
    const refundStatusRaw = raw.refund_status;
    const refundStatus = String(refundStatusRaw ?? '').trim().toUpperCase();
    const dispenseStatusRaw = raw.dispense_status;
    const dispenseStatus = String(dispenseStatusRaw ?? '').trim().toUpperCase();
    const pendingPaise = Number(raw.pending_refund_amount_paise ?? 0);

    if (status === 'PAID') {
      if (!dispenseStatus) return true;
      if (!['QUEUED', 'FAILED', 'EXPIRED', 'DISPENSING', 'DISPENSED', 'CLAIMING'].includes(dispenseStatus)) {
        return true;
      }
      if (!refundStatus) return true;
    }

    if (status === 'COMPLETED') {
      if (pendingPaise > 0 || refundStatus === 'PENDING' || refundStatus === 'FAILED') {
        return true;
      }
      if (raw.dispensed === false && refundStatus === 'NONE') {
        return true;
      }
    }

    return false;
  };

  if (firestore) {
    try {
      let query: any = firestore.collection('orders').orderBy('created_at', 'desc').limit(Math.min(100, maxLimit * 4));
      if (targetMachineId) {
        query = firestore
          .collection('orders')
          .where('machine_id', '==', targetMachineId)
          .orderBy('created_at', 'desc')
          .limit(Math.min(100, maxLimit * 4));
      }
      const snap = await query.get();
      const docs = Array.isArray(snap?.docs) ? snap.docs : [];
      for (const doc of docs) {
        const data = typeof doc.data === 'function' ? doc.data() : doc.data;
        if (!data) continue;
        const id = String(data.id || doc.id);
        const rawOrder = { ...data, id };
        if (isAnomalyOrder(rawOrder) && !anomaliesById.has(id)) {
          anomaliesById.set(id, rawOrder);
          if (anomaliesById.size >= maxLimit) break;
        }
      }
    } catch (error) {
      handleFirestoreFailure('Failed to query manual-review anomaly orders from Firestore', error);
    }
    return Array.from(anomaliesById.values()).slice(0, maxLimit);
  }

  const fallbackOrders = await getAuthoritativeOrders(db, targetMachineId ? [targetMachineId] : undefined);
  return fallbackOrders.filter(isAnomalyOrder).slice(0, maxLimit);
}

export async function getPaidOrdersForAutoRefundFromFirebase(
  db: any,
  options?: { machineId?: string; limit?: number; hydrateLocal?: boolean }
): Promise<any[]> {
  ensureFirebaseReady();

  const shouldHydrateLocal = options?.hydrateLocal !== false;
  const targetMachineId = options?.machineId ? String(options.machineId).trim() : '';
  const maxLimit =
    options?.limit !== undefined && Number.isFinite(Number(options.limit)) && Number(options.limit) > 0
      ? Math.min(200, Math.max(1, Math.floor(Number(options.limit))))
      : 20;

  if (firestore) {
    const actionableById = new Map<string, any>();
    const skippedById = new Map<string, any>();
    const pageSize = Math.min(100, Math.max(25, maxLimit * 3));
    const maxScanDocs = Math.max(1000, maxLimit * 25);

    try {
      let baseQuery: any = firestore
        .collection('orders')
        .where('status', '==', 'PAID')
        .where('refund_status', 'in', ['NONE', 'PARTIAL'])
        .orderBy('created_at', 'asc');
      if (targetMachineId) {
        baseQuery = firestore
          .collection('orders')
          .where('machine_id', '==', targetMachineId)
          .where('status', '==', 'PAID')
          .where('refund_status', 'in', ['NONE', 'PARTIAL'])
          .orderBy('created_at', 'asc');
      }

      let lastDoc: any = null;
      let scannedDocs = 0;

      while (actionableById.size < maxLimit && scannedDocs < maxScanDocs) {
        let pageQuery = baseQuery;
        if (lastDoc && typeof pageQuery.startAfter === 'function') {
          pageQuery = pageQuery.startAfter(lastDoc);
        }
        if (typeof pageQuery.limit === 'function') {
          pageQuery = pageQuery.limit(pageSize);
        }

        const snap = await pageQuery.get();
        const docs = Array.isArray(snap?.docs) ? snap.docs : [];
        if (docs.length === 0) break;

        for (const doc of docs) {
          scannedDocs += 1;
          const data = typeof doc.data === 'function' ? doc.data() : doc.data;
          if (!data) continue;
          const id = String(data.id || doc.id);
          const rawOrder = { ...data, id };
          if (shouldHydrateLocal) {
            syncedOrdersStore.set(id, rawOrder);
          }
          const enriched = enrichAuthoritativeOrderRecord(rawOrder);
          if (enriched.is_malformed) continue;

          if (isPaidOrderActionableForAutoRefund(enriched)) {
            if (!actionableById.has(id)) {
              actionableById.set(id, enriched);
            }
          } else if (skippedById.size < maxLimit && !skippedById.has(id)) {
            skippedById.set(id, enriched);
          }

          if (actionableById.size >= maxLimit) break;
        }

        if (docs.length < pageSize || typeof baseQuery.startAfter !== 'function') {
          break;
        }
        lastDoc = docs[docs.length - 1];
      }
    } catch (error) {
      handleFirestoreFailure('Failed to query PAID orders for auto-refund sweep from Firestore', error);
    }

    const actionable = Array.from(actionableById.values()).sort((a, b) =>
      String(a.created_at || '').localeCompare(String(b.created_at || ''))
    );
    const remainingSlots = Math.max(0, maxLimit - actionable.length);
    const skippedSample = remainingSlots > 0
      ? Array.from(skippedById.values())
          .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
          .slice(0, remainingSlots)
      : [];
    const selected = [...actionable.slice(0, maxLimit), ...skippedSample];

    if (!shouldHydrateLocal) {
      return selected;
    }

    const hydrated: any[] = [];
    for (const remoteOrder of selected) {
      const row = await hydrateLocalOrderFromAuthoritativeRecord(remoteOrder, db, {
        reconcileRefunds: false
      });
      hydrated.push(enrichAuthoritativeOrderRecord({ ...(row || {}), ...remoteOrder }));
    }
    return hydrated;
  }

  const machineScope = targetMachineId ? [targetMachineId] : undefined;
  const fallbackOrders = await getAuthoritativeOrders(db, machineScope);
  const eligiblePaid = fallbackOrders
    .filter((o) => {
      const status = String(o?.status || '').toUpperCase();
      const refundStatus = String(o?.refund_status || 'NONE').toUpperCase();
      return (
        status === 'PAID' &&
        refundStatus !== 'FULL' &&
        refundStatus !== 'PENDING' &&
        refundStatus !== 'FAILED'
      );
    })
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  const actionable = eligiblePaid.filter((o) => isPaidOrderActionableForAutoRefund(o));
  const nonActionable = eligiblePaid.filter((o) => !isPaidOrderActionableForAutoRefund(o));
  return [...actionable.slice(0, maxLimit), ...nonActionable.slice(0, Math.max(0, maxLimit - actionable.length))];
}

export async function getPendingRefundOrdersFromFirebase(
  db: any,
  options?: { machineId?: string; limit?: number; hydrateLocal?: boolean }
): Promise<any[]> {
  ensureFirebaseReady();

  const shouldHydrateLocal = options?.hydrateLocal !== false;
  const targetMachineId = options?.machineId ? String(options.machineId).trim() : '';
  const maxLimit =
    options?.limit !== undefined && Number.isFinite(Number(options.limit)) && Number(options.limit) > 0
      ? Math.min(200, Math.max(1, Math.floor(Number(options.limit))))
      : 20;

  if (firestore) {
    const pendingById = new Map<string, any>();
    const addPendingRawOrder = (rawOrder: any) => {
      if (!rawOrder || !rawOrder.id) return;
      const id = String(rawOrder.id);
      if (shouldHydrateLocal) {
        syncedOrdersStore.set(id, rawOrder);
      }
      const enriched = enrichAuthoritativeOrderRecord(rawOrder);
      if (enriched.is_malformed) return;
      if (!pendingById.has(id)) {
        pendingById.set(id, enriched);
      }
    };

    try {
      // 1. Top-level refunds collection: status == 'PENDING' -> hydrate parent orders
      let refundsQuery: any = firestore
        .collection('refunds')
        .where('status', '==', 'PENDING')
        .orderBy('created_at', 'asc');
      if (targetMachineId) {
        refundsQuery = firestore
          .collection('refunds')
          .where('machine_id', '==', targetMachineId)
          .where('status', '==', 'PENDING')
          .orderBy('created_at', 'asc');
      }
      if (typeof refundsQuery.limit === 'function') {
        refundsQuery = refundsQuery.limit(maxLimit);
      }
      const refundsSnap = await refundsQuery.get();
      const orderIdsToFetch = new Set<string>();
      refundsSnap?.forEach?.((doc: any) => {
        const data = typeof doc.data === 'function' ? doc.data() : doc.data;
        const oid = data?.order_id ? String(data.order_id).trim() : '';
        if (oid && !pendingById.has(oid)) orderIdsToFetch.add(oid);
      });
      for (const oid of orderIdsToFetch) {
        const orderSnap = await firestore.collection('orders').doc(oid).get();
        if (orderSnap.exists) {
          const data = (typeof orderSnap.data === 'function' ? orderSnap.data() : orderSnap.data) as any;
          if (data) addPendingRawOrder({ ...data, id: String(data.id || orderSnap.id || oid) });
        }
      }

      // 2. Orders collection: refund_status == 'PENDING' (catches zero/missing pending_refund_amount_paise)
      let statusQuery: any = firestore
        .collection('orders')
        .where('refund_status', '==', 'PENDING')
        .orderBy('created_at', 'asc');
      if (targetMachineId) {
        statusQuery = firestore
          .collection('orders')
          .where('machine_id', '==', targetMachineId)
          .where('refund_status', '==', 'PENDING')
          .orderBy('created_at', 'asc');
      }
      if (typeof statusQuery.limit === 'function') {
        statusQuery = statusQuery.limit(maxLimit);
      }
      const statusSnap = await statusQuery.get();
      statusSnap?.forEach?.((doc: any) => {
        const data = typeof doc.data === 'function' ? doc.data() : doc.data;
        if (!data) return;
        addPendingRawOrder({ ...data, id: String(data.id || doc.id) });
      });

      // 3. Legacy fallback: pending_refund_amount_paise > 0
      let amountQuery: any = firestore
        .collection('orders')
        .where('pending_refund_amount_paise', '>', 0)
        .orderBy('pending_refund_amount_paise', 'asc');
      if (targetMachineId) {
        amountQuery = firestore
          .collection('orders')
          .where('machine_id', '==', targetMachineId)
          .where('pending_refund_amount_paise', '>', 0)
          .orderBy('pending_refund_amount_paise', 'asc');
      }
      if (typeof amountQuery.limit === 'function') {
        amountQuery = amountQuery.limit(maxLimit);
      }
      const amountSnap = await amountQuery.get();
      amountSnap?.forEach?.((doc: any) => {
        const data = typeof doc.data === 'function' ? doc.data() : doc.data;
        if (!data) return;
        addPendingRawOrder({ ...data, id: String(data.id || doc.id) });
      });
    } catch (error) {
      handleFirestoreFailure('Failed to query orders with pending refunds from Firestore', error);
    }

    const candidates = Array.from(pendingById.values()).sort((a, b) =>
      String(a.created_at || '').localeCompare(String(b.created_at || ''))
    );

    if (!shouldHydrateLocal) {
      return candidates.slice(0, maxLimit);
    }

    const hydrated: any[] = [];
    for (const remoteOrder of candidates.slice(0, maxLimit)) {
      const row = await hydrateLocalOrderFromAuthoritativeRecord(remoteOrder, db, {
        reconcileRefunds: false
      });
      hydrated.push(enrichAuthoritativeOrderRecord({ ...(row || {}), ...remoteOrder }));
    }
    return hydrated;
  }

  const machineScope = targetMachineId ? [targetMachineId] : undefined;
  const fallbackOrders = await getAuthoritativeOrders(db, machineScope);
  return fallbackOrders
    .filter((o) => {
      const pendingPaise = Number(o?.pending_refund_amount_paise ?? 0);
      const refundStatus = String(o?.refund_status || '').toUpperCase();
      return pendingPaise > 0 || refundStatus === 'PENDING';
    })
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
    .slice(0, maxLimit);
}

/**
 * Atomic, non-destructive Firestore initialization and seeding for fresh staging/production projects.
 * - Executes ONLY after `ensureFirebaseReady()` passes (including Preview project ID validation).
 * - Preserves the global `products` catalog in SQLite/MockDatabase and per-machine `machines/{id}.products` override architecture.
 * - Seeds ONLY missing records (`users/1`, `users/2`, `machines/CFX-MC-01..03`) using atomic Firestore transactions (`tx.get` -> write only if `!snap.exists`).
 * - NEVER overwrites existing `owner_id`, `desired_mode`, `status`, `last_seen`, `estimated_inventory`, `products`, or existing user/admin passwords.
 * - Safe against concurrent serverless cold starts.
 */
export async function ensureFirestoreSeeded(db: any): Promise<void> {
  ensureFirebaseReady();

  const activeFirestore = firestore;
  if (!activeFirestore) {
    return;
  }

  if (firestoreSeededForInstance === activeFirestore) {
    return;
  }

  if (firestoreSeedPromise) {
    await firestoreSeedPromise;
    return;
  }

  firestoreSeedPromise = (async () => {
    try {
      const isProductionEnv = (process.env.VERCEL_ENV || '').trim().toLowerCase() === 'production';

      // When connected to an authoritative Firestore instance on Vercel, clear MockDatabase's default demo orders
      // so only real Firestore orders are returned. In Production, also clear default mock machine/inventory seeds
      // so un-registered phantom machines never linger in local memory.
      if (process.env.VERCEL && db) {
        await db.run('DELETE FROM orders');
        if (isProductionEnv) {
          await db.run('DELETE FROM machines');
        }
      }

      // 1-3. Non-Production / Staging default user & machine seeding ONLY if missing in Firestore.
      // Production never seeds default accounts ('admin123'/'kiosk123') or demo machines, so skip
      // redundant cold-start transaction reads when VERCEL_ENV=production.
      if (!isProductionEnv) {
        // 1. Seed default Admin user (`users/1`) ONLY if missing in Firestore
        const adminRef = activeFirestore.collection('users').doc('1');
        const adminRecord = await activeFirestore.runTransaction(async (tx: any) => {
          const snap = await tx.get(adminRef);
          if (snap.exists) {
            const existing = snap.data() || {};
            return { ...existing, id: String(existing.id || '1') };
          }
          const nowIso = new Date().toISOString();
          const defaultAdmin = {
            id: '1',
            name: 'Caffix Manager',
            email: 'admin@caffix.com',
            password: bcrypt.hashSync('admin123', 10),
            role: 'admin' as const,
            setup_token_hash: null,
            setup_token_expires_at: null,
            must_change_password: 0,
            updated_at: nowIso
          };
          tx.set(adminRef, defaultAdmin);
          return defaultAdmin;
        });
        if (adminRecord) {
          syncedUsersStore.set('1', adminRecord);
          if (db) {
            await hydrateLocalUserFromAuthoritativeRecord(adminRecord, db);
          }
        }

        // 2. Seed default Kiosk user (`users/2`) ONLY if missing in Firestore
        const kioskRef = activeFirestore.collection('users').doc('2');
        const kioskRecord = await activeFirestore.runTransaction(async (tx: any) => {
          const snap = await tx.get(kioskRef);
          if (snap.exists) {
            const existing = snap.data() || {};
            return { ...existing, id: String(existing.id || '2') };
          }
          const nowIso = new Date().toISOString();
          const defaultKiosk = {
            id: '2',
            name: 'kiosk-one',
            email: 'kiosk01@caffix.com',
            password: bcrypt.hashSync('kiosk123', 10),
            role: 'kiosk' as const,
            setup_token_hash: null,
            setup_token_expires_at: null,
            must_change_password: 0,
            updated_at: nowIso
          };
          tx.set(kioskRef, defaultKiosk);
          return defaultKiosk;
        });
        if (kioskRecord) {
          syncedUsersStore.set('2', kioskRecord);
          if (db) {
            await hydrateLocalUserFromAuthoritativeRecord(kioskRecord, db);
          }
        }

        // 3. Seed default Machines (`machines/CFX-MC-01`, `machines/CFX-MC-02`, `machines/CFX-MC-03`, etc.) ONLY if missing in Firestore
        const seeds = getConfiguredMachineSeeds();
        for (let i = 0; i < seeds.length; i++) {
          const m = seeds[i];
          const defaultLocation = i === 0 ? 'Delhi Airport T3' : m.location;

          const machineRef = activeFirestore.collection('machines').doc(m.id);
          const machineRecord = await activeFirestore.runTransaction(async (tx: any) => {
            const snap = await tx.get(machineRef);
            if (snap.exists) {
              const existing = snap.data() || {};
              // Strictly preserve existing owner_id, desired_mode, status, last_seen, and products!
              if (m.kiosk_token && !existing.kiosk_token) {
                tx.set(machineRef, { kiosk_token: m.kiosk_token }, { merge: true });
                return { ...existing, id: existing.id || m.id, kiosk_token: m.kiosk_token };
              }
              return { ...existing, id: existing.id || m.id };
            }

            const nowIso = new Date().toISOString();
            const initialMachineDoc: any = {
              id: m.id,
              machine_name: m.machine_name,
              location: defaultLocation,
              desired_mode: 'RUNNING',
              status: 'online',
              last_seen: null,
              owner_id: null,
              products: {},
              updated_at: nowIso,
              ...(m.kiosk_token ? { kiosk_token: m.kiosk_token } : {})
            };
            tx.set(machineRef, initialMachineDoc);
            return initialMachineDoc;
          });

          if (machineRecord) {
            syncedMachinesStore.set(m.id, machineRecord);
          }
        }
      }

      firestoreSeededForInstance = activeFirestore;
      logger.info('Firestore initialization and non-destructive seeding verified successfully');
    } catch (error) {
      firestoreSeededForInstance = null;
      handleFirestoreFailure('Failed to initialize and seed Firestore', error);
    } finally {
      firestoreSeedPromise = null;
    }
  })();

  await firestoreSeedPromise;
}

const RECONCILIATION_LOCK_COLLECTION = 'system_locks';
export const ORDER_RECONCILIATION_LOCK_DOC_ID = 'order_reconciliation';
export const AUTO_REFUND_CRON_LOCK_DOC_ID = 'auto_refund_cron_lease';
export const DEFAULT_CRON_LEASE_TTL_MS = 90_000;
export const AUTO_REFUND_STATE_COLLECTION = 'auto_refund_state';
export const AUTO_REFUND_SWEEP_CONTROL_DOC_ID = 'sweep_control';
export const AUTO_REFUND_LEASE_SAFETY_MARGIN_MS = 15_000;
export const AUTO_REFUND_RENEW_THRESHOLD_MS = 30_000;
export const AUTO_REFUND_SOFT_WALL_CLOCK_MS = 45_000;
export const AUTO_REFUND_PAGE_SIZE = 100;
export const AUTO_REFUND_MAX_SCAN_PER_MACHINE = 300;
export const AUTO_REFUND_MAX_SCAN_PER_SWEEP = 1200;

export interface AutoRefundCursorPosition {
  last_created_at: any;
  last_order_id: string;
}

export interface AutoRefundCursorRecord {
  machine_id: string;
  last_created_at: any | null;
  last_order_id: string | null;
  version: number;
  cycle_completed_at: string | null;
  updated_at: string;
}

export interface AutoRefundSweepControlRecord {
  machine_rr_index: number;
  version: number;
  updated_at: string;
}

export interface SweepLeaseFencing {
  lockDocId: string;
  lockId: string;
  leaseTtlMs?: number;
  safetyMarginMs?: number;
}

const localAutoRefundCursors = new Map<string, AutoRefundCursorRecord>();
let localAutoRefundSweepControl: AutoRefundSweepControlRecord = {
  machine_rr_index: 0,
  version: 0,
  updated_at: new Date(0).toISOString()
};

function toCursorEpochMs(val: any): number {
  if (val === null || val === undefined) return NaN;
  if (typeof val?.toMillis === 'function') return Number(val.toMillis());
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'string' && val.trim().length > 0) return Date.parse(val);
  return NaN;
}

function compareCursorTimestamps(a: any, b: any): number {
  const aMs = toCursorEpochMs(a);
  const bMs = toCursorEpochMs(b);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs)) {
    if (aMs !== bMs) return aMs - bMs;
  }
  return String(a ?? '').localeCompare(String(b ?? ''));
}

function isValidCursorPosition(pos: any): pos is AutoRefundCursorPosition {
  if (!pos || typeof pos !== 'object') return false;
  const orderId = typeof pos.last_order_id === 'string' ? pos.last_order_id.trim() : '';
  if (!orderId) return false;
  const ts = pos.last_created_at;
  if (typeof ts?.toMillis === 'function') return Number.isFinite(ts.toMillis());
  if (typeof ts === 'string' && ts.trim().length > 0) {
    return !Number.isNaN(Date.parse(ts));
  }
  return false;
}

export async function assertAndRenewSweepLeaseInTx(
  tx: any,
  firestoreInstance: any,
  leaseFencing: SweepLeaseFencing,
  nowMs: number = Date.now()
): Promise<void> {
  if (!leaseFencing || !leaseFencing.lockId || leaseFencing.lockId === 'local') {
    return;
  }
  const leaseRef = firestoreInstance
    .collection(RECONCILIATION_LOCK_COLLECTION)
    .doc(leaseFencing.lockDocId);
  const leaseSnap = await tx.get(leaseRef);
  const leaseData = leaseSnap.exists ? leaseSnap.data() || {} : null;
  const safetyMarginMs = leaseFencing.safetyMarginMs ?? AUTO_REFUND_LEASE_SAFETY_MARGIN_MS;

  if (
    !leaseData ||
    leaseData.active !== true ||
    leaseData.lock_id !== leaseFencing.lockId ||
    Number(leaseData.locked_until_ms || 0) - nowMs < safetyMarginMs
  ) {
    throw new ConflictError(
      `LEASE_LOST_IN_TRANSACTION: Lease ${leaseFencing.lockDocId} (${leaseFencing.lockId}) expired or replaced`
    );
  }

  const renewTtlMs = Math.max(10_000, leaseFencing.leaseTtlMs ?? DEFAULT_CRON_LEASE_TTL_MS);
  const nextUntilMs = nowMs + renewTtlMs;
  tx.set(
    leaseRef,
    {
      locked_until_ms: nextUntilMs,
      expires_at: new Date(nextUntilMs).toISOString(),
      updated_at: new Date(nowMs).toISOString()
    },
    { merge: true }
  );
}

export async function verifyOrRenewAutoRefundLeaseInFirebase(
  lockId: string | null,
  options?: { leaseTtlMs?: number; safetyMarginMs?: number; renewThresholdMs?: number }
): Promise<{ valid: boolean; renewed: boolean; reason?: string }> {
  if (!lockId || lockId === 'local' || !firestore) {
    return { valid: true, renewed: false };
  }

  const activeFirestore = firestore;
  const lockRef = activeFirestore
    .collection(RECONCILIATION_LOCK_COLLECTION)
    .doc(AUTO_REFUND_CRON_LOCK_DOC_ID);
  const safetyMarginMs = options?.safetyMarginMs ?? AUTO_REFUND_LEASE_SAFETY_MARGIN_MS;
  const renewThresholdMs = options?.renewThresholdMs ?? AUTO_REFUND_RENEW_THRESHOLD_MS;
  const leaseTtlMs = Math.max(10_000, options?.leaseTtlMs ?? DEFAULT_CRON_LEASE_TTL_MS);

  try {
    return await enqueueCronLeaseTransaction(AUTO_REFUND_CRON_LOCK_DOC_ID, () =>
      activeFirestore.runTransaction(async (tx: any) => {
        const nowMs = Date.now();
        const snap = await tx.get(lockRef);
        const existing = snap.exists ? snap.data() || {} : null;
        if (!existing || existing.active !== true || existing.lock_id !== lockId) {
          return { valid: false, renewed: false, reason: 'LEASE_REPLACED_OR_INACTIVE' };
        }
        const remainingMs = Number(existing.locked_until_ms || 0) - nowMs;
        if (remainingMs < safetyMarginMs) {
          return { valid: false, renewed: false, reason: 'LEASE_EXPIRED_OR_WITHIN_SAFETY_MARGIN' };
        }
        if (remainingMs < renewThresholdMs) {
          const nextUntilMs = nowMs + leaseTtlMs;
          tx.set(
            lockRef,
            {
              locked_until_ms: nextUntilMs,
              expires_at: new Date(nextUntilMs).toISOString(),
              updated_at: new Date(nowMs).toISOString()
            },
            { merge: true }
          );
          return { valid: true, renewed: true };
        }
        return { valid: true, renewed: false };
      })
    );
  } catch (err: any) {
    logger.warn(`[Auto-Refund Lease] Failed to verify/renew lease (${lockId}): ${err?.message || err}`);
    return { valid: false, renewed: false, reason: 'LEASE_VERIFICATION_ERROR' };
  }
}

export async function getAutoRefundCursorInFirebase(
  machineId: string
): Promise<AutoRefundCursorRecord> {
  ensureFirebaseReady();
  const normalizedMachineId = String(machineId || '').trim();
  const emptyRecord: AutoRefundCursorRecord = {
    machine_id: normalizedMachineId,
    last_created_at: null,
    last_order_id: null,
    version: 0,
    cycle_completed_at: null,
    updated_at: new Date(0).toISOString()
  };

  if (!firestore) {
    return localAutoRefundCursors.get(normalizedMachineId) || emptyRecord;
  }

  try {
    const docRef = firestore
      .collection(AUTO_REFUND_STATE_COLLECTION)
      .doc(`cursor_${normalizedMachineId}`);
    const snap = await docRef.get();
    if (!snap.exists) return emptyRecord;
    const data = (snap.data() || {}) as any;
    const valid = isValidCursorPosition(data);
    if (!valid && (data.last_created_at !== null || data.last_order_id !== null)) {
      logger.warn(
        `[Auto-Refund Cursor] Invalid stored cursor for machine ${normalizedMachineId}; resetting to start.`
      );
    }
    return {
      machine_id: normalizedMachineId,
      last_created_at: valid ? data.last_created_at : null,
      last_order_id: valid ? String(data.last_order_id) : null,
      version: Number(data.version || 0),
      cycle_completed_at: data.cycle_completed_at ? String(data.cycle_completed_at) : null,
      updated_at: data.updated_at ? String(data.updated_at) : new Date(0).toISOString()
    };
  } catch (error) {
    handleFirestoreFailure(`Failed to read auto-refund cursor for ${normalizedMachineId}`, error);
  }
}

export async function saveAutoRefundCursorInFirebase(
  machineId: string,
  position: AutoRefundCursorPosition | null,
  options: {
    expectedVersion: number;
    cycleCompletedAt?: string | null;
    leaseLockId: string | null;
    leaseTtlMs?: number;
  }
): Promise<AutoRefundCursorRecord> {
  ensureFirebaseReady();
  const normalizedMachineId = String(machineId || '').trim();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextPayload: AutoRefundCursorRecord = {
    machine_id: normalizedMachineId,
    last_created_at: position ? position.last_created_at : null,
    last_order_id: position ? String(position.last_order_id) : null,
    version: Number(options.expectedVersion || 0) + 1,
    cycle_completed_at: options.cycleCompletedAt ?? null,
    updated_at: nowIso
  };

  if (!firestore) {
    const existing = localAutoRefundCursors.get(normalizedMachineId);
    const currentVersion = Number(existing?.version || 0);
    if (currentVersion !== Number(options.expectedVersion || 0)) {
      throw new ConflictError(
        `CURSOR_VERSION_CONFLICT: Expected cursor version ${options.expectedVersion} for ${normalizedMachineId}, found ${currentVersion}`
      );
    }
    localAutoRefundCursors.set(normalizedMachineId, nextPayload);
    return nextPayload;
  }

  const activeFirestore = firestore;
  const cursorRef = activeFirestore
    .collection(AUTO_REFUND_STATE_COLLECTION)
    .doc(`cursor_${normalizedMachineId}`);

  return await activeFirestore.runTransaction(async (tx: any) => {
    const cursorSnap = await tx.get(cursorRef);
    const existing = cursorSnap.exists ? cursorSnap.data() || {} : null;
    const currentVersion = Number(existing?.version || 0);

    if (options.leaseLockId && options.leaseLockId !== 'local') {
      await assertAndRenewSweepLeaseInTx(
        tx,
        activeFirestore,
        {
          lockDocId: AUTO_REFUND_CRON_LOCK_DOC_ID,
          lockId: options.leaseLockId,
          leaseTtlMs: options.leaseTtlMs ?? DEFAULT_CRON_LEASE_TTL_MS
        },
        nowMs
      );
    }

    if (currentVersion !== Number(options.expectedVersion || 0)) {
      throw new ConflictError(
        `CURSOR_VERSION_CONFLICT: Expected cursor version ${options.expectedVersion} for ${normalizedMachineId}, found ${currentVersion}`
      );
    }

    tx.set(cursorRef, nextPayload);
    return nextPayload;
  });
}

export async function getAutoRefundSweepControlInFirebase(): Promise<AutoRefundSweepControlRecord> {
  ensureFirebaseReady();
  if (!firestore) {
    return { ...localAutoRefundSweepControl };
  }

  try {
    const ref = firestore
      .collection(AUTO_REFUND_STATE_COLLECTION)
      .doc(AUTO_REFUND_SWEEP_CONTROL_DOC_ID);
    const snap = await ref.get();
    if (!snap.exists) {
      return { machine_rr_index: 0, version: 0, updated_at: new Date(0).toISOString() };
    }
    const data = snap.data() || {};
    return {
      machine_rr_index: Number.isFinite(Number(data.machine_rr_index))
        ? Math.max(0, Math.floor(Number(data.machine_rr_index)))
        : 0,
      version: Number(data.version || 0),
      updated_at: data.updated_at ? String(data.updated_at) : new Date(0).toISOString()
    };
  } catch (error) {
    handleFirestoreFailure('Failed to read auto-refund sweep control state', error);
  }
}

export async function advanceMachineRoundRobinIndexInFirebase(
  nextIndex: number,
  options: { expectedVersion: number; leaseLockId: string | null; leaseTtlMs?: number }
): Promise<AutoRefundSweepControlRecord> {
  ensureFirebaseReady();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextRecord: AutoRefundSweepControlRecord = {
    machine_rr_index: Math.max(0, Math.floor(Number(nextIndex || 0))),
    version: Number(options.expectedVersion || 0) + 1,
    updated_at: nowIso
  };

  if (!firestore) {
    localAutoRefundSweepControl = nextRecord;
    return nextRecord;
  }

  const activeFirestore = firestore;
  const controlRef = activeFirestore
    .collection(AUTO_REFUND_STATE_COLLECTION)
    .doc(AUTO_REFUND_SWEEP_CONTROL_DOC_ID);

  return await activeFirestore.runTransaction(async (tx: any) => {
    const snap = await tx.get(controlRef);
    const existing = snap.exists ? snap.data() || {} : null;
    const currentVersion = Number(existing?.version || 0);

    if (options.leaseLockId && options.leaseLockId !== 'local') {
      await assertAndRenewSweepLeaseInTx(
        tx,
        activeFirestore,
        {
          lockDocId: AUTO_REFUND_CRON_LOCK_DOC_ID,
          lockId: options.leaseLockId,
          leaseTtlMs: options.leaseTtlMs ?? DEFAULT_CRON_LEASE_TTL_MS
        },
        nowMs
      );
    }

    if (currentVersion !== Number(options.expectedVersion || 0)) {
      throw new ConflictError(
        `SWEEP_CONTROL_VERSION_CONFLICT: Expected version ${options.expectedVersion}, found ${currentVersion}`
      );
    }

    tx.set(controlRef, nextRecord);
    return nextRecord;
  });
}
const PROD_SUPER_ADMIN_BOOTSTRAP_LOCK_DOC_ID = 'production_super_admin_bootstrap';
const cronLeaseTxQueues = new Map<string, Promise<unknown>>();

function enqueueCronLeaseTransaction<T>(lockDocId: string, fn: () => Promise<T>): Promise<T> {
  const prev = cronLeaseTxQueues.get(lockDocId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  cronLeaseTxQueues.set(
    lockDocId,
    next.finally(() => {
      if (cronLeaseTxQueues.get(lockDocId) === next) {
        cronLeaseTxQueues.delete(lockDocId);
      }
    })
  );
  return next;
}

async function acquireDistributedCronLeaseInFirebase(
  lockDocId: string,
  owner: string,
  leaseTtlMs: number = DEFAULT_CRON_LEASE_TTL_MS
): Promise<{ acquired: boolean; lockId: string | null }> {
  ensureFirebaseReady();

  const activeFirestore = firestore;
  if (!activeFirestore) {
    return { acquired: true, lockId: 'local' };
  }

  const lockId = crypto.randomUUID();
  const effectiveTtlMs = Math.max(10_000, leaseTtlMs);
  const lockRef = activeFirestore
    .collection(RECONCILIATION_LOCK_COLLECTION)
    .doc(lockDocId);

  try {
    return await enqueueCronLeaseTransaction(lockDocId, () =>
      activeFirestore.runTransaction(async (tx: any) => {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const lockedUntilMs = nowMs + effectiveTtlMs;
        const expiresAtIso = new Date(lockedUntilMs).toISOString();

        const snap = await tx.get(lockRef);
        const existing = snap.exists ? snap.data() || {} : null;
        if (
          existing &&
          existing.active === true &&
          Number(existing.locked_until_ms || 0) > nowMs
        ) {
          return { acquired: false, lockId: null };
        }

        tx.set(lockRef, {
          active: true,
          lock_id: lockId,
          owner,
          acquired_at: nowIso,
          expires_at: expiresAtIso,
          locked_until_ms: lockedUntilMs,
          last_released_at: existing?.released_at ?? existing?.last_released_at ?? null
        });
        return { acquired: true, lockId };
      })
    );
  } catch (error) {
    handleFirestoreFailure(`Failed to acquire cron lease (${lockDocId}) in Firestore`, error);
  }
}

async function releaseDistributedCronLeaseInFirebase(
  lockDocId: string,
  lockId: string | null
): Promise<void> {
  if (!lockId || lockId === 'local' || !firestore) {
    return;
  }

  const activeFirestore = firestore;
  const lockRef = activeFirestore
    .collection(RECONCILIATION_LOCK_COLLECTION)
    .doc(lockDocId);

  try {
    await enqueueCronLeaseTransaction(lockDocId, () =>
      activeFirestore.runTransaction(async (tx: any) => {
        const snap = await tx.get(lockRef);
        if (!snap.exists) {
          return;
        }
        const existing = snap.data() || {};
        if (existing.lock_id !== lockId) {
          return;
        }
        tx.set(lockRef, {
          active: false,
          lock_id: null,
          owner: null,
          expires_at: null,
          locked_until_ms: 0,
          released_at: new Date().toISOString(),
          last_owner: existing.owner ?? existing.last_owner ?? null,
          last_lock_id: existing.lock_id ?? null,
          last_acquired_at: existing.acquired_at ?? existing.last_acquired_at ?? null,
          last_expires_at: existing.expires_at ?? existing.last_expires_at ?? null
        });
      })
    );
  } catch (err: any) {
    logger.warn(
      `Failed to release cron lease ${lockDocId} (${lockId}): ${err?.message || 'Unknown error'}`
    );
  }
}

/**
 * Acquires a short-lived cross-instance Firestore lease (`system_locks/order_reconciliation`)
 * exclusively for pending-order payment reconciliation.
 */
export async function acquireReconciliationLeaseInFirebase(
  leaseTtlMs: number = DEFAULT_CRON_LEASE_TTL_MS
): Promise<{ acquired: boolean; lockId: string | null }> {
  return acquireDistributedCronLeaseInFirebase(
    ORDER_RECONCILIATION_LOCK_DOC_ID,
    'pending_order_reconciliation',
    leaseTtlMs
  );
}

/**
 * Releases `system_locks/order_reconciliation` if still held by `lockId`,
 * preserving diagnostic metadata from the completed run.
 */
export async function releaseReconciliationLeaseInFirebase(lockId: string | null): Promise<void> {
  return releaseDistributedCronLeaseInFirebase(ORDER_RECONCILIATION_LOCK_DOC_ID, lockId);
}

/**
 * Acquires a dedicated cross-instance Firestore lease (`system_locks/auto_refund_cron_lease`)
 * exclusively for automatic refund sweeps so simultaneous pending-order reconciliation runs never block refunds.
 */
export async function acquireAutoRefundLeaseInFirebase(
  leaseTtlMs: number = DEFAULT_CRON_LEASE_TTL_MS
): Promise<{ acquired: boolean; lockId: string | null }> {
  return acquireDistributedCronLeaseInFirebase(
    AUTO_REFUND_CRON_LOCK_DOC_ID,
    'auto_refund_sweep',
    leaseTtlMs
  );
}

/**
 * Releases `system_locks/auto_refund_cron_lease` if still held by `lockId`,
 * preserving diagnostic metadata from the completed sweep.
 */
export async function releaseAutoRefundLeaseInFirebase(lockId: string | null): Promise<void> {
  return releaseDistributedCronLeaseInFirebase(AUTO_REFUND_CRON_LOCK_DOC_ID, lockId);
}

export interface CreateProdSuperAdminInput {
  name: string;
  email: string;
  passwordHash: string;
  expectedProjectId: string;
}

export interface CreatedProdSuperAdminResult {
  id: string;
  name: string;
  email: string;
  role: 'admin';
  projectId: string;
  updated_at: string;
}

/**
 * Atomically creates the initial Production Super Admin user inside Firestore (`users/<id>`)
 * guarded by a deterministic singleton lock (`system_locks/production_super_admin_bootstrap`).
 * Strictly enforces `FIREBASE_PROJECT_ID === 'caffix-vending'`, rejects staging/preview environments,
 * and aborts inside a Firestore transaction if the lock, email, or an existing admin account already exists.
 */
export async function createProductionSuperAdminInFirebase(
  input: CreateProdSuperAdminInput
): Promise<CreatedProdSuperAdminResult> {
  const expectedProjectId = String(input?.expectedProjectId || '').trim();
  const configuredProjectId = String(process.env.FIREBASE_PROJECT_ID || '').trim();
  const clientEmail = String(process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const vercelEnv = String(process.env.VERCEL_ENV || '').trim().toLowerCase();

  if (
    expectedProjectId !== PRODUCTION_FIREBASE_PROJECT_ID ||
    configuredProjectId !== PRODUCTION_FIREBASE_PROJECT_ID
  ) {
    throw new AppError(
      `Refusing Super Admin bootstrap: expected FIREBASE_PROJECT_ID="${PRODUCTION_FIREBASE_PROJECT_ID}", got "${configuredProjectId || '<unset>'}"`,
      403
    );
  }

  if (vercelEnv && vercelEnv !== 'production') {
    throw new AppError(
      `Refusing Super Admin bootstrap: VERCEL_ENV="${vercelEnv}" is not allowed (must be production)`,
      403
    );
  }

  if (clientEmail.toLowerCase().includes(STAGING_FIREBASE_PROJECT_ID)) {
    throw new AppError(
      `Refusing Super Admin bootstrap: FIREBASE_CLIENT_EMAIL references "${STAGING_FIREBASE_PROJECT_ID}"`,
      403
    );
  }

  ensureFirebaseReady();

  const activeFirestore = firestore;
  if (!activeFirestore) {
    throw new ServiceUnavailableError(
      'Firestore client is not initialized; refusing Production Super Admin bootstrap without real or mocked Firestore'
    );
  }

  const trimmedName = String(input.name || '').trim();
  const normalizedEmail = String(input.email || '').trim().toLowerCase();
  const passwordHash = String(input.passwordHash || '').trim();

  if (!trimmedName || !normalizedEmail || !passwordHash.startsWith('$2')) {
    throw new AppError('Invalid Super Admin bootstrap payload', 400);
  }

  const userId = `usr_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();
  const usersCol = activeFirestore.collection('users');
  const docRef = usersCol.doc(userId);
  const lockRef = activeFirestore
    .collection(RECONCILIATION_LOCK_COLLECTION)
    .doc(PROD_SUPER_ADMIN_BOOTSTRAP_LOCK_DOC_ID);

  const createdRecord = {
    id: userId,
    name: trimmedName,
    email: normalizedEmail,
    password: passwordHash,
    role: 'admin' as const,
    setup_token_hash: null,
    setup_token_expires_at: null,
    must_change_password: 0,
    updated_at: nowIso
  };

  const lockRecord = {
    id: PROD_SUPER_ADMIN_BOOTSTRAP_LOCK_DOC_ID,
    completed: true,
    super_admin_user_id: userId,
    super_admin_email: normalizedEmail,
    project_id: PRODUCTION_FIREBASE_PROJECT_ID,
    bootstrapped_at: nowIso
  };

  await activeFirestore.runTransaction(async (tx: any) => {
    const lockSnap = await tx.get(lockRef);
    if (lockSnap.exists) {
      throw new AppError(
        `Production Super Admin bootstrap lock already exists (${RECONCILIATION_LOCK_COLLECTION}/${PROD_SUPER_ADMIN_BOOTSTRAP_LOCK_DOC_ID}); aborting one-time bootstrap without modifying existing records`,
        409
      );
    }

    const existingDocSnap = await tx.get(docRef);
    if (existingDocSnap.exists) {
      throw new AppError(`Target user document ${userId} already exists; aborting without overwriting`, 409);
    }

    const emailQuery = usersCol.where('email', '==', normalizedEmail).limit(1);
    const existingEmailSnap = await tx.get(emailQuery);
    if (!existingEmailSnap.empty) {
      throw new AppError(
        `User with email "${normalizedEmail}" already exists in Firestore; aborting without overwriting or modifying existing account`,
        409
      );
    }

    const adminQuery = usersCol.where('role', '==', 'admin').limit(1);
    const existingAdminSnap = await tx.get(adminQuery);
    if (!existingAdminSnap.empty) {
      throw new AppError(
        'An existing Super Admin account already exists in Firestore; aborting one-time initial bootstrap without modifying existing users',
        409
      );
    }

    tx.set(docRef, createdRecord);
    tx.set(lockRef, lockRecord);
  });

  syncedUsersStore.set(userId, createdRecord);
  logger.info(
    `Bootstrapped initial Production Super Admin (${normalizedEmail}, id=${userId}) in project ${PRODUCTION_FIREBASE_PROJECT_ID}`
  );

  return {
    id: userId,
    name: trimmedName,
    email: normalizedEmail,
    role: 'admin',
    projectId: PRODUCTION_FIREBASE_PROJECT_ID,
    updated_at: nowIso
  };
}
