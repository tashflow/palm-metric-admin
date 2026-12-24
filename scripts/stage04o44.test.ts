import assert from 'node:assert/strict';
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
  canCancelOrderStatus,
  cancelOfficialOrder,
  deriveOrderRequestWorkflowControls,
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
  OrderRequestAuditEntry,
  OrderRequestStatus,
} from '../src/types';

class Stage04O44Store implements OrderRequestStore {
  requests = new Map<string, Record<string, unknown>>();
  orders = new Map<string, Record<string, unknown>>();
  orderNumbers = new Map<string, Record<string, unknown>>();
  menu = new Map<string, Record<string, unknown>>();
  reconciliations = new Map<string, InventoryReconciliationRecord>();
  auditLogs = new Map<string, OrderRequestAuditEntry[]>();
  orderAuditLogs = new Map<string, OrderAuditEntry[]>();
  writes = 0;

  seedMenuDoc(id: string, raw: Record<string, unknown>) {
    this.menu.set(id, structuredClone(raw));
  }

  seedRequest(id: string, raw: Record<string, unknown>) {
    this.requests.set(id, structuredClone({ id, ...raw }));
  }

  seedOrder(id: string, raw: Record<string, unknown>) {
    this.orders.set(id, structuredClone({ id, ...raw }));
  }

  async runTransaction<T>(fn: (tx: OrderRequestTransactionContext) => Promise<T>): Promise<T> {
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

    let localWrites = 0;
    const tx: OrderRequestTransactionContext = {
      getOrderRequest: async (id) => {
        const raw = stagedRequests.get(id);
        return raw ? normalizeOrderRequest(id, structuredClone(raw)) : null;
      },
      getOrder: async (id) => {
        const raw = stagedOrders.get(id);
        return raw ? (structuredClone(raw) as unknown as Order) : null;
      },
      getOrderNumberClaim: async (num) => {
        const raw = stagedOrderNumbers.get(num);
        return raw ? structuredClone(raw) : null;
      },
      getMenuItems: async (itemIds) => {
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
        const raw = stagedReconciliations.get(orderId);
        return raw ? structuredClone(raw) : null;
      },
      getCatalogContext: async (itemIds) => {
        const menuById = new Map<string, MenuItem>();
        for (const id of itemIds) {
          const raw = stagedMenu.get(id);
          if (raw) {
            menuById.set(id, { id, ...(structuredClone(raw) as Omit<MenuItem, 'id'>) });
          }
        }
        return {
          menuById,
          customizationsByProductId: new Map(),
          categories: [],
          coffeeOptions: DEFAULT_COFFEE_OPTIONS,
          pricingConfig: null,
        };
      },
      updateOrderRequest: (id, patch) => {
        localWrites += 1;
        const prev = stagedRequests.get(id);
        assert.ok(prev, `Missing request ${id}`);
        stagedRequests.set(id, { ...prev, ...structuredClone(patch) });
      },
      updateOrder: (id, patch) => {
        localWrites += 1;
        const prev = stagedOrders.get(id);
        assert.ok(prev, `Missing order ${id}`);
        stagedOrders.set(id, { ...prev, ...structuredClone(patch) });
      },
      updateMenuDoc: (id, patch) => {
        localWrites += 1;
        const prev = stagedMenu.get(id);
        assert.ok(prev, `Missing menu doc ${id}`);
        stagedMenu.set(id, { ...prev, ...structuredClone(patch) });
      },
      setOrder: (id, data) => {
        localWrites += 1;
        stagedOrders.set(id, structuredClone({ id, ...data }));
      },
      setInventoryReconciliation: (orderId, data) => {
        localWrites += 1;
        stagedReconciliations.set(orderId, structuredClone(data) as unknown as InventoryReconciliationRecord);
      },
      setOrderNumberClaim: (num, data) => {
        localWrites += 1;
        stagedOrderNumbers.set(num, structuredClone(data));
      },
      addAuditLog: (requestId, entry) => {
        localWrites += 1;
        const list = stagedAuditLogs.get(requestId) ?? [];
        list.push(structuredClone(entry));
        stagedAuditLogs.set(requestId, list);
      },
      addOrderAuditLog: (orderId, entry) => {
        localWrites += 1;
        const list = stagedOrderAuditLogs.get(orderId) ?? [];
        list.push(structuredClone(entry));
        stagedOrderAuditLogs.set(orderId, list);
      },
      serverTimestamp: () => ({ _serverTimestamp: true }),
      nowIso: () => '2026-12-22T09:00:00.000Z',
    };

    const result = await fn(tx);
    this.requests = stagedRequests;
    this.orders = stagedOrders;
    this.orderNumbers = stagedOrderNumbers;
    this.menu = stagedMenu;
    this.reconciliations = stagedReconciliations;
    this.auditLogs = stagedAuditLogs;
    this.orderAuditLogs = stagedOrderAuditLogs;
    this.writes += localWrites;
    return result;
  }
}

