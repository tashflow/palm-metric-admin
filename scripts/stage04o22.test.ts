import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildOrderRestorationMenuPatch,
  computeStockRestorationPlan,
} from '../src/lib/authoritativePricing';
import {
  CreateOrderRequestAdapter,
  OrderWorkflowError,
  cancelOfficialOrder,
  createCustomerOrderRequest,
  deriveDeterministicRequestId,
  normalizeOrderRequest,
  OrderRequestStore,
} from '../src/lib/orderRequests';
import {
  DEFAULT_COFFEE_OPTIONS,
  InventoryReconciliationRecord,
  MenuItem,
  Order,
  OrderAuditEntry,
  OrderRequestAuditEntry,
  ProductCustomization,
} from '../src/types';

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

class Stage04O22TransactionalMockStore implements OrderRequestStore {
  requests = new Map<string, Record<string, unknown>>();
  orders = new Map<string, Record<string, unknown>>();
  orderNumbers = new Map<string, Record<string, unknown>>();
  menu = new Map<string, Record<string, unknown>>();
  customizations = new Map<string, ProductCustomization>();
  auditLogs = new Map<string, Record<string, unknown>[]>();
  orderAuditLogs = new Map<string, OrderAuditEntry[]>();
  reconciliations = new Map<string, InventoryReconciliationRecord>();
  private txChain: Promise<unknown> = Promise.resolve();

  seedMenuDoc(id: string, raw: Record<string, unknown>) {
    this.menu.set(id, structuredClone(raw));
  }

  seedOrder(id: string, raw: Record<string, unknown>) {
    this.orders.set(id, structuredClone({ id, ...raw }));
  }

  seedReconciliation(orderId: string, rec: InventoryReconciliationRecord) {
    this.reconciliations.set(orderId, structuredClone(rec));
  }

