import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrderRequestsView } from '../src/components/OrderRequestsView';
import { AuthProvider } from '../src/contexts/AuthContext';
import { LanguageProvider } from '../src/contexts/LanguageContext';
import {
  OrderRequestStore,
  OrderRequestTransactionContext,
  OrderWorkflowError,
  approveAndPromoteOrderRequest,
  deriveOrderRequestWorkflowControls,
  getDeterministicOrderId,
  normalizeOrderRequest,
  rejectOrderRequest,
  startOrderRequestReview,
  verifyOrderRequest,
} from '../src/lib/orderRequests';
import {
  DEFAULT_COFFEE_OPTIONS,
  InventoryReconciliationRecord,
  MenuItem,
  Order,
  OrderAuditEntry,
  OrderRequest,
  OrderRequestAuditEntry,
  OrderRequestStatus,
  ProductCustomization,
} from '../src/types';

class Stage04O34TransactionalStore implements OrderRequestStore {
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

  seedCustomization(productId: string, custom: ProductCustomization) {
    this.customizations.set(productId, structuredClone(custom));
  }

  seedOrderRequest(id: string, raw: OrderRequest | Record<string, unknown>) {
    this.requests.set(id, structuredClone({ id, ...(raw as Record<string, unknown>) }));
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
          stagedReconciliations.set(
            orderId,
            structuredClone(record) as unknown as InventoryReconciliationRecord
          );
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
        nowIso: () => '2026-12-20T12:00:00.000Z',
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

const ADMIN_ACTOR = { uid: 'dir_admin_stage04o34', email: 'dir.admin34@palmmetric.qa' };

function makeMenuItem(id: string, price: number, stockQuantity = 50): MenuItem {
  return {
    id,
    name: `Coffee ${id}`,
    nameAr: `قهوة ${id}`,
    category: 'Espresso',
    price,
    description: `Authoritative ${id}`,
    inStock: stockQuantity > 0,
    isAvailable: stockQuantity > 0,
    available: stockQuantity > 0,
    outOfStock: stockQuantity === 0,
    stockStatus: stockQuantity > 0 ? 'in_stock' : 'out_of_stock',
    stockQuantity,
    stockCount: stockQuantity,
    imageUrl: '',
    storagePath: '',
  };
}

function makeOrderRequest(
  id: string,
  status: OrderRequestStatus,
  itemCount = 1
): OrderRequest {
  const items = Array.from({ length: itemCount }, (_, idx) => ({
    itemId: `item_${idx + 1}`,
    productId: `item_${idx + 1}`,
    name: `Coffee item_${idx + 1}`,
    nameAr: `قهوة item_${idx + 1}`,
    quantity: 1,
    price: 18 + idx,
    submittedUnitPrice: 18 + idx,
  }));

  return normalizeOrderRequest(id, {
    requestReference: `REQ-${id.toUpperCase()}`,
    customerUid: 'cust_stage04o34',
    customerName: 'Stage 04O34 Customer',
    customerContact: '0501234567',
    orderType: 'pickup',
    currency: 'SAR',
    lang: 'en',
    status,
    reviewStatus:
      status === 'pending_review'
        ? 'unreviewed'
        : status === 'reviewing'
        ? 'in_review'
        : status === 'verified'
        ? 'verified'
        : status === 'rejected'
        ? 'rejected'
        : 'approved',
    items,
  });
}

function renderOrderRequestsViewHtml(params: {
  request: OrderRequest;
  menuItems: MenuItem[];
  loading?: boolean;
}): string {
  return renderToStaticMarkup(
    React.createElement(
      AuthProvider,
      null,
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(OrderRequestsView, {
          requests: [params.request],
          loading: Boolean(params.loading),
          rulesBlocked: false,
          menuItems: params.menuItems,
          categories: [],
          coffeeOptions: DEFAULT_COFFEE_OPTIONS,
          productCustomizations: {},
          pricingConfig: null,
          onViewCreatedOrder: () => {},
          onOpenCustomerPreview: () => {},
        })
      )
    )
  );
}

function extractButtonDisabledState(html: string, action: string): boolean | null {
  const marker = `data-workflow-action="${action}"`;
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const openTagStart = html.lastIndexOf('<button', idx);
  const openTagEnd = html.indexOf('>', idx);
  if (openTagStart === -1 || openTagEnd === -1) return null;
  const tag = html.slice(openTagStart, openTagEnd + 1);
  return /\sdisabled(?:=|>|\s|\/|$)/i.test(tag);
}

test('Stage 04O.34 UI & workflow state: pending_review disables Verify and Approve, enables Start Review and Reject', () => {
  const req = makeOrderRequest('req_pending', 'pending_review');
  const controls = deriveOrderRequestWorkflowControls({
    request: req,
    loading: false,
    actionInFlight: null,
    verificationOk: true,
  });
  assert.deepEqual(controls, {
    isTerminal: false,
    canStartReview: true,
    canVerify: false,
    canApprove: false,
    canReject: true,
  });

  const html = renderOrderRequestsViewHtml({
    request: req,
    menuItems: [makeMenuItem('item_1', 18)],
  });
  assert.equal(extractButtonDisabledState(html, 'start-review'), false);
  assert.equal(extractButtonDisabledState(html, 'verify'), true);
  assert.equal(extractButtonDisabledState(html, 'approve'), true);
  assert.equal(extractButtonDisabledState(html, 'reject'), false);
});

test('Stage 04O.34 UI & workflow state: reviewing disables Approve before verification; enables Verify only when verification passes', () => {
  const req = makeOrderRequest('req_reviewing', 'reviewing');

  // Reviewing + valid catalog => Verify enabled, Approve still disabled
  assert.deepEqual(
    deriveOrderRequestWorkflowControls({
      request: req,
      loading: false,
      actionInFlight: null,
      verificationOk: true,
    }),
    {
      isTerminal: false,
      canStartReview: false,
      canVerify: true,
      canApprove: false,
      canReject: true,
    }
  );
  const htmlOk = renderOrderRequestsViewHtml({
    request: req,
    menuItems: [makeMenuItem('item_1', 18)],
  });
  assert.equal(extractButtonDisabledState(htmlOk, 'start-review'), null);
  assert.equal(extractButtonDisabledState(htmlOk, 'verify'), false);
  assert.equal(extractButtonDisabledState(htmlOk, 'approve'), true);
  assert.equal(extractButtonDisabledState(htmlOk, 'reject'), false);

  // Reviewing + failed verification (OOS) => Verify disabled, Approve disabled, Reject enabled
  assert.deepEqual(
    deriveOrderRequestWorkflowControls({
      request: req,
      loading: false,
      actionInFlight: null,
      verificationOk: false,
    }),
    {
      isTerminal: false,
      canStartReview: false,
      canVerify: false,
      canApprove: false,
      canReject: true,
    }
  );
  const htmlBlocked = renderOrderRequestsViewHtml({
    request: req,
    menuItems: [makeMenuItem('item_1', 18, 0)],
  });
  assert.equal(extractButtonDisabledState(htmlBlocked, 'verify'), true);
  assert.equal(extractButtonDisabledState(htmlBlocked, 'approve'), true);
  assert.equal(extractButtonDisabledState(htmlBlocked, 'reject'), false);
});

test('Stage 04O.34 UI & workflow state: verified enables Approve only when verificationOk is true and disables all actions when loading or in-flight', () => {
  const req = makeOrderRequest('req_verified', 'verified');

  // Successful verification => Approve enabled
  assert.deepEqual(
    deriveOrderRequestWorkflowControls({
      request: req,
      loading: false,
      actionInFlight: null,
      verificationOk: true,
    }),
    {
      isTerminal: false,
      canStartReview: false,
      canVerify: false,
      canApprove: true,
      canReject: true,
    }
  );
  const htmlReady = renderOrderRequestsViewHtml({
    request: req,
    menuItems: [makeMenuItem('item_1', 18)],
  });
  assert.equal(extractButtonDisabledState(htmlReady, 'approve'), false);
  assert.equal(extractButtonDisabledState(htmlReady, 'reject'), false);

  // Failed verification even on verified status (e.g. item went out of stock) => Approve disabled
  assert.deepEqual(
    deriveOrderRequestWorkflowControls({
      request: req,
      loading: false,
      actionInFlight: null,
      verificationOk: false,
    }),
    {
      isTerminal: false,
      canStartReview: false,
      canVerify: false,
      canApprove: false,
      canReject: true,
    }
  );
  const htmlOos = renderOrderRequestsViewHtml({
    request: req,
    menuItems: [makeMenuItem('item_1', 18, 0)],
  });
  assert.equal(extractButtonDisabledState(htmlOos, 'approve'), true);
  assert.equal(extractButtonDisabledState(htmlOos, 'reject'), false);

  // Loading or action in flight => all actions disabled
  assert.deepEqual(
    deriveOrderRequestWorkflowControls({
      request: req,
      loading: true,
      actionInFlight: null,
      verificationOk: true,
    }),
    {
      isTerminal: false,
      canStartReview: false,
      canVerify: false,
      canApprove: false,
      canReject: false,
    }
  );
  assert.deepEqual(
    deriveOrderRequestWorkflowControls({
      request: req,
      loading: false,
      actionInFlight: 'approve',
      verificationOk: true,
    }),
    {
      isTerminal: false,
      canStartReview: false,
      canVerify: false,
      canApprove: false,
      canReject: false,
    }
  );
});

test('Stage 04O.34 Source Inspection: OrderRequestsView strictly enforces two-step workflow flags and single promotion function', () => {
  const viewPath = path.resolve(process.cwd(), 'src/components/OrderRequestsView.tsx');
  const source = fs.readFileSync(viewPath, 'utf8');

  assert.match(source, /requireReviewingStatus:\s*true/);
  assert.match(source, /requireVerifiedStatus:\s*true/);
  assert.match(source, /expectedVerifiedTotalSar:\s*liveVerification\.breakdown\.totalSar/);
  assert.match(source, /actionLockRef\s*=\s*useRef\(false\)/);
  assert.match(source, /deriveOrderRequestWorkflowControls/);
  assert.match(source, /selectedRequest\.status\s*!==\s*'verified'/);

  const approveCalls = source.match(/approveAndPromoteOrderRequest\(/g) || [];
  assert.equal(approveCalls.length, 1, 'OrderRequestsView must have exactly one approveAndPromoteOrderRequest call');
});

test('Stage 04O.34 Workflow Guard: persisted pending_review and reviewing requests cannot directly promote', async () => {
  const store = new Stage04O34TransactionalStore();
  store.seedMenuDoc('item_1', makeMenuItem('item_1', 18, 20) as unknown as Record<string, unknown>);
  store.seedOrderRequest('req_direct_pending', makeOrderRequest('req_direct_pending', 'pending_review'));
  store.seedOrderRequest('req_direct_reviewing', makeOrderRequest('req_direct_reviewing', 'reviewing'));

  await assert.rejects(
    () =>
      verifyOrderRequest({
        store,
        requestId: 'req_direct_pending',
        actor: ADMIN_ACTOR,
        requireReviewingStatus: true,
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );

  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: 'req_direct_pending',
        actor: ADMIN_ACTOR,
        requireVerifiedStatus: true,
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );

  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: 'req_direct_reviewing',
        actor: ADMIN_ACTOR,
        requireVerifiedStatus: true,
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );

  assert.equal(store.orders.size, 0);
  assert.equal(store.menu.get('item_1')?.stockQuantity, 20);
  assert.equal(store.requests.get('req_direct_pending')?.status, 'pending_review');
  assert.equal(store.requests.get('req_direct_reviewing')?.status, 'reviewing');
});

test('Stage 04O.34 Five-Item Two-Step Promotion + Duplicate Click Idempotency (never append=3)', async () => {
  const store = new Stage04O34TransactionalStore();
  for (let i = 1; i <= 5; i += 1) {
    store.seedMenuDoc(
      `item_${i}`,
      makeMenuItem(`item_${i}`, 17 + i, 30) as unknown as Record<string, unknown>
    );
  }
  store.seedOrderRequest('req_5item_flow', makeOrderRequest('req_5item_flow', 'pending_review', 5));

  // Step 1: Start Review
  const reviewingReq = await startOrderRequestReview({
    store,
    requestId: 'req_5item_flow',
    actor: ADMIN_ACTOR,
  });
  assert.equal(reviewingReq.status, 'reviewing');
  assert.equal((store.requests.get('req_5item_flow')?.auditTrail as unknown[]).length, 1);

  // Step 2: Verify Request
  const verifiedRes = await verifyOrderRequest({
    store,
    requestId: 'req_5item_flow',
    actor: ADMIN_ACTOR,
    requireReviewingStatus: true,
  });
  assert.equal(verifiedRes.request.status, 'verified');
  assert.equal((store.requests.get('req_5item_flow')?.auditTrail as unknown[]).length, 3);

  // Step 3: Simultaneous / duplicate approval clicks on verified request
  const [res1, res2] = await Promise.all([
    approveAndPromoteOrderRequest({
      store,
      requestId: 'req_5item_flow',
      actor: ADMIN_ACTOR,
      requireVerifiedStatus: true,
      expectedVerifiedTotalSar: verifiedRes.verification.breakdown.totalSar,
    }),
    approveAndPromoteOrderRequest({
      store,
      requestId: 'req_5item_flow',
      actor: ADMIN_ACTOR,
      requireVerifiedStatus: true,
      expectedVerifiedTotalSar: verifiedRes.verification.breakdown.totalSar,
    }),
  ]);

  assert.equal(res1.idempotentReplay, false);
  assert.equal(res2.idempotentReplay, true);
  assert.equal(res1.order.id, getDeterministicOrderId('req_5item_flow'));
  assert.equal(res2.order.id, res1.order.id);
  assert.equal(store.orders.size, 1);
  assert.equal(res1.order.items.length, 5);
  assert.equal((store.requests.get('req_5item_flow')?.auditTrail as unknown[]).length, 5);

  for (let i = 1; i <= 5; i += 1) {
    assert.equal(store.menu.get(`item_${i}`)?.stockQuantity, 29);
  }
});

test('Stage 04O.34 Stale & Changed State Guards: concurrent rejection, OOS mutation, or price drift blocks promotion', async () => {
  const store = new Stage04O34TransactionalStore();
  store.seedMenuDoc('item_1', makeMenuItem('item_1', 20, 10) as unknown as Record<string, unknown>);
  store.seedOrderRequest('req_stale_rejected', makeOrderRequest('req_stale_rejected', 'verified', 1));
  store.seedOrderRequest('req_stale_oos', makeOrderRequest('req_stale_oos', 'verified', 1));
  store.seedOrderRequest('req_stale_price', makeOrderRequest('req_stale_price', 'verified', 1));

  // Case A: Concurrently rejected before approve reaches Firestore
  await rejectOrderRequest({
    store,
    requestId: 'req_stale_rejected',
    actor: ADMIN_ACTOR,
    rejectionReason: 'Customer cancelled at counter',
  });
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: 'req_stale_rejected',
        actor: ADMIN_ACTOR,
        requireVerifiedStatus: true,
        expectedVerifiedTotalSar: 20,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'ALREADY_REJECTED'
  );

  // Case B: Catalog price changed since modal total was computed (expectedVerifiedTotalSar mismatch)
  store.seedMenuDoc('item_1', makeMenuItem('item_1', 25, 10) as unknown as Record<string, unknown>);
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: 'req_stale_price',
        actor: ADMIN_ACTOR,
        requireVerifiedStatus: true,
        expectedVerifiedTotalSar: 20,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'VERIFICATION_FAILED'
  );

  // Case C: Item went out of stock after verification
  store.seedMenuDoc('item_1', makeMenuItem('item_1', 20, 0) as unknown as Record<string, unknown>);
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: 'req_stale_oos',
        actor: ADMIN_ACTOR,
        requireVerifiedStatus: true,
        expectedVerifiedTotalSar: 20,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'VERIFICATION_FAILED'
  );

