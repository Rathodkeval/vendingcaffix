import assert from 'assert';
import crypto from 'crypto';
import { FieldPath } from 'firebase-admin/firestore';

delete process.env.VERCEL;
delete process.env.VERCEL_ENV;
delete process.env.STRICT_FIREBASE_VALIDATION;
process.env.JWT_SECRET = 'phase-h7-test-jwt-secret-2026';
process.env.KIOSK_SECRET = 'phase-h7-test-kiosk-secret-2026';
process.env.CRON_SECRET = 'phase-h7-test-cron-secret-2026';
process.env.RAZORPAY_WEBHOOK_SECRET = 'phase-h7-webhook-secret-2026';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { initDB, getDB } = require('../config/db');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  resetFirestoreSeedStateForTesting,
  setFirestoreForTesting
} = require('../utils/firebase');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  clearSyncedRefundsStore,
  createPendingRefundReservation,
  reconcileAuthoritativeGatewayRefundOutcome
} = require('../utils/refunds');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handleRazorpayWebhook } = require('../controllers/paymentController');

class MockFirestore {
  private collections = new Map<string, Map<string, any>>();

  clear() {
    this.collections.clear();
  }

  private getCol(name: string): Map<string, any> {
    if (!this.collections.has(name)) {
      this.collections.set(name, new Map());
    }
    return this.collections.get(name)!;
  }

  seed(col: string, id: string, data: any) {
    this.getCol(col).set(id, JSON.parse(JSON.stringify(data)));
  }

  readRaw(col: string, id: string): any | null {
    const val = this.getCol(col).get(id);
    return val ? JSON.parse(JSON.stringify(val)) : null;
  }

  listCol(col: string): Array<{ id: string; data: any }> {
    return Array.from(this.getCol(col).entries()).map(([id, data]) => ({
      id,
      data: JSON.parse(JSON.stringify(data))
    }));
  }

  private makeDocSnap(col: string, id: string) {
    const data = this.getCol(col).get(id);
    return {
      id,
      exists: Boolean(data),
      data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined)
    };
  }

  collection(colName: string): any {
    const self = this;
    const buildQuery = (
      filters: Array<{ field: string; op: string; val: any }> = [],
      orders: Array<{ field: any; dir: 'asc' | 'desc' }> = [],
      limitVal: number | null = null
    ): any => ({
      where(field: string, op: string, val: any) {
        return buildQuery([...filters, { field, op, val }], orders, limitVal);
      },
      orderBy(field: any, dir: 'asc' | 'desc' = 'asc') {
        return buildQuery(filters, [...orders, { field, dir }], limitVal);
      },
      limit(n: number) {
        return buildQuery(filters, orders, n);
      },
      async get() {
        let entries = self.listCol(colName);
        for (const f of filters) {
          entries = entries.filter(({ data }) => {
            const v = data[f.field];
            if (f.op === '==') return v === f.val;
            if (f.op === 'in') return Array.isArray(f.val) && f.val.includes(v);
            if (f.op === '>') return Number(v) > Number(f.val);
            return true;
          });
        }
        if (orders.length > 0) {
          entries.sort((a, b) => {
            for (const o of orders) {
              const av = o.field === FieldPath.documentId() ? a.id : a.data[o.field];
              const bv = o.field === FieldPath.documentId() ? b.id : b.data[o.field];
              const cmp = String(av ?? '').localeCompare(String(bv ?? ''));
              if (cmp !== 0) return o.dir === 'desc' ? -cmp : cmp;
            }
            return 0;
          });
        }
        if (limitVal !== null) {
          entries = entries.slice(0, limitVal);
        }
        const docs = entries.map((e) => ({
          id: e.id,
          exists: true,
          data: () => JSON.parse(JSON.stringify(e.data))
        }));
        return {
          empty: docs.length === 0,
          size: docs.length,
          docs,
          forEach: (cb: (d: any) => void) => docs.forEach(cb)
        };
      }
    });

    return {
      ...buildQuery(),
      doc(id: string) {
        return {
          __col: colName,
          __id: id,
          id,
          async get() {
            return self.makeDocSnap(colName, id);
          },
          async set(data: any, opts?: { merge?: boolean }) {
            const prev = opts?.merge ? self.getCol(colName).get(id) || {} : {};
            self.getCol(colName).set(id, JSON.parse(JSON.stringify({ ...prev, ...data })));
          },
          collection(subName: string) {
            return self.collection(`${colName}/${id}/${subName}`);
          }
        };
      }
    };
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const reads = new Map<string, string>();
    const pendingWrites: Array<{ col: string; id: string; data: any; merge?: boolean }> = [];
    const tx = {
      get: async (ref: any) => {
        if (!ref.__id && typeof ref.get === 'function') {
          return ref.get();
        }
        const snap = this.makeDocSnap(ref.__col, ref.__id);
        reads.set(`${ref.__col}::${ref.__id}`, JSON.stringify(snap.data() ?? null));
        return snap;
      },
      set: (ref: any, data: any, opts?: { merge?: boolean }) => {
        pendingWrites.push({ col: ref.__col, id: ref.__id, data, merge: opts?.merge });
      },
      update: (ref: any, data: any) => {
        pendingWrites.push({ col: ref.__col, id: ref.__id, data, merge: true });
      }
    };
    const result = await fn(tx);
    for (const [key, prevJson] of reads.entries()) {
      const [col, id] = key.split('::');
      const curData = this.getCol(col).get(id) ?? null;
      if (JSON.stringify(curData) !== prevJson) {
        throw new Error(`TRANSACTION_CONFLICT on ${col}/${id}`);
      }
    }
    for (const w of pendingWrites) {
      const prev = w.merge ? this.getCol(w.col).get(w.id) || {} : {};
      this.getCol(w.col).set(w.id, JSON.parse(JSON.stringify({ ...prev, ...w.data })));
    }
    return result;
  }
}