  async runTransaction<T>(fn: (tx: Parameters<OrderRequestStore['runTransaction']>[0] extends (tx: infer U) => unknown ? U : never) => Promise<T>): Promise<T> {
    // Serialize transactions so concurrent Promise.all calls execute with true Firestore snapshot/commit isolation
    const run = this.txChain.then(async () => {
      const stagedRequests = new Map(this.requests);
      const stagedOrders = new Map(this.orders);
      const stagedOrderNumbers = new Map(this.orderNumbers);
      const stagedMenu = new Map(this.menu);
      const stagedReconciliations = new Map(this.reconciliations);
      const stagedOrderAuditLogs = new Map<string, OrderAuditEntry[]>(
        Array.from(this.orderAuditLogs.entries()).map(([k, v]) => [k, [...v]])
      );

      let wrote = false;
      const assertReadsBeforeWrites = () => {
        if (wrote) {
          throw new Error('Firestore transactions require all reads to be executed before all writes.');
        }
      };

      const tx = {
        getOrderRequest: async (id: string) => {
          assertReadsBeforeWrites();
          const raw = stagedRequests.get(id);
          return raw ? normalizeOrderRequest(id, structuredClone(raw)) : null;
        },
        getOrder: async (id: string) => {
          assertReadsBeforeWrites();
          const raw = stagedOrders.get(id);
          return raw ? (structuredClone(raw) as unknown as Order) : null;
        },
        getOrderNumberClaim: async (num: string) => {
          assertReadsBeforeWrites();
          const raw = stagedOrderNumbers.get(num);
          return raw ? (structuredClone(raw) as { orderNumber: string; orderId: string; requestId: string; customerUid: string }) : null;
        },
        getMenuItems: async (itemIds: string[]) => {
          assertReadsBeforeWrites();
          const result = new Map<string, MenuItem>();
          for (const id of itemIds) {
            const raw = stagedMenu.get(id);
            if (raw) {
              result.set(id, { id, ...(structuredClone(raw) as Omit<MenuItem, 'id'>) });
            }
          }
          return result;
        },
        getInventoryReconciliation: async (orderId: string) => {
          assertReadsBeforeWrites();
          const raw = stagedReconciliations.get(orderId);
          return raw ? structuredClone(raw) : null;
        },
        getCatalogContext: async () => {
          assertReadsBeforeWrites();
          const menuById = new Map<string, MenuItem>();
          for (const [id, raw] of stagedMenu.entries()) {
            menuById.set(id, { id, ...(structuredClone(raw) as Omit<MenuItem, 'id'>) });
          }
          return {
            menuById,
            customizationsByProductId: this.customizations,
            categories: [],
            coffeeOptions: DEFAULT_COFFEE_OPTIONS,
            pricingConfig: null,
          };
        },
        updateOrderRequest: (id: string, patch: Record<string, unknown>) => {
          wrote = true;
          const cur = stagedRequests.get(id) || {};
          stagedRequests.set(id, { ...cur, ...patch });
        },
        updateMenuDoc: (id: string, patch: Record<string, unknown>) => {
          wrote = true;
          const cur = stagedMenu.get(id);
          if (cur) {
            stagedMenu.set(id, { ...cur, ...patch });
          }
        },
        setOrder: (id: string, data: Record<string, unknown>) => {
          wrote = true;
          stagedOrders.set(id, { id, ...data });
        },
        updateOrder: (id: string, patch: Record<string, unknown>) => {
          wrote = true;
          const cur = stagedOrders.get(id);
          if (!cur) throw new Error(`Missing order "${id}"`);
          stagedOrders.set(id, { ...cur, ...patch });
        },
        setOrderNumberClaim: (num: string, claim: Record<string, unknown>) => {
          wrote = true;
          stagedOrderNumbers.set(num, claim);
        },
        setInventoryReconciliation: (orderId: string, record: Record<string, unknown>) => {
          wrote = true;
          stagedReconciliations.set(orderId, structuredClone(record) as unknown as InventoryReconciliationRecord);
        },
        addOrderAuditLog: (orderId: string, entry: OrderAuditEntry) => {
          wrote = true;
          const list = stagedOrderAuditLogs.get(orderId) || [];
          list.push(structuredClone(entry));
          stagedOrderAuditLogs.set(orderId, list);
        },
        addAuditLog: (id: string, entry: OrderRequestAuditEntry) => {
          wrote = true;
          const list = this.auditLogs.get(id) || [];
          list.push(entry as unknown as Record<string, unknown>);
          this.auditLogs.set(id, list);
        },
        serverTimestamp: () => 'SERVER_TIMESTAMP',
        nowIso: () => '2026-12-17T15:00:00.000Z',
      };

      const output = await fn(tx);
      this.requests = stagedRequests;
      this.orders = stagedOrders;
      this.orderNumbers = stagedOrderNumbers;
      this.menu = stagedMenu;
      this.reconciliations = stagedReconciliations;
      this.orderAuditLogs = stagedOrderAuditLogs;
      return output;
    });

    this.txChain = run.catch(() => {});
    return run;
  }
}

