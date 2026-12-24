import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { verifyAndPriceOrderRequest } from '../src/lib/authoritativePricing';
import {
  OrderWorkflowError,
  OrderRequestStore,
  OrderRequestTransactionContext,
  CreateOrderRequestAdapter,
  approveAndPromoteOrderRequest,
  cancelOfficialOrder,
  createCustomerOrderRequest,
  deriveDeterministicRequestId,
  normalizeOrderRequest,
  startOrderRequestReview,
  verifyOrderRequest,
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

class Stage04O23TransactionalMockStore implements OrderRequestStore {
  requests = new Map<string, Record<string, unknown>>();
  orders = new Map<string, Record<string, unknown>>();
  orderNumbers = new Map<string, Record<string, unknown>>();
  menu = new Map<string, Record<string, unknown>>();
  customizations = new Map<string, ProductCustomization>();
  auditLogs = new Map<string, OrderRequestAuditEntry[]>();
  orderAuditLogs = new Map<string, OrderAuditEntry[]>();
  reconciliations = new Map<string, InventoryReconciliationRecord>();
  private txChain: Promise<unknown> = Promise.resolve();

  seedMenuDoc(id: string, raw: Record<string, unknown>) {
    this.menu.set(id, structuredClone(raw));
  }

  seedOrderRequest(id: string, raw: Record<string, unknown>) {
    this.requests.set(id, structuredClone({ id, ...raw }));
  }

  seedOrder(id: string, raw: Record<string, unknown>) {
    this.orders.set(id, structuredClone({ id, ...raw }));
  }

  async runTransaction<T>(fn: (tx: OrderRequestTransactionContext) => Promise<T>): Promise<T> {
    const run = this.txChain.then(async () => {
      const stagedRequests = new Map(this.requests);
      const stagedOrders = new Map(this.orders);
      const stagedOrderNumbers = new Map(this.orderNumbers);
      const stagedMenu = new Map(this.menu);
      const stagedReconciliations = new Map(this.reconciliations);
      const stagedAuditLogs = new Map<string, OrderRequestAuditEntry[]>(
        Array.from(this.auditLogs.entries()).map(([k, v]) => [k, [...v]])
      );
      const stagedOrderAuditLogs = new Map<string, OrderAuditEntry[]>(
        Array.from(this.orderAuditLogs.entries()).map(([k, v]) => [k, [...v]])
      );

      let wrote = false;
      const assertReadsBeforeWrites = () => {
        if (wrote) {
          throw new Error('Firestore transactions require all reads before all writes.');
        }
      };

      const tx: OrderRequestTransactionContext = {
        getOrderRequest: async (id) => {
          assertReadsBeforeWrites();
          const raw = stagedRequests.get(id);
          return raw ? normalizeOrderRequest(id, structuredClone(raw)) : null;
        },
        getOrder: async (id) => {
          assertReadsBeforeWrites();
          const raw = stagedOrders.get(id);
          return raw ? (structuredClone(raw) as unknown as Order) : null;
        },
        getOrderNumberClaim: async (num) => {
          assertReadsBeforeWrites();
          const raw = stagedOrderNumbers.get(num);
          return raw ? structuredClone(raw) : null;
        },
        getMenuItems: async (itemIds) => {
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
        getInventoryReconciliation: async (orderId) => {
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
        updateOrderRequest: (id, patch) => {
          wrote = true;
          const cur = stagedRequests.get(id) || {};
          stagedRequests.set(id, { ...cur, ...patch });
        },
        updateMenuDoc: (id, patch) => {
          wrote = true;
          const cur = stagedMenu.get(id);
          if (cur) {
            stagedMenu.set(id, { ...cur, ...patch });
          }
        },
        setOrder: (id, data) => {
          wrote = true;
          stagedOrders.set(id, { id, ...data });
        },
        updateOrder: (id, patch) => {
          wrote = true;
          const cur = stagedOrders.get(id);
          if (!cur) throw new Error(`Missing order "${id}"`);
          stagedOrders.set(id, { ...cur, ...patch });
        },
        setOrderNumberClaim: (num, claim) => {
          wrote = true;
          stagedOrderNumbers.set(num, claim);
        },
        setInventoryReconciliation: (orderId, record) => {
          wrote = true;
          stagedReconciliations.set(orderId, structuredClone(record) as unknown as InventoryReconciliationRecord);
        },
        addOrderAuditLog: (orderId, entry) => {
          wrote = true;
          const list = stagedOrderAuditLogs.get(orderId) || [];
          list.push(structuredClone(entry));
          stagedOrderAuditLogs.set(orderId, list);
        },
        addAuditLog: (id, entry) => {
          wrote = true;
          const list = stagedAuditLogs.get(id) || [];
          list.push(structuredClone(entry));
          stagedAuditLogs.set(id, list);
        },
        serverTimestamp: () => 'SERVER_TIMESTAMP',
        nowIso: () => '2026-12-18T12:00:00.000Z',
      };

      const output = await fn(tx);
      this.requests = stagedRequests;
      this.orders = stagedOrders;
      this.orderNumbers = stagedOrderNumbers;
      this.menu = stagedMenu;
      this.reconciliations = stagedReconciliations;
      this.auditLogs = stagedAuditLogs;
      this.orderAuditLogs = stagedOrderAuditLogs;
      return output;
    });

    this.txChain = run.catch(() => {});
    return run;
  }
}

const ADMIN_ACTOR = { uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2', email: 'tashflow26@gmail.com' };

function makeStockedMenu(name: string, price: number, stockQuantity: number) {
  return {
    name,
    nameAr: name,
    category: 'Espresso',
    price,
    description: 'Specialty coffee',
    inStock: true,
    stockQuantity,
    stockCount: stockQuantity,
    imageUrl: '',
    storagePath: '',
  };
}

function makeProductCustomization(productId: string, enabled = true): ProductCustomization {
  return {
    productId,
    enabled,
    schemaVersion: 1,
    allowSpecialInstructions: true,
    updatedBy: ADMIN_ACTOR.uid,
    groups: [
      {
        id: 'milk',
        name: 'Milk Choice',
        nameAr: 'نوع الحليب',
        type: 'single',
        required: true,
        minSelections: 1,
        maxSelections: 1,
        displayOrder: 0,
        enabled: true,
        options: [
          {
            id: 'full-cream',
            name: 'Full Cream',
            nameAr: 'كامل الدسم',
            additionalPrice: 0,
            enabled: true,
            isDefault: true,
            displayOrder: 0,
          },
          {
            id: 'oat',
            name: 'Oat Milk',
            nameAr: 'حليب الشوفان',
            additionalPrice: 4,
            enabled: true,
            isDefault: false,
            displayOrder: 1,
          },
          {
            id: 'disabled-soy',
            name: 'Soy Milk',
            nameAr: 'حليب الصويا',
            additionalPrice: 3,
            enabled: false,
            isDefault: false,
            displayOrder: 2,
          },
        ],
      },
      {
        id: 'shots',
        name: 'Extra Shots',
        nameAr: 'جرعات إضافية',
        type: 'multiple',
        required: false,
        minSelections: 0,
        maxSelections: 2,
        displayOrder: 1,
        enabled: true,
        options: [
          {
            id: 'extra-shot',
            name: 'Single Shot',
            nameAr: 'إسبريسو إضافي',
            additionalPrice: 5,
            enabled: true,
            isDefault: false,
            displayOrder: 0,
          },
        ],
      },
    ],
  };
}

test('01. Concern A: authoritative pricing rejects invalid/disabled/malformed selectedByGroup options even when paired with valid selectedCustomizations', () => {
  const menuItem: MenuItem = { id: 'flat-white', ...makeStockedMenu('Flat White', 16, 20) };
  const catalog = {
    menuById: new Map<string, MenuItem>([['flat-white', menuItem]]),
    customizationsByProductId: new Map<string, ProductCustomization>([
      ['flat-white', makeProductCustomization('flat-white', true)],
    ]),
    categories: [],
    coffeeOptions: DEFAULT_COFFEE_OPTIONS,
    pricingConfig: null,
  };

  // Valid selectedCustomizations + smuggled invalid option in selectedByGroup -> MUST reject
  const smuggledRes = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'flat-white',
          name: 'Flat White',
          quantity: 1,
          selectedCustomizations: [
            {
              groupId: 'milk',
              groupName: 'Milk Choice',
              optionId: 'full-cream',
              optionName: 'Full Cream',
              additionalPrice: 0,
            },
          ],
          selectedByGroup: {
            milk: ['full-cream'],
            shots: ['unknown-option-id'],
          },
        },
      ],
    },
    catalog
  );
  assert.equal(smuggledRes.ok, false);
  assert.ok(smuggledRes.blockingIssues.some((i) => i.code === 'INVALID_OR_DISABLED_OPTION'));

  // Disabled option in selectedByGroup -> MUST reject
  const disabledOptRes = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'flat-white',
          name: 'Flat White',
          quantity: 1,
          selectedByGroup: {
            milk: ['disabled-soy'],
          },
        },
      ],
    },
    catalog
  );
  assert.equal(disabledOptRes.ok, false);
  assert.ok(disabledOptRes.blockingIssues.some((i) => i.code === 'INVALID_OR_DISABLED_OPTION'));

  // Malformed empty/non-string value inside selectedByGroup -> MUST reject
  const malformedRes = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'flat-white',
          name: 'Flat White',
          quantity: 1,
          selectedByGroup: {
            milk: ['full-cream'],
            shots: ['   '],
          },
        },
      ],
    },
    catalog
  );
  assert.equal(malformedRes.ok, false);
  assert.ok(malformedRes.blockingIssues.some((i) => i.code === 'INVALID_OR_DISABLED_OPTION'));

  // Unknown group in selectedByGroup -> MUST reject
  const unknownGroupRes = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'flat-white',
          name: 'Flat White',
          quantity: 1,
          selectedByGroup: {
            milk: ['full-cream'],
            non_existent_group: ['opt_1'],
          },
        },
      ],
    },
    catalog
  );
  assert.equal(unknownGroupRes.ok, false);
  assert.ok(unknownGroupRes.blockingIssues.some((i) => i.code === 'INVALID_OR_DISABLED_GROUP'));

  // Disabled customizations doc with non-legacy selectedByGroup -> MUST reject CUSTOMIZATIONS_DISABLED
  const disabledDocRes = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'flat-white',
          name: 'Flat White',
          quantity: 1,
          selectedByGroup: {
            milk: ['oat'],
          },
        },
      ],
    },
    {
      ...catalog,
      customizationsByProductId: new Map<string, ProductCustomization>([
        ['flat-white', makeProductCustomization('flat-white', false)],
      ]),
    }
  );
  assert.equal(disabledDocRes.ok, false);
  assert.ok(disabledDocRes.blockingIssues.some((i) => i.code === 'CUSTOMIZATIONS_DISABLED'));
});