async function invokeWebhook(bodyObj: any, eventId: string) {
  const rawBody = JSON.stringify(bodyObj);
  const sig = crypto
    .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET!)
    .update(rawBody)
    .digest('hex');

  let statusCode = 200;
  let jsonBody: any = null;
  let nextError: any = null;

  const req: any = {
    headers: {
      'x-razorpay-signature': sig,
      'x-razorpay-event-id': eventId
    },
    rawBody: Buffer.from(rawBody, 'utf8'),
    body: bodyObj
  };
  const res: any = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: any) {
      jsonBody = payload;
      return this;
    }
  };
  const next = (err?: any) => {
    if (err) nextError = err;
  };

  await handleRazorpayWebhook(req, res, next);
  return { statusCode, jsonBody, nextError };
}

async function runTests() {
  await initDB();
  const db = getDB();
  const mockFs = new MockFirestore();
  setFirestoreForTesting({ firestoreInstance: mockFs as any });

  const resetEnv = () => {
    mockFs.clear();
    clearSyncedRefundsStore();
    resetFirestoreSeedStateForTesting();
  };

  const seedPaidOrder = (orderId: string, paymentId: string) => {
    const nowIso = '2026-11-29T04:00:00.000Z';
    mockFs.seed('orders', orderId, {
      id: orderId,
      machine_id: 'CFX-MC-01',
      product_id: 1,
      product_name: 'Espresso',
      amount: 1,
      captured_amount_paise: 100,
      total_refunded_amount_paise: 0,
      pending_refund_amount_paise: 0,
      refund_status: 'NONE',
      refund_version: 0,
      status: 'PAID',
      dispense_status: 'EXPIRED',
      dispensed: false,
      razorpay_payment_id: paymentId,
      created_at: nowIso,
      paid_at: nowIso
    });
  };

  // -------------------------------------------------------------------------
  // Test 1: Webhook arrives BEFORE razorpay_refund_id recorded; receipt=null; notes.refund_id present
  // -------------------------------------------------------------------------
  {
    resetEnv();
    seedPaidOrder('CFX-TEST-1', 'pay_test_1');
    const reservation = await createPendingRefundReservation(db, {
      orderId: 'CFX-TEST-1',
      amount_paise: 100,
      reason: 'controlled_live_test',
      initiated_by: 'admin_1',
      source: 'SUPER_ADMIN_PORTAL',
      idempotency_key: 'idem_test_1'
    });
    assert.strictEqual(reservation.refund.razorpay_refund_id, null);
    assert.strictEqual(mockFs.readRaw('orders', 'CFX-TEST-1').pending_refund_amount_paise, 100);

    const wh1 = await invokeWebhook(
      {
        event: 'refund.processed',
        payload: {
          refund: {
            entity: {
              id: 'rfnd_race_1',
              payment_id: 'pay_test_1',
              amount: 100,
              currency: 'INR',
              receipt: null,
              notes: {
                order_id: 'CFX-TEST-1',
                refund_id: reservation.refund.id
              },
              created_at: 1795924800
            }
          }
        }
      },
      'evt_race_1'
    );
    assert.strictEqual(wh1.nextError, null, `Unexpected error: ${wh1.nextError?.message}`);
    assert.strictEqual(wh1.statusCode, 200);

    const orderAfter = mockFs.readRaw('orders', 'CFX-TEST-1');
    assert.strictEqual(orderAfter.pending_refund_amount_paise, 0, 'pending_refund_amount_paise must become 0');
    assert.strictEqual(orderAfter.total_refunded_amount_paise, 100, 'total_refunded_amount_paise must become 100');
    assert.strictEqual(orderAfter.refund_status, 'FULL', 'refund_status must become FULL');

    const rootRefunds = mockFs.listCol('refunds');
    assert.strictEqual(rootRefunds.length, 1, 'Must promote existing reservation without creating duplicate record');
    assert.strictEqual(rootRefunds[0].id, reservation.refund.id);
    assert.strictEqual(rootRefunds[0].data.status, 'PROCESSED');
    assert.strictEqual(rootRefunds[0].data.razorpay_refund_id, 'rfnd_race_1');

    // Duplicate webhook (same event ID and different event ID with same rfnd_race_1) must not double-count
    const dup1 = await invokeWebhook(
      {
        event: 'refund.processed',
        payload: {
          refund: {
            entity: {
              id: 'rfnd_race_1',
              payment_id: 'pay_test_1',
              amount: 100,
              currency: 'INR',
              receipt: null,
              notes: { order_id: 'CFX-TEST-1', refund_id: reservation.refund.id }
            }
          }
        }
      },
      'evt_race_1'
    );
    assert.strictEqual(dup1.nextError, null);
    assert.strictEqual(mockFs.readRaw('orders', 'CFX-TEST-1').total_refunded_amount_paise, 100);
    assert.strictEqual(mockFs.readRaw('orders', 'CFX-TEST-1').pending_refund_amount_paise, 0);

    const dup2 = await invokeWebhook(
      {
        event: 'refund.processed',
        payload: {
          refund: {
            entity: {
              id: 'rfnd_race_1',
              payment_id: 'pay_test_1',
              amount: 100,
              currency: 'INR',
              receipt: null,
              notes: { order_id: 'CFX-TEST-1', refund_id: reservation.refund.id }
            }
          }
        }
      },
      'evt_race_1_dup_delivery'
    );
    assert.strictEqual(dup2.nextError, null);
    assert.strictEqual(mockFs.readRaw('orders', 'CFX-TEST-1').total_refunded_amount_paise, 100);
    assert.strictEqual(mockFs.readRaw('orders', 'CFX-TEST-1').pending_refund_amount_paise, 0);
    console.log('PASS: Test 1 - Race with receipt=null & notes.refund_id + duplicate webhook idempotency');
  }

  // -------------------------------------------------------------------------
  // Test 2: Webhook arrives with receipt=null AND notes={} -> single unambiguous PENDING match
  // -------------------------------------------------------------------------
  {
    resetEnv();
    seedPaidOrder('CFX-TEST-2', 'pay_test_2');
    const reservation = await createPendingRefundReservation(db, {
      orderId: 'CFX-TEST-2',
      amount_paise: 100,
      reason: 'controlled_live_test',
      initiated_by: 'admin_1',
      source: 'SUPER_ADMIN_PORTAL',
      idempotency_key: 'idem_test_2'
    });

    const wh = await invokeWebhook(
      {
        event: 'refund.processed',
        payload: {
          refund: {
            entity: {
              id: 'rfnd_race_2',
              payment_id: 'pay_test_2',
              amount: 100,
              currency: 'INR',
              receipt: null,
              notes: {}
            }
          }
        }
      },
      'evt_race_2'
    );
    assert.strictEqual(wh.nextError, null, `Unexpected error: ${wh.nextError?.message}`);
    const orderAfter = mockFs.readRaw('orders', 'CFX-TEST-2');
    assert.strictEqual(orderAfter.pending_refund_amount_paise, 0);
    assert.strictEqual(orderAfter.total_refunded_amount_paise, 100);
    assert.strictEqual(orderAfter.refund_status, 'FULL');
    assert.strictEqual(mockFs.listCol('refunds').length, 1);
    assert.strictEqual(mockFs.readRaw('refunds', reservation.refund.id).status, 'PROCESSED');
    console.log('PASS: Test 2 - Single unambiguous PENDING reservation fallback without notes.refund_id');
  }

  // -------------------------------------------------------------------------
  // Test 3: Ambiguous PENDING reservations (>1 matching same order & amount) fail closed
  // -------------------------------------------------------------------------
  {
    resetEnv();
    seedPaidOrder('CFX-TEST-3', 'pay_test_3');
    mockFs.seed('orders', 'CFX-TEST-3', {
      ...mockFs.readRaw('orders', 'CFX-TEST-3'),
      amount: 2,
      captured_amount_paise: 200,
      pending_refund_amount_paise: 0,
      refund_status: 'NONE'
    });
    const r1 = await createPendingRefundReservation(db, {
      orderId: 'CFX-TEST-3',
      amount_paise: 100,
      reason: 'partial_1',
      initiated_by: 'admin_1',
      source: 'SUPER_ADMIN_PORTAL',
      idempotency_key: 'idem_ambig_1'
    });
    const r2 = await createPendingRefundReservation(db, {
      orderId: 'CFX-TEST-3',
      amount_paise: 100,
      reason: 'partial_2',
      initiated_by: 'admin_1',
      source: 'SUPER_ADMIN_PORTAL',
      idempotency_key: 'idem_ambig_2'
    });
    assert.notStrictEqual(r1.refund.id, r2.refund.id);

    let threwConflict = false;
    try {
      await reconcileAuthoritativeGatewayRefundOutcome(db, {
        orderId: 'CFX-TEST-3',
        razorpayRefundId: 'rfnd_ambig',
        razorpayPaymentId: 'pay_test_3',
        amount_paise: 100,
        currency: 'INR',
        refundId: null
      });
    } catch (err: any) {
      threwConflict = String(err?.message || '').includes('Ambiguous pending refund reservations');
    }
    assert.strictEqual(threwConflict, true, 'Ambiguous pending reservations must fail closed with ConflictError');
    assert.strictEqual(mockFs.readRaw('refunds', r1.refund.id).status, 'PENDING');
    assert.strictEqual(mockFs.readRaw('refunds', r2.refund.id).status, 'PENDING');
    console.log('PASS: Test 3 - Ambiguous PENDING reservations fail closed');
  }

  // -------------------------------------------------------------------------
  // Test 4: Normal webhook flow with receipt present
  // -------------------------------------------------------------------------
  {
    resetEnv();
    seedPaidOrder('CFX-TEST-4', 'pay_test_4');
    const reservation = await createPendingRefundReservation(db, {
      orderId: 'CFX-TEST-4',
      amount_paise: 100,
      reason: 'normal_flow',
      initiated_by: 'admin_1',
      source: 'SUPER_ADMIN_PORTAL',
      idempotency_key: 'idem_test_4'
    });
    const wh = await invokeWebhook(
      {
        event: 'refund.processed',
        payload: {
          refund: {
            entity: {
              id: 'rfnd_normal_4',
              payment_id: 'pay_test_4',
              amount: 100,
              currency: 'INR',
              receipt: reservation.refund.id
            }
          }
        }
      },
      'evt_normal_4'
    );
    assert.strictEqual(wh.nextError, null);
    const orderAfter = mockFs.readRaw('orders', 'CFX-TEST-4');
    assert.strictEqual(orderAfter.pending_refund_amount_paise, 0);
    assert.strictEqual(orderAfter.total_refunded_amount_paise, 100);
    assert.strictEqual(orderAfter.refund_status, 'FULL');
    console.log('PASS: Test 4 - Normal webhook flow with receipt present');
  }

  console.log('\nALL PHASE H.7 WEBHOOK RACE RECONCILIATION TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('TEST SUITE FAILED:', err);
  process.exit(1);
});