const ADMIN_ACTOR = { uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2', email: 'tashflow26@gmail.com' };

function makeStockedMenu(id: string, name: string, stockQuantity: number, inStock = true) {
  return {
    name,
    nameAr: name,
    category: 'Espresso',
    price: 16,
    description: 'Signature coffee',
    inStock,
    stockQuantity,
    stockCount: stockQuantity,
    imageUrl: '',
    storagePath: '',
  };
}

test('01. computeStockRestorationPlan aggregates duplicate itemIds and isolates missing/invalid stock items', () => {
  const menuById = new Map<string, MenuItem>([
    ['espresso-latte', { id: 'espresso-latte', ...makeStockedMenu('espresso-latte', 'Latte', 5, false) }],
    ['v60-classic', { id: 'v60-classic', name: 'V60', category: 'V60', price: 18, description: '', inStock: true, imageUrl: '', storagePath: '' }],
    ['bad-stock', { id: 'bad-stock', ...makeStockedMenu('bad-stock', 'Bad', -2, false) }],
  ]);

  const plan = computeStockRestorationPlan(
    [
      { itemId: 'espresso-latte', name: 'Latte', quantity: 2, price: 16 },
      { itemId: 'espresso-latte', name: 'Latte (Large)', quantity: 3, price: 19 },
      { itemId: 'v60-classic', name: 'V60', quantity: 1, price: 18 },
      { itemId: 'deleted-item', name: 'Seasonal', quantity: 4, price: 22 },
      { itemId: 'bad-stock', name: 'Bad', quantity: 1, price: 10 },
    ],
    menuById
  );

  assert.equal(plan.allResolved, false);
  assert.equal(plan.reconciliationStatus, 'inventory_reconciliation_pending');
  assert.deepEqual(plan.unresolvedItemIds, ['deleted-item', 'bad-stock']);
  assert.equal(plan.items.length, 4);

  const latte = plan.items.find((i) => i.itemId === 'espresso-latte');
  assert.equal(latte?.requestedQuantity, 5);
  assert.equal(latte?.resolutionState, 'restored');
  assert.equal(latte?.restored, true);
  assert.equal(latte?.previousStock, 5);
  assert.equal(latte?.restoredStock, 10);

  const unmanaged = plan.items.find((i) => i.itemId === 'v60-classic');
  assert.equal(unmanaged?.resolutionState, 'unmanaged_catalog_item');
  assert.equal(unmanaged?.restored, true);

  const missing = plan.items.find((i) => i.itemId === 'deleted-item');
  assert.equal(missing?.resolutionState, 'missing_menu_doc');
  assert.equal(missing?.restored, false);

  const bad = plan.items.find((i) => i.itemId === 'bad-stock');
  assert.equal(bad?.resolutionState, 'invalid_stock_state');
  assert.equal(bad?.restored, false);

  // Manual out-of-stock flag must remain false when restoring quantity
  const patch = buildOrderRestorationMenuPatch({ plan: latte!, updatedAt: 'TS' });
  assert.ok(patch);
  assert.equal(patch.stockQuantity, 10);
  assert.equal(patch.stockCount, 10);
  assert.equal('inStock' in patch, false);
});

test('02. cancelOfficialOrder atomically restores stock once, writes reconciliation + audit log, and preserves transaction reads-before-writes', async () => {
  const store = new Stage04O22TransactionalMockStore();
  store.seedMenuDoc('espresso-latte', makeStockedMenu('espresso-latte', 'Latte', 4, true));
  store.seedMenuDoc('v60-pour', {
    name: 'V60',
    category: 'V60',
    price: 20,
    description: 'Single origin',
    inStock: true,
    imageUrl: '',
    storagePath: '',
  });
  store.seedOrder('ord_req_cancel_ok', {
    orderNumber: 'PM-202201',
    customerUid: 'cust_1',
    customerName: 'Noura',
    customerContact: '0501234567',
    status: 'Preparing',
    totalBill: 52,
    items: [
      { itemId: 'espresso-latte', name: 'Latte', quantity: 2, price: 16 },
      { itemId: 'espresso-latte', name: 'Latte Iced', quantity: 1, price: 16 },
      { itemId: 'v60-pour', name: 'V60', quantity: 1, price: 20 },
    ],
  });

  const res = await cancelOfficialOrder({
    store,
    orderId: 'ord_req_cancel_ok',
    actor: ADMIN_ACTOR,
    reason: 'Customer requested cancellation',
  });

  assert.equal(res.reconciliation.status, 'reconciliation_completed');
  assert.equal(res.order.stockRestored, true);
  assert.equal(res.order.reconciliationStatus, 'reconciliation_completed');
  assert.deepEqual(res.unresolvedItemIds, []);
  assert.equal(store.menu.get('espresso-latte')?.stockQuantity, 7);
  assert.equal(store.menu.get('espresso-latte')?.stockCount, 7);
  assert.equal('stockQuantity' in (store.menu.get('v60-pour') || {}), false);

  const ord = store.orders.get('ord_req_cancel_ok');
  assert.equal(ord?.status, 'Cancelled');
  assert.equal(ord?.cancelledBy, ADMIN_ACTOR.uid);
  assert.equal(ord?.stockRestored, true);
  assert.equal(ord?.reconciliationStatus, 'reconciliation_completed');

  const rec = store.reconciliations.get('ord_req_cancel_ok');
  assert.ok(rec);
  assert.equal(rec?.status, 'reconciliation_completed');
  assert.equal(rec?.items.length, 2);

  const logs = store.orderAuditLogs.get('ord_req_cancel_ok') || [];
  assert.equal(logs.length, 1);
  assert.equal(logs[0].action, 'order_cancelled');
  assert.equal(logs[0].fromStatus, 'Preparing');
  assert.equal(logs[0].toStatus, 'Cancelled');
  assert.equal(logs[0].stockRestored, true);
});

test('03. cancelOfficialOrder keeps missing /menu items explicitly pending reconciliation without masking partial failure', async () => {
  const store = new Stage04O22TransactionalMockStore();
  store.seedMenuDoc('espresso-latte', makeStockedMenu('espresso-latte', 'Latte', 3, true));
  store.seedOrder('ord_req_missing_item', {
    orderNumber: 'PM-202202',
    customerUid: 'cust_2',
    customerName: 'Tariq',
    customerContact: 'Table 4',
    status: 'Pending',
    totalBill: 44,
    items: [
      { itemId: 'espresso-latte', name: 'Latte', quantity: 2, price: 16 },
      { itemId: 'deleted-seasonal', name: 'Seasonal', quantity: 1, price: 12 },
    ],
  });

  const res = await cancelOfficialOrder({
    store,
    orderId: 'ord_req_missing_item',
    actor: ADMIN_ACTOR,
  });

  assert.equal(res.order.stockRestored, false);
  assert.equal(res.order.reconciliationStatus, 'inventory_reconciliation_pending');
  assert.equal(res.reconciliation.status, 'inventory_reconciliation_pending');
  assert.deepEqual(res.unresolvedItemIds, ['deleted-seasonal']);

  // Present item still restored cleanly; missing item stays restored: false
  assert.equal(store.menu.get('espresso-latte')?.stockQuantity, 5);
  const ord = store.orders.get('ord_req_missing_item');
  assert.equal(ord?.status, 'Cancelled');
  assert.equal(ord?.stockRestored, false);
  assert.equal(ord?.reconciliationStatus, 'inventory_reconciliation_pending');

  const rec = store.reconciliations.get('ord_req_missing_item');
  assert.equal(rec?.status, 'inventory_reconciliation_pending');
  assert.equal(rec?.items.find((i) => i.itemId === 'deleted-seasonal')?.restored, false);
  assert.equal(rec?.items.find((i) => i.itemId === 'deleted-seasonal')?.resolutionState, 'missing_menu_doc');
});

test('04. cancelOfficialOrder blocks Completed orders, sequential duplicates, and concurrent double-restoration', async () => {
  const store = new Stage04O22TransactionalMockStore();
  store.seedMenuDoc('espresso-latte', makeStockedMenu('espresso-latte', 'Latte', 10, true));
  store.seedOrder('ord_completed', {
    orderNumber: 'PM-202203',
    customerUid: 'cust_3',
    customerName: 'Amina',
    customerContact: '0502223333',
    status: 'Completed',
    totalBill: 16,
    items: [{ itemId: 'espresso-latte', name: 'Latte', quantity: 1, price: 16 }],
  });
  store.seedOrder('ord_concurrent', {
    orderNumber: 'PM-202204',
    customerUid: 'cust_4',
    customerName: 'Faisal',
    customerContact: '0504445555',
    status: 'Ready',
    totalBill: 32,
    items: [{ itemId: 'espresso-latte', name: 'Latte', quantity: 2, price: 16 }],
  });

  await assert.rejects(
    () =>
      cancelOfficialOrder({
        store,
        orderId: 'ord_completed',
        actor: ADMIN_ACTOR,
      }),
    (err) => err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );
  assert.equal(store.menu.get('espresso-latte')?.stockQuantity, 10);

  // Two concurrent cancellations: exactly one commits, second fails ALREADY_CANCELLED, stock restored ONCE (+2 -> 12)
  const settled = await Promise.allSettled([
    cancelOfficialOrder({ store, orderId: 'ord_concurrent', actor: ADMIN_ACTOR }),
    cancelOfficialOrder({ store, orderId: 'ord_concurrent', actor: ADMIN_ACTOR }),
  ]);

  const fulfilled = settled.filter((r) => r.status === 'fulfilled');
  const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reason instanceof OrderWorkflowError);
  assert.equal((rejected[0].reason as OrderWorkflowError).code, 'ALREADY_CANCELLED');
  assert.equal(store.menu.get('espresso-latte')?.stockQuantity, 12);

  // Sequential retry also rejects cleanly without touching stock
  await assert.rejects(
    () => cancelOfficialOrder({ store, orderId: 'ord_concurrent', actor: ADMIN_ACTOR }),
    (err) => err instanceof OrderWorkflowError && err.code === 'ALREADY_CANCELLED'
  );
  assert.equal(store.menu.get('espresso-latte')?.stockQuantity, 12);
});