test('02. Concern B: auditTrail summary preserves existing prefix entries (0..24) without eviction while auditLogs capture overflow', async () => {
  const store = new Stage04O23TransactionalMockStore();
  store.seedMenuDoc('flat-white', makeStockedMenu('Flat White', 16, 20));

  const historical25: OrderRequestAuditEntry[] = Array.from({ length: 25 }, (_, idx) => ({
    id: `hist_${idx}`,
    requestId: 'req_audit_cap',
    requestReference: 'REQ-990025',
    action: idx === 0 ? 'submitted' : 'start_review',
    actorUid: idx === 0 ? 'cust_audit_01' : ADMIN_ACTOR.uid,
    actorRole: idx === 0 ? 'customer' : 'admin',
    toStatus: idx === 0 ? 'pending_review' : 'reviewing',
    note: `Entry #${idx}`,
    createdAtIso: `2026-12-18T00:${String(idx).padStart(2, '0')}:00.000Z`,
  }));

  store.seedOrderRequest('req_audit_cap', {
    requestId: 'req_audit_cap',
    requestReference: 'REQ-990025',
    customerUid: 'cust_audit_01',
    customerName: 'Nadia',
    customerContact: '0501119999',
    items: [{ itemId: 'flat-white', name: 'Flat White', quantity: 1, submittedUnitPrice: 16 }],
    status: 'pending_review',
    reviewStatus: 'unreviewed',
    auditTrail: historical25,
  });

  const reviewed = await startOrderRequestReview({
    store,
    requestId: 'req_audit_cap',
    actor: ADMIN_ACTOR,
    note: 'Reviewing historical request',
  });
  assert.equal(reviewed.auditTrail?.length, 25);
  assert.deepEqual(reviewed.auditTrail, historical25);

  const verified = await verifyOrderRequest({
    store,
    requestId: 'req_audit_cap',
    actor: ADMIN_ACTOR,
  });
  assert.equal(verified.request.auditTrail?.length, 25);
  assert.deepEqual(verified.request.auditTrail, historical25);

  const promoted = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_audit_cap',
    actor: ADMIN_ACTOR,
    note: 'Promote without evicting historical entries',
  });
  assert.equal(promoted.request.auditTrail?.length, 25);
  assert.deepEqual(promoted.request.auditTrail, historical25);

  // Full subcollection auditLogs still captures every new action beyond 25
  const subLogs = store.auditLogs.get('req_audit_cap') || [];
  assert.ok(subLogs.length >= 4);
  assert.ok(subLogs.some((l) => l.action === 'start_review'));
  assert.ok(subLogs.some((l) => l.action === 'verify'));
  assert.ok(subLogs.some((l) => l.action === 'order_promoted'));

  // Under 25 entries: grows append-only keeping exact historical prefix intact
  store.seedOrderRequest('req_audit_grow', {
    requestId: 'req_audit_grow',
    requestReference: 'REQ-990002',
    customerUid: 'cust_audit_01',
    customerName: 'Nadia',
    customerContact: '0501119999',
    items: [{ itemId: 'flat-white', name: 'Flat White', quantity: 1, submittedUnitPrice: 16 }],
    status: 'pending_review',
    reviewStatus: 'unreviewed',
    auditTrail: [historical25[0]],
  });
  const afterReview = await startOrderRequestReview({
    store,
    requestId: 'req_audit_grow',
    actor: ADMIN_ACTOR,
  });
  assert.equal(afterReview.auditTrail?.length, 2);
  assert.deepEqual(afterReview.auditTrail?.[0], historical25[0]);
  assert.equal(afterReview.auditTrail?.[1].actorUid, ADMIN_ACTOR.uid);
  assert.equal(afterReview.auditTrail?.[1].actorRole, 'admin');
});