const ADMIN = { uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2', email: 'tashflow26@gmail.com' };

function makeLatteMenu(): Record<string, unknown> {
  return {
    name: 'Latte',
    nameAr: 'لاتيه',
    category: 'Espresso',
    price: 18,
    description: 'House latte',
    inStock: true,
    stockQuantity: 10,
    stockCount: 10,
    imageUrl: 'https://example.com/latte.png',
    storagePath: 'menu-items/latte.png',
  };
}

function makeBaseRawRequest(status: unknown): Record<string, unknown> {
  return {
    requestReference: 'REQ-04O44-1001',
    customerUid: 'cust_04o44',
    customerName: 'Noura',
    customerContact: '0501234567',
    items: [{ itemId: 'latte', name: 'Latte', quantity: 2 }],
    ...(status === '__OMIT__' ? {} : { status }),
  };
}

test('01. cancelled normalizes to rejected (case-insensitive & trimmed)', () => {
  for (const raw of ['cancelled', 'CANCELLED', '  Cancelled  ']) {
    const req = normalizeOrderRequest('req_c1', makeBaseRawRequest(raw));
    assert.equal(req.status, 'rejected');
    assert.equal(req.reviewStatus, 'rejected');
    assert.equal(req.rawStatus, undefined);
  }
});

test('02. canceled normalizes to rejected (case-insensitive & trimmed)', () => {
  for (const raw of ['canceled', 'CANCELED', '  Canceled  ']) {
    const req = normalizeOrderRequest('req_c2', makeBaseRawRequest(raw));
    assert.equal(req.status, 'rejected');
    assert.equal(req.reviewStatus, 'rejected');
    assert.equal(req.rawStatus, undefined);
  }
});

test('03. Existing valid status aliases remain unchanged', () => {
  const cases: Array<[string, OrderRequestStatus]> = [
    ['pending_review', 'pending_review'],
    ['pending', 'pending_review'],
    ['submitted', 'pending_review'],
    ['reviewing', 'reviewing'],
    ['under_review', 'reviewing'],
    ['in_review', 'reviewing'],
    ['verified', 'verified'],
    ['price_verified', 'verified'],
    ['rejected', 'rejected'],
    ['declined', 'rejected'],
    ['order_created', 'order_created'],
    ['approved', 'order_created'],
    ['promoted', 'order_created'],
  ];

  for (const [raw, expected] of cases) {
    const req = normalizeOrderRequest(`req_alias_${raw}`, makeBaseRawRequest(raw));
    assert.equal(req.status, expected, `Alias "${raw}" should normalize to "${expected}"`);
    assert.equal(req.rawStatus, undefined);
  }
});

test('04. Unknown, malformed, empty, or missing status fails closed to unknown (never pending_review or rejected)', () => {
  const badValues: Array<[unknown, string]> = [
    ['expired', 'expired'],
    ['archived', 'archived'],
    ['draft', 'draft'],
    ['', ''],
    ['   ', ''],
    [null, ''],
    ['__OMIT__', ''],
    [12345, '12345'],
    [{ bad: true }, '{"bad":true}'],
  ];

  for (const [idx, [raw, expectedRawDisplay]] of badValues.entries()) {
    const req = normalizeOrderRequest(`req_unknown_${idx}`, makeBaseRawRequest(raw));
    assert.equal(req.status, 'unknown', `Value ${String(raw)} must normalize to "unknown"`);
    assert.notEqual(req.status, 'pending_review');
    assert.notEqual(req.status, 'rejected');
    assert.equal(req.reviewStatus, 'needs_attention');
    assert.equal(req.rawStatus, expectedRawDisplay);

    const controls = deriveOrderRequestWorkflowControls({
      request: req,
      loading: false,
      actionInFlight: null,
      verificationOk: true,
    });
    assert.deepEqual(controls, {
      isTerminal: true,
      canStartReview: false,
      canVerify: false,
      canApprove: false,
      canReject: false,
    });
  }

  // Runtime defense-in-depth for unexpected raw status passed straight to deriveOrderRequestWorkflowControls
  const runtimeBadControls = deriveOrderRequestWorkflowControls({
    request: {
      id: 'req_runtime_bad',
      status: 'mystery_status' as OrderRequestStatus,
      reviewStatus: 'unreviewed',
    },
    loading: false,
    actionInFlight: null,
    verificationOk: true,
  });
  assert.deepEqual(runtimeBadControls, {
    isTerminal: true,
    canStartReview: false,
    canVerify: false,
    canApprove: false,
    canReject: false,
  });
});

test('05. Unknown status cannot start review and does not rewrite stored Firestore doc', async () => {
  const store = new Stage04O44Store();
  store.seedMenuDoc('latte', makeLatteMenu());
  store.seedRequest('req_unk_start', makeBaseRawRequest('mystery_state'));

  await assert.rejects(
    () => startOrderRequestReview({ store, requestId: 'req_unk_start', actor: ADMIN }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );
  assert.equal(store.writes, 0);
  assert.equal(store.requests.get('req_unk_start')?.status, 'mystery_state');
});

test('06. Unknown status cannot be verified (with or without requireReviewingStatus)', async () => {
  const store = new Stage04O44Store();
  store.seedMenuDoc('latte', makeLatteMenu());
  store.seedRequest('req_unk_verify', makeBaseRawRequest('legacy_hold'));

  await assert.rejects(
    () => verifyOrderRequest({ store, requestId: 'req_unk_verify', actor: ADMIN }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );
  await assert.rejects(
    () =>
      verifyOrderRequest({
        store,
        requestId: 'req_unk_verify',
        actor: ADMIN,
        requireReviewingStatus: true,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );
  assert.equal(store.writes, 0);
  assert.equal(store.requests.get('req_unk_verify')?.status, 'legacy_hold');
});

test('07. Unknown status cannot be approved or promoted (with or without requireVerifiedStatus)', async () => {
  const store = new Stage04O44Store();
  store.seedMenuDoc('latte', makeLatteMenu());
  store.seedRequest('req_unk_approve', makeBaseRawRequest('corrupted_status'));

  await assert.rejects(
    () => approveAndPromoteOrderRequest({ store, requestId: 'req_unk_approve', actor: ADMIN }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: 'req_unk_approve',
        actor: ADMIN,
        requireVerifiedStatus: true,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );
  assert.equal(store.writes, 0);
  assert.equal(store.orders.size, 0);
  assert.equal(store.requests.get('req_unk_approve')?.status, 'corrupted_status');
});

test('08. Unknown status cannot be rejected through normal workflow actions', async () => {
  const store = new Stage04O44Store();
  store.seedMenuDoc('latte', makeLatteMenu());
  store.seedRequest('req_unk_reject', makeBaseRawRequest('unknown_legacy_flag'));

  await assert.rejects(
    () =>
      rejectOrderRequest({
        store,
        requestId: 'req_unk_reject',
        actor: ADMIN,
        rejectionReason: 'Trying to reject unknown status',
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );
  assert.equal(store.writes, 0);
  assert.equal(store.requests.get('req_unk_reject')?.status, 'unknown_legacy_flag');
});

test('09. Legacy cancelled and canceled requests cannot be reopened, verified, approved, or re-rejected', async () => {
  for (const rawStatus of ['cancelled', 'canceled']) {
    const id = `req_legacy_${rawStatus}`;
    const store = new Stage04O44Store();
    store.seedMenuDoc('latte', makeLatteMenu());
    store.seedRequest(id, makeBaseRawRequest(rawStatus));

    const normalized = normalizeOrderRequest(id, store.requests.get(id)!);
    assert.deepEqual(
      deriveOrderRequestWorkflowControls({
        request: normalized,
        loading: false,
        actionInFlight: null,
        verificationOk: true,
      }),
      {
        isTerminal: true,
        canStartReview: false,
        canVerify: false,
        canApprove: false,
        canReject: false,
      }
    );

    await assert.rejects(
      () => startOrderRequestReview({ store, requestId: id, actor: ADMIN }),
      (err: unknown) => err instanceof OrderWorkflowError && err.code === 'ALREADY_REJECTED'
    );
    await assert.rejects(
      () => verifyOrderRequest({ store, requestId: id, actor: ADMIN, requireReviewingStatus: true }),
      (err: unknown) => err instanceof OrderWorkflowError && err.code === 'ALREADY_REJECTED'
    );
    await assert.rejects(
      () => approveAndPromoteOrderRequest({ store, requestId: id, actor: ADMIN, requireVerifiedStatus: true }),
      (err: unknown) => err instanceof OrderWorkflowError && err.code === 'ALREADY_REJECTED'
    );
    await assert.rejects(
      () => rejectOrderRequest({ store, requestId: id, actor: ADMIN, rejectionReason: 'Already cancelled' }),
      (err: unknown) => err instanceof OrderWorkflowError && err.code === 'ALREADY_REJECTED'
    );

    assert.equal(store.writes, 0);
    assert.equal(store.orders.size, 0);
    assert.equal(store.requests.get(id)?.status, rawStatus);
  }
});

test('10. Existing valid pending_review requests still complete Start Review -> Verify -> Approve & Create Order', async () => {
  const store = new Stage04O44Store();
  store.seedMenuDoc('latte', makeLatteMenu());
  store.seedRequest('req_valid_flow', makeBaseRawRequest('pending_review'));

  const reviewed = await startOrderRequestReview({
    store,
    requestId: 'req_valid_flow',
    actor: ADMIN,
  });
  assert.equal(reviewed.status, 'reviewing');

  const verified = await verifyOrderRequest({
    store,
    requestId: 'req_valid_flow',
    actor: ADMIN,
    requireReviewingStatus: true,
  });
  assert.equal(verified.request.status, 'verified');
  assert.equal(verified.verification.breakdown.totalSar, 36);

  const promoted = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_valid_flow',
    actor: ADMIN,
    requireVerifiedStatus: true,
    expectedVerifiedTotalSar: verified.verification.breakdown.totalSar,
  });
  assert.equal(promoted.idempotentReplay, false);
  assert.equal(promoted.request.status, 'order_created');
  assert.equal(promoted.order.status, 'Pending');
  assert.equal(promoted.order.totalBill, 36);
  assert.equal(store.menu.get('latte')?.stockQuantity, 8);
});

test('11. Existing rejected and order_created requests remain terminal', async () => {
  const store = new Stage04O44Store();
  store.seedMenuDoc('latte', makeLatteMenu());
  store.seedRequest('req_rej', makeBaseRawRequest('rejected'));
  store.seedRequest('req_done', {
    ...makeBaseRawRequest('order_created'),
    approvedOrderId: 'ord_req_done',
    approvedOrderNumber: 'PM-123456',
  });
  store.seedOrder('ord_req_done', {
    orderNumber: 'PM-123456',
    sourceRequestId: 'req_done',
    requestReference: 'REQ-04O44-1001',
    customerUid: 'cust_04o44',
    status: 'Pending',
    items: [{ itemId: 'latte', name: 'Latte', quantity: 2, price: 18 }],
    totalBill: 36,
  });

  const rej = normalizeOrderRequest('req_rej', store.requests.get('req_rej')!);
  const done = normalizeOrderRequest('req_done', store.requests.get('req_done')!);
  for (const r of [rej, done]) {
    assert.deepEqual(
      deriveOrderRequestWorkflowControls({
        request: r,
        loading: false,
        actionInFlight: null,
        verificationOk: true,
      }),
      {
        isTerminal: true,
        canStartReview: false,
        canVerify: false,
        canApprove: false,
        canReject: false,
      }
    );
  }

  await assert.rejects(
    () => startOrderRequestReview({ store, requestId: 'req_rej', actor: ADMIN }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'ALREADY_REJECTED'
  );
  await assert.rejects(
    () => startOrderRequestReview({ store, requestId: 'req_done', actor: ADMIN }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );
  await assert.rejects(
    () =>
      rejectOrderRequest({
        store,
        requestId: 'req_done',
        actor: ADMIN,
        rejectionReason: 'Cannot reject promoted order',
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );
});

test('12. Official /orders cancellation lifecycle remains unchanged (status Cancelled, stock restoration, reconciliation, audit log)', async () => {
  assert.equal(canCancelOrderStatus('Pending'), true);
  assert.equal(canCancelOrderStatus('Preparing'), true);
  assert.equal(canCancelOrderStatus('Ready'), true);
  assert.equal(canCancelOrderStatus('Completed'), false);
  assert.equal(canCancelOrderStatus('Cancelled'), false);

  const store = new Stage04O44Store();
  store.seedMenuDoc('latte', { ...makeLatteMenu(), stockQuantity: 8, stockCount: 8 });
  store.seedOrder('ord_cancel_check', {
    orderNumber: 'PM-654321',
    sourceRequestId: 'req_cancel_src',
    customerUid: 'cust_cancel',
    status: 'Pending',
    items: [{ itemId: 'latte', name: 'Latte', quantity: 2, price: 18 }],
    totalBill: 36,
  });

  const cancelled = await cancelOfficialOrder({
    store,
    orderId: 'ord_cancel_check',
    actor: ADMIN,
    reason: 'Customer requested cancellation',
  });

  assert.equal(cancelled.order.status, 'Cancelled');
  assert.equal(cancelled.order.cancelledBy, ADMIN.uid);
  assert.equal(cancelled.order.cancellationReason, 'Customer requested cancellation');
  assert.equal(cancelled.order.stockRestored, true);
  assert.equal(cancelled.reconciliation.status, 'reconciliation_completed');
  assert.equal(cancelled.reconciliation.items[0]?.resolutionState, 'restored');
  assert.equal(store.menu.get('latte')?.stockQuantity, 10);
  assert.equal(store.menu.get('latte')?.stockCount, 10);
  assert.equal(store.orderAuditLogs.get('ord_cancel_check')?.[0]?.action, 'order_cancelled');
  assert.equal(store.orderAuditLogs.get('ord_cancel_check')?.[0]?.toStatus, 'Cancelled');

  // Repeat cancellation still blocked with ALREADY_CANCELLED
  await assert.rejects(
    () => cancelOfficialOrder({ store, orderId: 'ord_cancel_check', actor: ADMIN }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'ALREADY_CANCELLED'
  );
});

test('13. OrderRequestsView renders unknown status banner and hides all action buttons for unknown requests', () => {
  const unknownReq = normalizeOrderRequest('req_ui_unknown', makeBaseRawRequest('weird_legacy_status'));
  const html = renderToStaticMarkup(
    React.createElement(
      LanguageProvider,
      null,
      React.createElement(
        AuthProvider,
        null,
        React.createElement(OrderRequestsView, {
          requests: [unknownReq],
          loading: false,
          rulesBlocked: false,
          menuItems: [
            {
              id: 'latte',
              name: 'Latte',
              nameAr: 'لاتيه',
              category: 'Espresso',
              price: 18,
              description: 'House latte',
              inStock: true,
              stockQuantity: 10,
              imageUrl: 'https://example.com/latte.png',
              storagePath: 'menu-items/latte.png',
            },
          ],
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

  assert.match(html, /data-status-banner="unknown"/);
  assert.match(html, /weird_legacy_status/);
  assert.doesNotMatch(html, /data-workflow-action="start-review"/);
  assert.doesNotMatch(html, /data-workflow-action="verify"/);
  assert.doesNotMatch(html, /data-workflow-action="approve"/);
  assert.doesNotMatch(html, /data-workflow-action="reject"/);
});