test('05. createCustomerOrderRequest enforces deterministic UID+key idempotency, identical replay, payload mismatch rejection, and cross-user conflict', async () => {
  const docs = new Map<string, Record<string, unknown>>();
  const createAttempts: string[] = [];

  const makeAdapter = (callerUid: string): CreateOrderRequestAdapter => ({
    async createDoc(requestId, data) {
      createAttempts.push(`${callerUid}:${requestId}`);
      if (docs.has(requestId)) {
        const err = new Error('Missing or insufficient permissions.');
        (err as { code?: string }).code = 'permission-denied';
        throw err;
      }
      docs.set(requestId, structuredClone(data));
    },
    async getDocData(requestId) {
      const doc = docs.get(requestId);
      if (!doc) return null;
      if (doc.customerUid !== callerUid) {
        const err = new Error('Missing or insufficient permissions.');
        (err as { code?: string }).code = 'permission-denied';
        throw err;
      }
      return structuredClone(doc);
    },
    allocateRandomId() {
      return `rand_${docs.size + 1}`;
    },
  });

  const baseInput = {
    customerUid: 'cust_alpha',
    customerName: 'Salma',
    customerContact: '0551112222',
    items: [{ itemId: 'espresso-latte', name: 'Latte', quantity: 2, submittedUnitPrice: 16 }],
    notes: 'No sugar',
    clientEstimatedTotal: 32,
    lang: 'en' as const,
    idempotencyKey: 'checkout-uuid-1234',
  };

  const first = await createCustomerOrderRequest(
    {} as never,
    { ...baseInput, adapter: makeAdapter('cust_alpha') }
  );
  assert.equal(first.idempotentReplay, false);
  assert.equal(first.requestId, deriveDeterministicRequestId('cust_alpha', 'checkout-uuid-1234'));
  assert.match(first.requestReference, /^REQ-\d{6}$/);
  assert.equal(docs.size, 1);

  // Identical retry returns original request without overwriting
  const replay = await createCustomerOrderRequest(
    {} as never,
    { ...baseInput, adapter: makeAdapter('cust_alpha') }
  );
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.requestId, first.requestId);
  assert.equal(replay.requestReference, first.requestReference);
  assert.equal(docs.size, 1);

  // Different payload under same idempotencyKey rejects cleanly
  await assert.rejects(
    () =>
      createCustomerOrderRequest({} as never, {
        ...baseInput,
        items: [{ itemId: 'espresso-latte', name: 'Latte', quantity: 3, submittedUnitPrice: 16 }],
        clientEstimatedTotal: 48,
        adapter: makeAdapter('cust_alpha'),
      }),
    (err) => err instanceof OrderWorkflowError && err.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH'
  );

  // Cross-customer forced collision rejects cleanly with REQUEST_ID_CONFLICT
  await assert.rejects(
    () =>
      createCustomerOrderRequest({} as never, {
        ...baseInput,
        customerUid: 'cust_attacker',
        requestId: first.requestId,
        adapter: makeAdapter('cust_attacker'),
      }),
    (err) => err instanceof OrderWorkflowError && err.code === 'REQUEST_ID_CONFLICT'
  );

  // Storefront preview wires checkoutIdempotencyKey
  const storefrontSrc = readWorkspaceFile('src/components/CustomerStorefrontPreview.tsx');
  assert.ok(storefrontSrc.includes('idempotencyKey: checkoutIdempotencyKey'));
});