test('03. Concern C: concurrent createCustomerOrderRequest retries with same key commit once and reject altered payloads / cross-customer collisions', async () => {
  const docs = new Map<string, Record<string, unknown>>();
  let writeCommits = 0;

  const makeAdapter = (callerUid: string): CreateOrderRequestAdapter => ({
    async createDoc(requestId, data) {
      // Simulate realistic network microtask race window before write lands
      await Promise.resolve();
      if (docs.has(requestId)) {
        const err = new Error('Missing or insufficient permissions.');
        (err as { code?: string }).code = 'permission-denied';
        throw err;
      }
      writeCommits += 1;
      docs.set(requestId, structuredClone(data));
    },
    async getDocData(requestId) {
      const existing = docs.get(requestId);
      if (!existing) return null;
      if (existing.customerUid !== callerUid) {
        const err = new Error('Missing or insufficient permissions.');
        (err as { code?: string }).code = 'permission-denied';
        throw err;
      }
      return structuredClone(existing);
    },
    allocateRandomId() {
      return `rand_${docs.size + 1}`;
    },
  });

  const payload = {
    customerUid: 'cust_race_01',
    customerName: 'Zaid',
    customerContact: '0559990001',
    items: [{ itemId: 'flat-white', name: 'Flat White', quantity: 2, submittedUnitPrice: 16 }],
    notes: 'Extra hot',
    clientEstimatedTotal: 32,
    lang: 'en' as const,
    idempotencyKey: 'race-key-001',
  };

  const [r1, r2] = await Promise.all([
    createCustomerOrderRequest({} as never, { ...payload, adapter: makeAdapter('cust_race_01') }),
    createCustomerOrderRequest({} as never, { ...payload, adapter: makeAdapter('cust_race_01') }),
  ]);

  assert.equal(writeCommits, 1);
  assert.equal(docs.size, 1);
  assert.equal(r1.requestId, deriveDeterministicRequestId('cust_race_01', 'race-key-001'));
  assert.equal(r2.requestId, r1.requestId);
  assert.equal(r2.requestReference, r1.requestReference);
  assert.equal(Number(r1.idempotentReplay) + Number(r2.idempotentReplay), 1);

  await assert.rejects(
    () =>
      createCustomerOrderRequest({} as never, {
        ...payload,
        notes: 'Tampered note',
        adapter: makeAdapter('cust_race_01'),
      }),
    (err) => err instanceof OrderWorkflowError && err.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH'
  );

  await assert.rejects(
    () =>
      createCustomerOrderRequest({} as never, {
        ...payload,
        customerUid: 'cust_attacker',
        requestId: r1.requestId,
        adapter: makeAdapter('cust_attacker'),
      }),
    (err) => err instanceof OrderWorkflowError && err.code === 'REQUEST_ID_CONFLICT'
  );
});

