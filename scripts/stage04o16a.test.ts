import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  computeStockDeductionPlans,
  verifyAndPriceOrderRequest,
} from '../src/lib/authoritativePricing';
import {
  approveAndPromoteOrderRequest,
  composePromotedOrderNotes,
  createCustomerOrderRequest,
  normalizeOrderRequest,
  OrderWorkflowError,
  verifyOrderRequest,
} from '../src/lib/orderRequests';
import {
  DEFAULT_COFFEE_OPTIONS,
  MenuItem,
  Order,
  ProductCustomization,
  VALIDATION_LIMITS,
} from '../src/types';

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

class Stage04O16AMockStore {
  requests = new Map<string, Record<string, unknown>>();
  orders = new Map<string, Record<string, unknown>>();
  orderNumbers = new Map<string, Record<string, unknown>>();
  menu = new Map<string, MenuItem>();
  customizations = new Map<string, ProductCustomization>();
  auditLogs = new Map<string, Record<string, unknown>[]>();

  seedMenuItem(item: MenuItem) {
    this.menu.set(item.id, structuredClone(item));
  }

  seedCustomization(cfg: ProductCustomization) {
    this.customizations.set(cfg.productId, structuredClone(cfg));
  }

  seedRequest(id: string, raw: Record<string, unknown>) {
    this.requests.set(id, structuredClone(raw));
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const ctx = {
      getOrderRequest: async (id: string) => {
        const raw = this.requests.get(id);
        return raw ? normalizeOrderRequest(id, structuredClone(raw)) : null;
      },
      getOrder: async (id: string) => (this.orders.get(id) as unknown as Order) || null,
      getOrderNumberClaim: async (num: string) => this.orderNumbers.get(num) || null,
      getCatalogContext: async () => ({
        menuById: this.menu,
        customizationsByProductId: this.customizations,
        categories: [],
        coffeeOptions: DEFAULT_COFFEE_OPTIONS,
        pricingConfig: null,
      }),
      updateOrderRequest: (id: string, patch: Record<string, unknown>) => {
        const cur = this.requests.get(id) || {};
        this.requests.set(id, { ...cur, ...patch });
      },
      updateMenuDoc: (id: string, patch: Record<string, unknown>) => {
        const cur = this.menu.get(id);
        if (cur) this.menu.set(id, { ...cur, ...patch } as MenuItem);
      },
      setOrder: (id: string, data: Record<string, unknown>) => {
        this.orders.set(id, { id, ...data });
      },
      setOrderNumberClaim: (num: string, claim: Record<string, unknown>) => {
        this.orderNumbers.set(num, claim);
      },
      addAuditLog: (id: string, entry: Record<string, unknown>) => {
        const list = this.auditLogs.get(id) || [];
        list.push(entry);
        this.auditLogs.set(id, list);
      },
      serverTimestamp: () => 'SERVER_TIMESTAMP',
      nowIso: () => '2026-12-16T03:00:00.000Z',
    };
    return fn(ctx);
  }
}