test('06. Stage 04O.22 candidate Rules keep expression optimizations, security boundaries, immutable auditLogs, and atomic cancellation linkage', () => {
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');

  // Optimizations present
  assert.ok(rules.includes('function isDirectoryAdminDoc(d)'));
  assert.ok(rules.includes('function areValidAuditTrailUpdate(data, prev, docRequestId)'));
  assert.ok(!rules.includes('areValidAuditTrailEntries15_24'));
  assert.ok(!rules.includes('areValidSelectedCustomizations0_3'));
  assert.ok(!rules.includes('isValidSelectedByGroupMap0_7'));
  assert.ok(rules.includes("(!('idempotencyKey' in data) || (data.idempotencyKey is string && data.idempotencyKey.size() >= 1 && data.idempotencyKey.size() <= 128))"));
  assert.ok(rules.includes("(!('payloadHash' in data) || (data.payloadHash is string && data.payloadHash.size() >= 8 && data.payloadHash.size() <= 128))"));

  // Immutable order auditLogs + atomic cancellation reconciliation rules
  assert.ok(rules.includes('function isValidOrderCancellationFields(d)'));
  assert.ok(rules.includes('existsAfter(/databases/$(database)/documents/inventoryReconciliations/$(orderId))'));
  assert.ok(rules.includes('match /auditLogs/{logId}'));
  assert.ok(rules.includes('match /inventoryReconciliations/{orderId}'));
  assert.ok(rules.includes("getAfter(/databases/$(database)/documents/orders/$(orderId)).data.status == 'Cancelled'"));

  // Mandatory Customer restrictions preserved
  const ordersMatch = rules.match(/match \/orders\/\{orderId\} \{[\s\S]*?match \/auditLogs\/\{logId\}/)?.[0] || '';
  assert.ok(ordersMatch.includes('allow create: if resource == null\n        ? (isValidId(orderId) ? (isAdmin() ? isValidPromotedOrderCreate'));
  assert.ok(ordersMatch.includes('allow delete: if false;'));

  const orderNumbersMatch = rules.match(/match \/orderNumbers\/\{orderNumber\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(orderNumbersMatch.includes('allow get: if isValidId(orderNumber) ? isAdmin() : false;'));
  assert.ok(orderNumbersMatch.includes('allow create: if resource == null\n        ? (isValidId(orderNumber) ? (isAdmin() ? isValidOrderNumberClaim'));
  assert.ok(orderNumbersMatch.includes('allow update, delete: if false;'));

  const menuMatch = rules.match(/match \/menu\/\{itemId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(menuMatch.includes('allow create: if isValidId(itemId)\n        && isAdmin()'));
  assert.ok(menuMatch.includes('allow update: if isValidId(itemId)\n        && resource != null\n        && isAdmin()'));
  assert.ok(menuMatch.includes('isValidMenuStockUpdate(incoming(), existing())'));
  assert.ok(menuMatch.includes('allow delete: if isValidId(itemId) && isAdmin();'));

  // Production files untouched / no firebase.json
  assert.equal(fs.existsSync(path.resolve(process.cwd(), 'firebase.json')), false);
});