test('04. Concern D & Rules Guard: candidate Rules block auditTrail deletion/prefix mutation and Stage 04O.23 invariants hold under concurrency', async () => {
  const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.unified.candidate.rules'), 'utf8');
  assert.ok(rules.includes('trail[0:prevLen] == prev.auditTrail'));
  assert.ok(rules.includes("!('auditTrail' in data) && !('auditTrail' in prev)"));

  const store = new Stage04O23TransactionalMockStore();
  store.seedMenuDoc('flat-white', makeStockedMenu('Flat White', 16, 10));
  store.seedOrder('ord_conc_partial', {
    orderNumber: 'PM-230001',
    customerUid: 'cust_conc',
    customerName: 'Huda',
    customerContact: '0507778888',
    status: 'Preparing',
    totalBill: 62,
    items: [
      { itemId: 'flat-white', name: 'Flat White', quantity: 2, price: 16 },
      { itemId: 'missing-mug', name: 'Ceramic Mug', quantity: 1, price: 30 },
    ],
  });

  const [c1, c2] = await Promise.allSettled([
    cancelOfficialOrder({ store, orderId: 'ord_conc_partial', actor: ADMIN_ACTOR }),
    cancelOfficialOrder({ store, orderId: 'ord_conc_partial', actor: ADMIN_ACTOR }),
  ]);

  const wins = [c1, c2].filter((r) => r.status === 'fulfilled');
  const losses = [c1, c2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(wins.length, 1);
  assert.equal(losses.length, 1);
  assert.ok(losses[0].reason instanceof OrderWorkflowError);
  assert.equal((losses[0].reason as OrderWorkflowError).code, 'ALREADY_CANCELLED');

  // Restored ONLY once (+2 => 12) and missing item stays unresolved
  assert.equal(store.menu.get('flat-white')?.stockQuantity, 12);
  assert.equal(store.orders.get('ord_conc_partial')?.stockRestored, false);
  assert.equal(
    store.orders.get('ord_conc_partial')?.reconciliationStatus,
    'inventory_reconciliation_pending'
  );
  const rec = store.reconciliations.get('ord_conc_partial');
  assert.equal(rec?.status, 'inventory_reconciliation_pending');
  assert.equal(rec?.items.find((i) => i.itemId === 'flat-white')?.restored, true);
  assert.equal(rec?.items.find((i) => i.itemId === 'missing-mug')?.restored, false);
});