const ADMIN_ACTOR = { uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2', email: 'tashflow26@gmail.com' };

function makeMenuItem(overrides: Partial<MenuItem> = {}): MenuItem {
  return {
    id: 'espresso-flat-white',
    name: 'Flat White',
    nameAr: 'فلات وايت',
    category: 'Espresso',
    price: 15,
    description: 'Velvety espresso',
    inStock: true,
    imageUrl: '',
    storagePath: '',
    ...overrides,
  };
}

function makeNineGroupCustomization(productId: string): ProductCustomization {
  return {
    productId,
    enabled: true,
    schemaVersion: 1,
    allowSpecialInstructions: true,
    updatedBy: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2',
    groups: Array.from({ length: 9 }, (_, idx) => ({
      id: `grp_${idx + 1}`,
      name: `Group ${idx + 1}`,
      nameAr: `مجموعة ${idx + 1}`,
      type: 'single',
      required: false,
      minSelections: 0,
      maxSelections: 1,
      displayOrder: idx,
      enabled: true,
      options: [
        {
          id: `opt_${idx + 1}`,
          name: `Opt ${idx + 1}`,
          nameAr: `خيار ${idx + 1}`,
          additionalPrice: 1,
          enabled: true,
          isDefault: false,
          displayOrder: 0,
        },
      ],
    })),
  };
}

// 1. 5/8/50 & 160/220 parity across types, Rules, blueprint, and storefront preview
test('01. Stage 04O.16A: Limits aligned to 5 items, 8 customizations, 1..50 qty, 160 item note, 220 order note across code, Rules, blueprint, and UI', () => {
  assert.equal(VALIDATION_LIMITS.order.maxItems, 5);
  assert.equal(VALIDATION_LIMITS.orderRequest.maxItems, 5);
  assert.equal(VALIDATION_LIMITS.order.maxQuantityPerItem, 50);
  assert.equal(VALIDATION_LIMITS.orderRequest.maxQuantityPerItem, 50);
  assert.equal(VALIDATION_LIMITS.order.maxSelectedCustomizationsPerItem, 8);
  assert.equal(VALIDATION_LIMITS.orderRequest.maxSelectedCustomizationsPerItem, 8);
  assert.equal(VALIDATION_LIMITS.order.notesMaxLength, 220);
  assert.equal(VALIDATION_LIMITS.orderRequest.notesMaxLength, 220);
  assert.equal(VALIDATION_LIMITS.order.specialInstructionsMaxLength, 160);
  assert.equal(VALIDATION_LIMITS.orderRequest.specialInstructionsMaxLength, 160);
  assert.equal(VALIDATION_LIMITS.productCustomization.specialInstructionsMaxLength, 160);

  const rules = readWorkspaceFile('firestore.unified.candidate.rules');
  assert.equal(rules.includes('items.size() <= 20'), false);
  assert.equal(rules.includes('areValidVerifiedOrderItems5_9'), false);
  assert.equal(rules.includes('areValidOrderLineItems5_9'), false);
  assert.ok(rules.includes('function areValidOrderRequestItems(items)'));
  assert.ok(rules.includes('function areValidVerifiedOrderItems(items)'));
  assert.ok(rules.includes('function areValidOrderLineItems(items, verItems)'));

  const reqItemsFn =
    rules.match(/function areValidOrderRequestItems\(items\) \{[\s\S]*?\n    \}/)?.[0] || '';
  const reqItemFn =
    rules.match(/function isValidOrderRequestItem\(item, allowedKeys\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(reqItemFn.includes('item.keys().hasOnly(allowedKeys)'));
  assert.ok(reqItemsFn.includes("'selectedSizeId'"));
  assert.ok(reqItemsFn.includes("'selectedCustomizations'"));
  assert.ok(reqItemsFn.includes("'selectedByGroup'"));
  assert.ok(reqItemsFn.includes("'specialInstructions'"));
  assert.ok(reqItemFn.includes("item.get('specialInstructions', '') is string"));
  assert.ok(reqItemFn.includes("item.get('specialInstructions', '').size() <= 160"));

  const reqCreateFn =
    rules.match(/function isValidOrderRequestCreate\(data, docRequestId\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(reqCreateFn.includes('data.notes.size() <= 220'));
  assert.ok(reqCreateFn.includes('data.orderNote.size() <= 220'));

  const orderCreateFn =
    rules.match(/function isValidPromotedOrderCreate\(orderId, data\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(orderCreateFn.includes('data.notes.size() <= 220'));

  const previewSrc = readWorkspaceFile('src/components/CustomerStorefrontPreview.tsx');
  assert.equal(previewSrc.includes('.slice(0, VALIDATION_LIMITS.orderRequest.maxItems)'), false);
  assert.ok(previewSrc.includes('Object.keys(cart).length >= VALIDATION_LIMITS.orderRequest.maxItems'));
  assert.ok(previewSrc.includes('VALIDATION_LIMITS.orderRequest.maxQuantityPerItem'));
});

// 2. 5 items pass & 6 items reject; 8 customizations pass & 9 reject
test('02. Stage 04O.16A: 5 items pass & 6 items reject; 8 customizations pass & 9 customizations reject', async () => {
  const store = new Stage04O16AMockStore();
  store.seedMenuItem(makeMenuItem({ id: 'espresso-flat-white', price: 15 }));
  store.seedCustomization(makeNineGroupCustomization('espresso-flat-white'));

  const eightSels = Array.from({ length: 8 }, (_, idx) => ({
    groupId: `grp_${idx + 1}`,
    optionId: `opt_${idx + 1}`,
  }));
  const nineSels = [...eightSels, { groupId: 'grp_9', optionId: 'opt_9' }];

  const fiveItemsRes = verifyAndPriceOrderRequest(
    {
      items: Array.from({ length: 5 }, (_, idx) => ({
        itemId: 'espresso-flat-white',
        quantity: 1,
        selectedSizeId: idx === 0 ? 'large' : 'regular',
        selectedCustomizations: eightSels,
      })),
    },
    { menuById: store.menu, customizationsByProductId: store.customizations }
  );
  assert.equal(fiveItemsRes.ok, true);
  assert.equal(fiveItemsRes.verifiedItems.length, 5);
  assert.equal(fiveItemsRes.verifiedItems[0].selectedSizeId, 'large');
  assert.equal(fiveItemsRes.breakdown.totalSar, 5 * (15 + 8));

  const sixItemsRes = verifyAndPriceOrderRequest(
    {
      items: Array.from({ length: 6 }, () => ({
        itemId: 'espresso-flat-white',
        quantity: 1,
      })),
    },
    { menuById: store.menu, customizationsByProductId: store.customizations }
  );
  assert.equal(sixItemsRes.ok, false);
  assert.ok(sixItemsRes.blockingIssues.some((i) => i.code === 'TOO_MANY_ITEMS'));

  assert.throws(
    () =>
      computeStockDeductionPlans(
        Array.from({ length: 6 }, () => ({ itemId: 'espresso-flat-white', quantity: 1 })),
        { menuById: store.menu }
      ),
    /1–5/
  );

  const nineCustRes = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'espresso-flat-white',
          quantity: 1,
          selectedCustomizations: nineSels,
        },
      ],
    },
    { menuById: store.menu, customizationsByProductId: store.customizations }
  );
  assert.equal(nineCustRes.ok, false);
  assert.ok(nineCustRes.blockingIssues.some((i) => i.code === 'MAX_SELECTIONS_EXCEEDED'));

  // Client request creator enforces 5 items & 8 customizations before Firestore write
  await assert.rejects(
    () =>
      createCustomerOrderRequest({} as any, {
        customerUid: 'anon_1',
        customerName: 'Nora',
        customerContact: '0501112222',
        items: Array.from({ length: 6 }, () => ({ itemId: 'espresso-flat-white', quantity: 1 })),
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError && err.issues.some((i) => i.code === 'TOO_MANY_ITEMS')
  );
});

// 3. Strict integer quantities 1..50 accepted; 0, 51, negative, fractional, missing, null, string, NaN, Infinity rejected WITHOUT defaulting to 1
test('03. Stage 04O.16A: Quantities 1 & 50 accepted; malformed/missing/out-of-range quantities preserved for inspection and blocked from pricing & promotion', async () => {
  const store = new Stage04O16AMockStore();
  store.seedMenuItem(makeMenuItem({ id: 'espresso-flat-white', price: 12 }));

  for (const okQty of [1, 50]) {
    const res = verifyAndPriceOrderRequest(
      { items: [{ itemId: 'espresso-flat-white', quantity: okQty }] },
      { menuById: store.menu }
    );
    assert.equal(res.ok, true, `Expected quantity ${okQty} to pass`);
    assert.equal(res.breakdown.totalSar, 12 * okQty);
  }

  const invalidQuantities: unknown[] = [0, 51, -1, 1.5, undefined, null, '2', NaN, Infinity];
  for (const [idx, badQty] of invalidQuantities.entries()) {
    const rawItem: Record<string, unknown> = { itemId: 'espresso-flat-white' };
    if (badQty !== undefined) {
      rawItem.quantity = badQty;
    }

    const reqId = `req_bad_qty_${idx}`;
    store.seedRequest(reqId, {
      requestReference: `REQ-BAD-${idx}`,
      customerUid: 'cust_bad_qty',
      customerName: 'Tariq',
      customerContact: '0509998877',
      items: [rawItem],
      status: 'pending_review',
    });

    const normalized = normalizeOrderRequest(reqId, store.requests.get(reqId)!);
    // NEVER silently default malformed or missing quantity to 1
    assert.notEqual(normalized.items[0].quantity, 1, `bad quantity ${String(badQty)} silently defaulted to 1!`);

    await assert.rejects(
      () => verifyOrderRequest({ store, requestId: reqId, actor: ADMIN_ACTOR }),
      (err: unknown) =>
        err instanceof OrderWorkflowError &&
        err.issues.some((i) => i.code === 'INVALID_QUANTITY'),
      `verifyOrderRequest must reject invalid quantity ${String(badQty)}`
    );

    await assert.rejects(
      () => approveAndPromoteOrderRequest({ store, requestId: reqId, actor: ADMIN_ACTOR }),
      (err: unknown) =>
        err instanceof OrderWorkflowError &&
        err.issues.some((i) => i.code === 'INVALID_QUANTITY'),
      `approveAndPromoteOrderRequest must reject invalid quantity ${String(badQty)}`
    );

    await assert.rejects(
      () =>
        createCustomerOrderRequest({} as any, {
          customerUid: 'cust_bad_qty',
          customerName: 'Tariq',
          customerContact: '0509998877',
          items: [rawItem as any],
        }),
      (err: unknown) =>
        err instanceof OrderWorkflowError &&
        err.issues.some((i) => i.code === 'INVALID_QUANTITY'),
      `createCustomerOrderRequest must reject invalid quantity ${String(badQty)}`
    );
  }

  assert.equal(store.orders.size, 0);
});

// 4. Nested unexpected key rejection in Candidate Rules + selectedSizeId preservation + client price tampering ignored
test('04. Stage 04O.16A: Candidate Rules reject unexpected nested item keys, preserve selectedSizeId, and ignore client-supplied totals', async () => {
  const store = new Stage04O16AMockStore();
  store.seedMenuItem(makeMenuItem({ id: 'cotd-large', name: 'COTD Large', price: 10 }));

  const reqId = 'req_size_and_tamper';
  store.seedRequest(reqId, {
    requestReference: 'REQ-SIZE-1',
    customerUid: 'cust_size',
    customerName: 'Reem',
    customerContact: '0501231234',
    clientEstimatedTotal: 1,
    items: [
      {
        itemId: 'cotd-large',
        quantity: 2,
        selectedSizeId: 'large',
        submittedUnitPrice: 0.5,
        submittedLineTotal: 1,
        price: 0.5,
      },
    ],
    status: 'pending_review',
  });

  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: reqId,
    actor: ADMIN_ACTOR,
  });
  assert.equal(promo.order.totalBill, 20);
  assert.equal(promo.order.items[0].price, 10);
  assert.equal(promo.order.items[0].selectedSizeId, 'large');
  assert.equal(promo.request.verifiedPricing?.clientPriceMismatch, true);
  assert.equal(promo.request.verifiedPricing?.clientSubmittedTotalSar, 1);

  // Verify Rules source enforces exact nested item key allowlist
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');
  const itemsWrapperBlock =
    rules.match(/function areValidOrderRequestItems\(items\) \{[\s\S]*?\n    \}/)?.[0] || '';
  const itemBlock =
    rules.match(/function isValidOrderRequestItem\(item, allowedKeys\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(itemBlock.includes('item.keys().hasOnly(allowedKeys)'), 'isValidOrderRequestItem must enforce item.keys().hasOnly(allowedKeys)');
  const hasOnlyMatch = itemsWrapperBlock.match(/let allowedKeys = \[([\s\S]*?)\];/);
  assert.ok(hasOnlyMatch, 'areValidOrderRequestItems must define allowedKeys');
  const allowedItemKeys = new Set(
    [...hasOnlyMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
  );
  assert.equal(allowedItemKeys.has('selectedSizeId'), true);
  assert.equal(allowedItemKeys.has('specialInstructions'), true);
  assert.equal(allowedItemKeys.has('unexpectedArbitraryKey'), false);
});

// 5. Notes contract: 160/220 accepted intact; 161/221 rejected and historical over-limit records preserved without truncation & blocked from promotion
test('05. Stage 04O.16A: 160-char specialInstructions and 220-char order notes promote intact; 161/221 rejected and historical records preserved without truncation', async () => {
  const store = new Stage04O16AMockStore();
  store.seedMenuItem(makeMenuItem({ id: 'espresso-flat-white', price: 16 }));

  const exact160 = 'a'.repeat(160);
  const exact220 = 'b'.repeat(220);

  store.seedRequest('req_notes_exact', {
    requestReference: 'REQ-NOTE-OK',
    customerUid: 'cust_note_ok',
    customerName: 'Lina',
    customerContact: '0504445566',
    orderNote: exact220,
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 1,
        specialInstructions: exact160,
      },
    ],
    status: 'pending_review',
  });

  const promoOk = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_notes_exact',
    actor: ADMIN_ACTOR,
    note: 'Admin suffix',
  });
  assert.equal(promoOk.order.notes, exact220);
  assert.equal(promoOk.order.notesTruncated, true);
  assert.equal(promoOk.order.items[0].specialInstructions, exact160);

  // Over-limit historical notes (161 item note, 221 order note) are preserved untouched for inspection and blocked from promotion
  const over161 = 's'.repeat(161);
  const over221 = 'o'.repeat(221);
  store.seedRequest('req_notes_over', {
    requestReference: 'REQ-NOTE-OVER',
    customerUid: 'cust_note_over',
    customerName: 'Omar',
    customerContact: '0507778899',
    notes: over221,
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 1,
        specialInstructions: over161,
      },
    ],
    status: 'pending_review',
  });

  const inspected = normalizeOrderRequest('req_notes_over', store.requests.get('req_notes_over')!);
  assert.equal(inspected.notes, over221);
  assert.equal(inspected.items[0].specialInstructions, over161);

  await assert.rejects(
    () => approveAndPromoteOrderRequest({ store, requestId: 'req_notes_over', actor: ADMIN_ACTOR }),
    (err: unknown) =>
      err instanceof OrderWorkflowError &&
      err.issues.some((i) => i.code === 'ORDER_NOTES_TOO_LONG') &&
      err.issues.some((i) => i.code === 'SPECIAL_INSTRUCTIONS_TOO_LONG')
  );

  assert.throws(
    () =>
      composePromotedOrderNotes({
        customerNotes: over221,
      }),
    /220-character limit/
  );
});