  assert.equal(store.orders.size, 0);
});

test('Stage 04O.34 Rejection Preservation: reject works from pending_review, reviewing, and verified', async () => {
  const store = new Stage04O34TransactionalStore();
  store.seedMenuDoc('item_1', makeMenuItem('item_1', 18, 10) as unknown as Record<string, unknown>);
  store.seedOrderRequest('req_rej_pending', makeOrderRequest('req_rej_pending', 'pending_review'));
  store.seedOrderRequest('req_rej_reviewing', makeOrderRequest('req_rej_reviewing', 'reviewing'));
  store.seedOrderRequest('req_rej_verified', makeOrderRequest('req_rej_verified', 'verified'));

  const r1 = await rejectOrderRequest({
    store,
    requestId: 'req_rej_pending',
    actor: ADMIN_ACTOR,
    rejectionReason: 'Store closed early',
  });
  const r2 = await rejectOrderRequest({
    store,
    requestId: 'req_rej_reviewing',
    actor: ADMIN_ACTOR,
    rejectionReason: 'Missing ingredients',
  });
  const r3 = await rejectOrderRequest({
    store,
    requestId: 'req_rej_verified',
    actor: ADMIN_ACTOR,
    rejectionReason: 'Customer requested cancellation',
  });

  assert.equal(r1.status, 'rejected');
  assert.equal(r2.status, 'rejected');
  assert.equal(r3.status, 'rejected');
  assert.equal(store.orders.size, 0);
});
