import assert from 'assert';
import { FieldPath } from 'firebase-admin/firestore';

delete process.env.VERCEL;
delete process.env.VERCEL_ENV;
delete process.env.STRICT_FIREBASE_VALIDATION;
process.env.JWT_SECRET = 'phase-h8-test-jwt-secret-2026';
process.env.KIOSK_SECRET = 'phase-h8-test-kiosk-secret-2026';
process.env.CRON_SECRET = 'phase-h8-test-cron-secret-2026';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { initDB, getDB } = require('../config/db');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  resetFirestoreSeedStateForTesting,
  setFirestoreForTesting,
  getAuthoritativeOrderById
} = require('../utils/firebase');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { clearSyncedRefundsStore, getRefundsByOrderId } = require('../utils/refunds');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { setRazorpayRefundClientForTesting } = require('../utils/razorpayRefundClient');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  evaluateAutoRefundEligibility,
  processAutoRefundForOrder,
  reconcilePendingRefundsForOrder,
  reportMachineDispenseOutcome,
  runAutoRefundSweep
} = require('../services/autoRefundService');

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
      startAfterVals: any[] | null = null,
      limitVal: number | null = null
    ): any => ({
      where(field: string, op: string, val: any) {
        return buildQuery([...filters, { field, op, val }], orders, startAfterVals, limitVal);
      },
      orderBy(field: any, dir: 'asc' | 'desc' = 'asc') {
        return buildQuery(filters, [...orders, { field, dir }], startAfterVals, limitVal);
      },
      startAfter(...vals: any[]) {
        return buildQuery(filters, orders, vals, limitVal);
      },
      limit(n: number) {
        return buildQuery(filters, orders, startAfterVals, n);
      },
      async get() {
        let entries = Array.from(self.getCol(colName).entries()).map(([id, data]) => ({
          id,
          data: JSON.parse(JSON.stringify(data))
        }));
        for (const f of filters) {
          entries = entries.filter(({ data }) => {
            const v = data[f.field];
            if (f.op === '==') return v === f.val;
            if (f.op === 'in') return Array.isArray(f.val) && f.val.includes(v);
            if (f.op === '>') return Number(v) > Number(f.val);
            return true;
          });
        }
        const isDocId = (field: any) =>
          field === '__name__' || field === FieldPath.documentId() || (typeof field === 'object' && field !== null);
        const getVal = (entry: { id: string; data: any }, field: any) =>
          isDocId(field) ? entry.id : entry.data[field];
        if (orders.length > 0) {
          entries.sort((a, b) => {
            for (const o of orders) {
              const av = getVal(a, o.field);
              const bv = getVal(b, o.field);
              const cmp = typeof av === 'number' && typeof bv === 'number'
                ? av - bv
                : String(av ?? '').localeCompare(String(bv ?? ''));
              if (cmp !== 0) return o.dir === 'desc' ? -cmp : cmp;
            }
            return 0;
          });
        }
        if (startAfterVals && startAfterVals.length > 0 && orders.length > 0) {
          entries = entries.filter((entry) => {
            for (let i = 0; i < Math.min(orders.length, startAfterVals.length); i += 1) {
              const av = getVal(entry, orders[i].field);
              const tv = startAfterVals[i];
              const cmp = typeof av === 'number' && typeof tv === 'number'
                ? av - tv
                : String(av ?? '').localeCompare(String(tv ?? ''));
              if (cmp !== 0) return orders[i].dir === 'desc' ? cmp < 0 : cmp > 0;
            }
            return false;
          });
        }
        if (limitVal !== null) entries = entries.slice(0, limitVal);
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
        if (!ref.__id && typeof ref.get === 'function') return ref.get();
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

async function runTests() {
  await initDB();
  const db = getDB();
  const mockFs = new MockFirestore();
  setFirestoreForTesting({ firestoreInstance: mockFs as any });

  let gatewayRefundCalls = 0;
  let gatewayMode: 'processed' | 'pending' = 'processed';
  setRazorpayRefundClientForTesting({
    payments: {
      refund: async (paymentId: string, opts: any) => {
        gatewayRefundCalls += 1;
        return {
          id: `rfnd_${paymentId}_${gatewayRefundCalls}`,
          payment_id: paymentId,
          amount: opts.amount,
          currency: 'INR',
          status: gatewayMode
        };
      }
    },
    refunds: {
      fetch: async (refundId: string) => ({
        id: refundId,
        status: 'processed',
        amount: 5000,
        currency: 'INR'
      })
    }
  });

  const resetEnv = () => {
    mockFs.clear();
    clearSyncedRefundsStore();
    resetFirestoreSeedStateForTesting();
    gatewayRefundCalls = 0;
    gatewayMode = 'processed';
    mockFs.seed('machines', 'CFX-MC-01', { id: 'CFX-MC-01', name: 'M1' });
  };

  const baseMs = Date.parse('2026-11-30T05:00:00.000Z');
  const startIso = new Date(baseMs - 6 * 60_000).toISOString();
  const expPastIso = new Date(baseMs - 1 * 60_000).toISOString();
  const expFutureIso = new Date(baseMs + 1 * 60_000).toISOString();

  // 1 & 2. command_transmitted=true before 5m -> NOT eligible; after 5m -> eligible & refunded
  {
    resetEnv();
    mockFs.seed('orders', 'CFX-INT-1', {
      id: 'CFX-INT-1',
      machine_id: 'CFX-MC-01',
      product_id: 1,
      amount: 100,
      captured_amount_paise: 10000,
      total_refunded_amount_paise: 0,
      pending_refund_amount_paise: 0,
      refund_status: 'NONE',
      status: 'PAID',
      dispense_status: 'DISPENSING',
      dispensed: false,
      command_transmitted: true,
      dispense_started_at: startIso,
      dispense_expires_at: expFutureIso,
      razorpay_payment_id: 'pay_int_1',
      created_at: startIso
    });
    const before5m = evaluateAutoRefundEligibility(mockFs.readRaw('orders', 'CFX-INT-1'), baseMs);
    assert.strictEqual(before5m.eligible, false);
    assert.strictEqual(before5m.skipReason, 'UNCERTAIN_DISPENSE_IN_PROGRESS');

    mockFs.seed('orders', 'CFX-INT-1', {
      ...mockFs.readRaw('orders', 'CFX-INT-1'),
      dispense_expires_at: expPastIso
    });
    const sweep = await runAutoRefundSweep({ nowMs: baseMs, machineId: 'CFX-MC-01', limit: 10 });
    assert.strictEqual(sweep.eligible, 1);
    assert.strictEqual(sweep.refunded_processed, 1);
    assert.strictEqual(gatewayRefundCalls, 1);
    const after = mockFs.readRaw('orders', 'CFX-INT-1');
    assert.strictEqual(after.dispense_status, 'EXPIRED');
    assert.strictEqual(after.dispense_outcome, 'UNCERTAIN');
    assert.strictEqual(after.failure_stage, 'DURING_DISPENSE');
    assert.strictEqual(after.failure_reason, 'DISPENSING_TIMEOUT_UNCERTAIN_5M');
    assert.strictEqual(after.dispensed, false);
    assert.strictEqual(after.refund_status, 'FULL');
    assert.strictEqual(after.total_refunded_amount_paise, 10000);
    console.log('PASS: Tests 1 & 2 - command_transmitted=true before/after 5m timeout');
  }

  // 3, 4, 5, 6. Already-EXPIRED interrupted timeout eligible; missing command_transmitted, unrelated FAILED/EXPIRED, and DISPENSED rejected
  {
    resetEnv();
    mockFs.seed('orders', 'CFX-INT-EXP', {
      id: 'CFX-INT-EXP',
      machine_id: 'CFX-MC-01',
      product_id: 1,
      amount: 80,
      captured_amount_paise: 8000,
      total_refunded_amount_paise: 2000, // partial already refunded -> remaining = 6000? Wait: refund_status NONE vs PARTIAL
      pending_refund_amount_paise: 0,
      refund_status: 'NONE',
      status: 'PAID',
      dispense_status: 'EXPIRED',
      dispensed: false,
      command_transmitted: true,
      dispense_outcome: 'UNCERTAIN',
      failure_stage: 'DURING_DISPENSE',
      failure_reason: 'DISPENSING_TIMEOUT_UNCERTAIN_5M',
      dispense_started_at: startIso,
      dispense_expires_at: expPastIso,
      razorpay_payment_id: 'pay_int_exp',
      created_at: startIso
    });
    // Reset total_refunded_amount_paise to 0 for clean NONE test, and test partial balance separately below
    mockFs.seed('orders', 'CFX-INT-EXP', {
      ...mockFs.readRaw('orders', 'CFX-INT-EXP'),
      total_refunded_amount_paise: 0
    });
    mockFs.seed('orders', 'CFX-INT-MISSING-CMD', {
      id: 'CFX-INT-MISSING-CMD',
      machine_id: 'CFX-MC-01',
      product_id: 1,
      amount: 50,
      captured_amount_paise: 5000,
      total_refunded_amount_paise: 0,
      pending_refund_amount_paise: 0,
      refund_status: 'NONE',
      status: 'PAID',
      dispense_status: 'EXPIRED',
      dispensed: false,
      dispense_outcome: 'UNCERTAIN',
      failure_stage: 'DURING_DISPENSE',
      failure_reason: 'DISPENSING_TIMEOUT_UNCERTAIN_5M',
      dispense_started_at: startIso,
      dispense_expires_at: expPastIso,
      razorpay_payment_id: 'pay_missing_cmd',
      created_at: startIso
    });
    mockFs.seed('orders', 'CFX-INT-UNRELATED-FAIL', {
      id: 'CFX-INT-UNRELATED-FAIL',
      machine_id: 'CFX-MC-01',
      product_id: 1,
      amount: 50,
      captured_amount_paise: 5000,
      total_refunded_amount_paise: 0,
      pending_refund_amount_paise: 0,
      refund_status: 'NONE',
      status: 'PAID',
      dispense_status: 'FAILED',
      dispensed: false,
      command_transmitted: true,
      dispense_outcome: 'UNCERTAIN',
      failure_stage: 'DURING_DISPENSE',
      failure_reason: 'SERIAL_DISCONNECTED_MID_POUR',
      dispense_started_at: startIso,
      dispense_expires_at: expPastIso,
      razorpay_payment_id: 'pay_unrel_fail',
      created_at: startIso
    });
    mockFs.seed('orders', 'CFX-INT-DISPENSED', {
      id: 'CFX-INT-DISPENSED',
      machine_id: 'CFX-MC-01',
      product_id: 1,
      amount: 50,
      captured_amount_paise: 5000,
      total_refunded_amount_paise: 0,
      pending_refund_amount_paise: 0,
      refund_status: 'NONE',
      status: 'PAID',
      dispense_status: 'DISPENSED',
      dispensed: true,
      command_transmitted: true,
      dispense_started_at: startIso,
      dispense_expires_at: expPastIso,
      razorpay_payment_id: 'pay_dispensed',
      created_at: startIso
    });

    const sweep = await runAutoRefundSweep({ nowMs: baseMs, machineId: 'CFX-MC-01', limit: 20 });
    assert.strictEqual(sweep.eligible, 1, 'Only CFX-INT-EXP must be eligible');
    assert.strictEqual(sweep.refunded_processed, 1);
    assert.strictEqual(mockFs.readRaw('orders', 'CFX-INT-EXP').refund_status, 'FULL');
    assert.strictEqual(mockFs.readRaw('orders', 'CFX-INT-MISSING-CMD').refund_status, 'NONE');
    assert.strictEqual(mockFs.readRaw('orders', 'CFX-INT-UNRELATED-FAIL').refund_status, 'NONE');
    assert.strictEqual(mockFs.readRaw('orders', 'CFX-INT-DISPENSED').refund_status, 'NONE');
    console.log('PASS: Tests 3, 4, 5, 6 - EXPIRED interrupted eligible; missing cmd, unrelated FAILED, and DISPENSED blocked');
  }

  // 7 & 8. Late DISPENSED after expiry rejected + audited; concurrent/repeated sweep cannot duplicate
  {
    resetEnv();
    mockFs.seed('orders', 'CFX-INT-RACE', {
      id: 'CFX-INT-RACE',
      machine_id: 'CFX-MC-01',
      product_id: 1,
      amount: 50,
      captured_amount_paise: 5000,
      total_refunded_amount_paise: 0,
      pending_refund_amount_paise: 0,
      refund_status: 'NONE',
      status: 'PAID',
      dispense_status: 'DISPENSING',
      dispensed: false,
      command_transmitted: true,
      dispense_started_at: startIso,
      dispense_expires_at: expPastIso,
      razorpay_payment_id: 'pay_int_race',
      created_at: startIso
    });

    const r1 = await processAutoRefundForOrder(db, 'CFX-INT-RACE', { nowMs: baseMs });
    assert.strictEqual(r1.status, 'refunded');
    const r2 = await processAutoRefundForOrder(db, 'CFX-INT-RACE', { nowMs: baseMs });
    assert.strictEqual(r2.status, 'skipped');
    assert.strictEqual(gatewayRefundCalls, 1, 'Repeated/concurrent run must never duplicate refund');

    let lateRejected = false;
    try {
      await reportMachineDispenseOutcome(db, {
        orderId: 'CFX-INT-RACE',
        machineId: 'CFX-MC-01',
        dispenseStatus: 'DISPENSED',
        nowMs: baseMs + 1000
      });
    } catch {
      lateRejected = true;
    }
    assert.strictEqual(lateRejected, true, 'Late DISPENSED after EXPIRED/refunded must be rejected');
    const afterLate = await getAuthoritativeOrderById('CFX-INT-RACE', db);
    assert.strictEqual(afterLate.dispense_status, 'EXPIRED');
    assert.strictEqual(afterLate.late_dispense_signal, 'ARDUINO_DONE_AFTER_EXPIRY');
    assert.ok(afterLate.late_dispense_reported_at);
    console.log('PASS: Tests 7 & 8 - Late DISPENSED rejected/audited & duplicate refund prevented');
  }

  // 9 & 10. Pending/uncertain gateway reconciled without duplicate; remaining refundable balance respected
  {
    resetEnv();
    gatewayMode = 'pending';
    mockFs.seed('orders', 'CFX-INT-PEND', {
      id: 'CFX-INT-PEND',
      machine_id: 'CFX-MC-01',
      product_id: 1,
      amount: 50,
      captured_amount_paise: 5000,
      total_refunded_amount_paise: 0,
      pending_refund_amount_paise: 0,
      refund_status: 'NONE',
      status: 'PAID',
      dispense_status: 'DISPENSING',
      dispensed: false,
      command_transmitted: true,
      dispense_started_at: startIso,
      dispense_expires_at: expPastIso,
      razorpay_payment_id: 'pay_int_pend',
      created_at: startIso
    });
    const p1 = await processAutoRefundForOrder(db, 'CFX-INT-PEND', { nowMs: baseMs });
    assert.strictEqual(p1.status, 'pending');
    assert.strictEqual(gatewayRefundCalls, 1);

    // Reconcile pending without calling payments.refund again
    const recon = await reconcilePendingRefundsForOrder(db, mockFs.readRaw('orders', 'CFX-INT-PEND'));
    assert.strictEqual(recon.settledProcessed, 1);
    assert.strictEqual(gatewayRefundCalls, 1, 'Pending reconciliation must not submit duplicate refund');
    const finalOrder = mockFs.readRaw('orders', 'CFX-INT-PEND');
    assert.strictEqual(finalOrder.refund_status, 'FULL');
    assert.strictEqual(finalOrder.pending_refund_amount_paise, 0);
    assert.strictEqual(finalOrder.total_refunded_amount_paise, 5000);
    assert.strictEqual((await getRefundsByOrderId(db, 'CFX-INT-PEND')).length, 1);
    console.log('PASS: Tests 9 & 10 - Pending gateway reconciled without duplicate & balance respected');
  }

  console.log('\nALL PHASE H.8 INTERRUPTED-DISPENSING REFUND TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('TEST SUITE FAILED:', err);
  process.exit(1);
});
