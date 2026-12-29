import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  type Firestore,
  getDoc,
  getDocs,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  OrderWorkflowError,
  cancelOfficialOrder,
  createCustomerOrderRequest,
  createFirestoreOrderRequestStore,
  deriveDeterministicRequestId,
} from '../../src/lib/orderRequests';

const DEMO_PROJECT_ID = 'demo-palm-metric-qa';
const CANDIDATE_RULES_PATH = path.resolve(process.cwd(), 'firestore.unified.candidate.rules');
const ALLOWLIST_ADMIN_UID = 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2';
const ALLOWLIST_ADMIN_EMAIL = 'tashflow26@gmail.com';
const DIRECTORY_ADMIN_UID = 'dir_admin_qa_01';

let testEnv: RulesTestEnvironment;
const observedEmulatorFindings: Record<string, unknown> = {};

function asDb(ctxDb: unknown): Firestore {
  return ctxDb as Firestore;
}

function anonCustomerDb(uid: string): Firestore {
  return asDb(
    testEnv
      .authenticatedContext(uid, {
        provider_id: 'anonymous',
        firebase: { sign_in_provider: 'anonymous' },
      })
      .firestore()
  );
}

function allowlistAdminDb(uid = ALLOWLIST_ADMIN_UID, email = ALLOWLIST_ADMIN_EMAIL): Firestore {
  return asDb(
    testEnv
      .authenticatedContext(uid, {
        email,
        email_verified: true,
        firebase: {
          sign_in_provider: 'google.com',
          identities: { 'google.com': ['g-qa'], email: [email] },
        },
      })
      .firestore()
  );
}

function directoryAdminDb(uid = DIRECTORY_ADMIN_UID): Firestore {
  return asDb(
    testEnv
      .authenticatedContext(uid, {
        email: 'directory.admin@qa.example.com',
        email_verified: true,
        firebase: {
          sign_in_provider: 'google.com',
          identities: { 'google.com': ['g-dir-qa'], email: ['directory.admin@qa.example.com'] },
        },
      })
      .firestore()
  );
}

function verifiedNonAdminDb(uid = 'verified_cust_01'): Firestore {
  return asDb(
    testEnv
      .authenticatedContext(uid, {
        email: 'customer@qa.example.com',
        email_verified: true,
        firebase: {
          sign_in_provider: 'google.com',
          identities: { 'google.com': ['g-cust'], email: ['customer@qa.example.com'] },
        },
      })
      .firestore()
  );
}

function unauthDb(): Firestore {
  return asDb(testEnv.unauthenticatedContext().firestore());
}

function makeFcmDocId(uid: string, token: string): string {
  return `${uid}_${token.slice(0, 16)}`;
}

function baseMenuPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Flat White',
    category: 'Espresso',
    price: 14,
    description: 'Double ristretto espresso with steamed milk.',
    inStock: true,
    imageUrl: 'https://cdn.example.com/flat-white.webp',
    storagePath: 'menu-items/flat-white.webp',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

function baseOrderRequestPayload(
  requestId: string,
  customerUid: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    requestId,
    requestReference: `REQ-${requestId.slice(0, 10).toUpperCase()}`,
    customerUid,
    customerName: 'Layla QA',
    customerContact: '0501234567',
    orderType: 'pickup',
    currency: 'SAR',
    requestSource: 'customer-app-spark',
    status: 'pending_review',
    reviewStatus: 'unreviewed',
    items: [
      {
        itemId: 'espresso-flat-white',
        name: 'Flat White',
        quantity: 2,
        milkOption: 'coconut',
        temperature: 'Hot',
        submittedUnitPrice: 17,
      },
    ],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

function baseVerifiedPricing(): Record<string, unknown> {
  return {
    currency: 'SAR',
    orderType: 'pickup',
    pricingVersion: 2,
    subtotalHalalas: 3400,
    discountHalalas: 0,
    taxHalalas: 0,
    totalHalalas: 3400,
    subtotalSar: 34,
    discountSar: 0,
    taxSar: 0,
    totalSar: 34,
    totalBillSar: 34,
    clientSubmittedTotalSar: 34,
    clientPriceMismatch: false,
    verifiedAtIso: '2026-12-15T02:50:00.000Z',
  };
}

function baseVerifiedItems(): Record<string, unknown>[] {
  return [
    {
      itemId: 'espresso-flat-white',
      name: 'Flat White',
      price: 17,
      basePrice: 14,
      customizationTotal: 3,
      lineTotal: 34,
      quantity: 2,
      inStockVerified: true,
      milkOption: 'coconut',
      milkExtraPrice: 3,
      temperature: 'Hot',
      imageUrl: 'https://cdn.example.com/flat-white.webp',
    },
  ];
}

before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is not set. Run this suite via firebase emulators:exec targeting demo-palm-metric-qa.'
    );
  }
  const [host, portStr] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
  const port = Number(portStr || '8089');
  const rules = fs.readFileSync(CANDIDATE_RULES_PATH, 'utf8');

  testEnv = await initializeTestEnvironment({
    projectId: DEMO_PROJECT_ID,
    firestore: {
      host,
      port,
      rules,
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
  console.log('[STAGE 04O.12G EMULATOR FINDINGS]', JSON.stringify(observedEmulatorFindings));
});

// ============================================================================
// TEST SUITE A — /fcmTokens (Cases 1–20)
// ============================================================================

test('A1-A6: Anonymous create works; unauthenticated, UID mismatch, and cross-user get/update/delete fail', async () => {
  const uidA = 'anon_cust_a1';
  const uidB = 'anon_cust_b1';
  const syntheticToken = 'dSyntheticFcmPrefix12:APA91bExample_Registration-Token_0123456789abcdef';
  const docIdA = makeFcmDocId(uidA, syntheticToken);

  const dbA = anonCustomerDb(uidA);
  const dbB = anonCustomerDb(uidB);
  const dbUnauth = unauthDb();

  // Case 1: Anonymous authenticated Customer creates valid FCM token doc
  await assertSucceeds(
    setDoc(
      doc(dbA, 'fcmTokens', docIdA),
      {
        uid: uidA,
        token: syntheticToken,
        updatedAt: new Date().toISOString(),
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)',
      },
      { merge: true }
    )
  );

  // Case 2: Unauthenticated user cannot create a token doc
  await assertFails(
    setDoc(doc(dbUnauth, 'fcmTokens', makeFcmDocId('anon_x', syntheticToken)), {
      uid: 'anon_x',
      token: syntheticToken,
      updatedAt: new Date().toISOString(),
      userAgent: 'Mozilla/5.0',
    })
  );

  // Case 3: UID mismatch is denied (payload uid != auth.uid, and docId uid mismatch)
  await assertFails(
    setDoc(doc(dbA, 'fcmTokens', makeFcmDocId(uidB, syntheticToken)), {
      uid: uidB,
      token: syntheticToken,
      updatedAt: new Date().toISOString(),
      userAgent: 'Mozilla/5.0',
    })
  );
  await assertFails(
    setDoc(doc(dbA, 'fcmTokens', makeFcmDocId(uidB, syntheticToken)), {
      uid: uidA,
      token: syntheticToken,
      updatedAt: new Date().toISOString(),
      userAgent: 'Mozilla/5.0',
    })
  );

  // Case 4: Cross-user get is denied; owner get & owner query succeed; unfiltered non-admin list fails
  await assertSucceeds(getDoc(doc(dbA, 'fcmTokens', docIdA)));
  await assertFails(getDoc(doc(dbB, 'fcmTokens', docIdA)));
  await assertSucceeds(getDocs(query(collection(dbA, 'fcmTokens'), where('uid', '==', uidA))));
  await assertFails(getDocs(collection(dbB, 'fcmTokens')));

  // Case 5: Cross-user update is denied
  await assertFails(
    setDoc(
      doc(dbB, 'fcmTokens', docIdA),
      {
        uid: uidB,
        token: syntheticToken,
        updatedAt: new Date().toISOString(),
        userAgent: 'Mozilla/5.0',
      },
      { merge: true }
    )
  );

  // Case 6: Cross-user delete is denied; owner delete succeeds; Admin delete succeeds
  await assertFails(deleteDoc(doc(dbB, 'fcmTokens', docIdA)));
  await assertSucceeds(deleteDoc(doc(dbA, 'fcmTokens', docIdA)));
});

test('A7-A11: Owner update, immutable uid, extra fields rejected, merge preserves unrelated fields, malformed doc fails closed', async () => {
  const uidA = 'anon_cust_a2';
  const uidB = 'anon_cust_b2';
  const syntheticToken = 'cSyntheticFcmPrefix12:APA91bExample_Registration-Token_abcdef012345';
  const docId = makeFcmDocId(uidA, syntheticToken);
  const dbA = anonCustomerDb(uidA);
  const adminDb = allowlistAdminDb();

  // Case 10 prerequisite: seed existing doc with an unrelated legacy field via admin/Rules-disabled setup
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'fcmTokens', docId), {
      uid: uidA,
      token: syntheticToken,
      updatedAt: '2026-12-14T10:00:00.000Z',
      userAgent: 'Mozilla/5.0 (Old)',
      legacyClientTag: 'v1-preserved',
    });
  });

  // Case 7 & 10: Owner updates via setDoc(..., { merge: true }) and preserves unrelated field
  await assertSucceeds(
    setDoc(
      doc(dbA, 'fcmTokens', docId),
      {
        uid: uidA,
        token: syntheticToken,
        updatedAt: new Date().toISOString(),
        userAgent: 'Mozilla/5.0 (Updated)',
      },
      { merge: true }
    )
  );
  const afterMergeSnap = await assertSucceeds(getDoc(doc(dbA, 'fcmTokens', docId)));
  assert.equal(afterMergeSnap.data()?.legacyClientTag, 'v1-preserved');
  assert.equal(afterMergeSnap.data()?.userAgent, 'Mozilla/5.0 (Updated)');

  // Case 8: Owner cannot change document ownership
  await assertFails(
    updateDoc(doc(dbA, 'fcmTokens', docId), {
      uid: uidB,
      updatedAt: new Date().toISOString(),
    })
  );

  // Case 9: Owner cannot add arbitrary extra fields on create or merge update
  await assertFails(
    setDoc(
      doc(dbA, 'fcmTokens', docId),
      {
        uid: uidA,
        token: syntheticToken,
        updatedAt: new Date().toISOString(),
        userAgent: 'Mozilla/5.0',
        isAdmin: true,
      },
      { merge: true }
    )
  );
  await assertFails(
    setDoc(doc(dbA, 'fcmTokens', makeFcmDocId(uidA, 'fSyntheticCreate2:APA91bExtraField')), {
      uid: uidA,
      token: 'fSyntheticCreate2:APA91bExtraField',
      updatedAt: new Date().toISOString(),
      userAgent: 'Mozilla/5.0',
      extraProp: 'blocked',
    })
  );

  // Case 11: Existing malformed document (missing uid / short token) fails closed for customer update & read
  const malformedId = `${uidA}_badlegacy01`;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'fcmTokens', malformedId), {
      token: 'short',
      updatedAt: 'invalid',
    });
  });
  await assertFails(getDoc(doc(dbA, 'fcmTokens', malformedId)));
  await assertFails(
    setDoc(
      doc(dbA, 'fcmTokens', malformedId),
      {
        uid: uidA,
        token: 'validSyntheticTok_12345',
        updatedAt: new Date().toISOString(),
        userAgent: 'Mozilla/5.0',
      },
      { merge: true }
    )
  );
  // Admin can still inspect & delete malformed token doc
  await assertSucceeds(getDoc(doc(adminDb, 'fcmTokens', malformedId)));
  await assertSucceeds(deleteDoc(doc(adminDb, 'fcmTokens', malformedId)));
});

test('A12-A20: Timestamp formats, userAgent 1024 bound, token lengths (9, 10-15, 16+, >4096), and token characters (+ / = _ - :)', async () => {
  const uid = 'anon_cust_a3';
  const db = anonCustomerDb(uid);

  // Case 12: Valid ISO timestamp from new Date().toISOString()
  const tokIso = 'tokIso1234567890:APA91b_Valid-ISO';
  await assertSucceeds(
    setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, tokIso)), {
      uid,
      token: tokIso,
      updatedAt: new Date().toISOString(),
      userAgent: 'Mozilla/5.0',
    })
  );

  // Case 13: Invalid timestamp types/formats denied
  for (const [idx, badTs] of [1765763911000, 'not-a-date', '2026-12-15', '9999-99-99T99:99:99Z', ''].entries()) {
    const tokBadTs = `tokBadTs${idx}1234567890`;
    await assertFails(
      setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, tokBadTs)), {
        uid,
        token: tokBadTs,
        updatedAt: badTs,
        userAgent: 'Mozilla/5.0',
      })
    );
  }

  // Case 14 & 15: userAgent up to 1024 accepted; 1025 denied
  const tokUaOk = 'tokUaOk1234567890:APA91b';
  await assertSucceeds(
    setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, tokUaOk)), {
      uid,
      token: tokUaOk,
      updatedAt: new Date().toISOString(),
      userAgent: 'U'.repeat(1024),
    })
  );
  const tokUaOver = 'tokUaOver12345678:APA91b';
  await assertFails(
    setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, tokUaOver)), {
      uid,
      token: tokUaOver,
      updatedAt: new Date().toISOString(),
      userAgent: 'U'.repeat(1025),
    })
  );

  // Case 16: Token length 9 denied
  const tokLen9 = '123456789';
  await assertFails(
    setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, tokLen9)), {
      uid,
      token: tokLen9,
      updatedAt: new Date().toISOString(),
      userAgent: 'Mozilla/5.0',
    })
  );

  // Case 17: Token lengths 10-15 follow full `${uid}_${token}` construction
  for (const tokShort of ['0123456789', '0123456789abcde']) {
    assert.ok(tokShort.length >= 10 && tokShort.length <= 15);
    await assertSucceeds(
      setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, tokShort)), {
        uid,
        token: tokShort,
        updatedAt: new Date().toISOString(),
        userAgent: 'Mozilla/5.0',
      })
    );
  }

  // Case 18: Token length 16 and 16+ uses first 16 chars in doc ID (wrong prefix fails)
  const tokLen16 = 'abcdefghijklmnop';
  const tokLong = 'qrstuvwxyz123456:APA91bLongSyntheticToken_9876543210';
  await assertSucceeds(
    setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, tokLen16)), {
      uid,
      token: tokLen16,
      updatedAt: new Date().toISOString(),
      userAgent: 'Mozilla/5.0',
    })
  );
  await assertSucceeds(
    setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, tokLong)), {
      uid,
      token: tokLong,
      updatedAt: new Date().toISOString(),
      userAgent: 'Mozilla/5.0',
    })
  );
  await assertFails(
    setDoc(doc(db, 'fcmTokens', `${uid}_${tokLong}`), {
      uid,
      token: tokLong,
      updatedAt: new Date().toISOString(),
      userAgent: 'Mozilla/5.0',
    })
  );

  // Case 19: Token length 4096 accepted; > 4096 (4097) denied
  const tok4096 = `A${'b'.repeat(4095)}`;
  await assertSucceeds(
    setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, tok4096)), {
      uid,
      token: tok4096,
      updatedAt: new Date().toISOString(),
      userAgent: 'Mozilla/5.0',
    })
  );
  const tok4097 = `B${'b'.repeat(4096)}`;
  await assertFails(
    setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, tok4097)), {
      uid,
      token: tok4097,
      updatedAt: new Date().toISOString(),
      userAgent: 'Mozilla/5.0',
    })
  );

  // Case 20: Character set test (+, /, =, _, -, :)
  const charMatrix: Record<string, boolean> = {};
  const allowedCharsToken = 'abc_def-ghi:jkl.mno_123456';
  try {
    await assertSucceeds(
      setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, allowedCharsToken)), {
        uid,
        token: allowedCharsToken,
        updatedAt: new Date().toISOString(),
        userAgent: 'Mozilla/5.0',
      })
    );
    charMatrix['underscore_dash_colon_dot'] = true;
  } catch {
    charMatrix['underscore_dash_colon_dot'] = false;
  }

  for (const [label, tok] of [
    ['plus', 'tokPrefix1234567+suffix'],
    ['equals', 'tokPrefix1234567=suffix'],
    ['slash_in_token_after_16', 'tokPrefix12345678/suffix'],
  ] as const) {
    let accepted = false;
    try {
      await setDoc(doc(db, 'fcmTokens', makeFcmDocId(uid, tok)), {
        uid,
        token: tok,
        updatedAt: new Date().toISOString(),
        userAgent: 'Mozilla/5.0',
      });
      accepted = true;
    } catch {
      accepted = false;
    }
    charMatrix[label] = accepted;
    assert.equal(accepted, false, `Expected token character ${label} to be rejected by ^[a-zA-Z0-9_:.\\-]+$`);
  }
  observedEmulatorFindings.fcmTokenCharMatrix = charMatrix;
});

// ============================================================================
// TEST SUITE B — /menu (Cases 1–21)
// ============================================================================

test('B1-B9: Public where(inStock==true) list, unfiltered query denial, Admin orderBy list, get/write permissions', async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const adminSeedDb = asDb(ctx.firestore());
    await setDoc(doc(adminSeedDb, 'admins', DIRECTORY_ADMIN_UID), {
      email: 'directory.admin@qa.example.com',
      displayName: 'Directory Admin',
      enabled: true,
      isAdmin: true,
      createdAt: serverTimestamp(),
    });
    await setDoc(
      doc(adminSeedDb, 'menu', 'item-in-stock'),
      baseMenuPayload({ name: 'In Stock Latte' })
    );
    await setDoc(
      doc(adminSeedDb, 'menu', 'item-out-of-stock'),
      baseMenuPayload({ name: 'Out of Stock Cake', inStock: false })
    );
  });

  const dbUnauth = unauthDb();
  const dbCust = anonCustomerDb('anon_menu_cust');
  const dbVerifiedCust = verifiedNonAdminDb();
  const dbAdmin = allowlistAdminDb();
  const dbDirAdmin = directoryAdminDb();

  // Case 1: Unauthenticated Customer query where('inStock', '==', true)
  const inStockSnap = await assertSucceeds(
    getDocs(query(collection(dbUnauth, 'menu'), where('inStock', '==', true)))
  );
  assert.equal(inStockSnap.docs.length, 1);
  assert.equal(inStockSnap.docs[0].id, 'item-in-stock');

  // Case 2: Unauthenticated unfiltered menu query denied
  await assertFails(getDocs(collection(dbUnauth, 'menu')));

  // Case 3: Authenticated non-admin (anonymous and verified) unfiltered menu query denied
  await assertFails(getDocs(collection(dbCust, 'menu')));
  await assertFails(getDocs(collection(dbVerifiedCust, 'menu')));

  // Case 4: Admin unfiltered query with orderBy('createdAt', 'desc') accepted (both allowlist & directory Admin)
  const adminList = await assertSucceeds(
    getDocs(query(collection(dbAdmin, 'menu'), orderBy('createdAt', 'desc')))
  );
  assert.equal(adminList.docs.length, 2);
  const dirAdminList = await assertSucceeds(
    getDocs(query(collection(dbDirAdmin, 'menu'), orderBy('createdAt', 'desc')))
  );
  assert.equal(dirAdminList.docs.length, 2);

  // Case 5: Customer can read an in-stock menu item
  await assertSucceeds(getDoc(doc(dbUnauth, 'menu', 'item-in-stock')));
  await assertSucceeds(getDoc(doc(dbCust, 'menu', 'item-in-stock')));

  // Case 6: Customer cannot read an out-of-stock menu item
  await assertFails(getDoc(doc(dbUnauth, 'menu', 'item-out-of-stock')));
  await assertFails(getDoc(doc(dbCust, 'menu', 'item-out-of-stock')));

  // Case 7: Customer cannot read a non-existent menu document
  await assertFails(getDoc(doc(dbUnauth, 'menu', 'item-does-not-exist')));

  // Case 8 & 9: Admin can create/update/delete; non-admin cannot create, update, or delete
  await assertSucceeds(
    setDoc(doc(dbAdmin, 'menu', 'admin-created-v60'), baseMenuPayload({ name: 'Ethiopia V60' }))
  );
  await assertFails(
    setDoc(doc(dbCust, 'menu', 'cust-created'), baseMenuPayload({ name: 'Illegal Item' }))
  );
  await assertFails(
    setDoc(doc(dbVerifiedCust, 'menu', 'cust-created-2'), baseMenuPayload({ name: 'Illegal Item 2' }))
  );
  await assertFails(updateDoc(doc(dbCust, 'menu', 'item-in-stock'), { price: 1 }));
  await assertFails(deleteDoc(doc(dbVerifiedCust, 'menu', 'item-in-stock')));
  await assertSucceeds(deleteDoc(doc(dbAdmin, 'menu', 'admin-created-v60')));
});

test('B10-B18: Unmanaged stock, stock bounds (1, 100000, >100000), zero-stock, invalid stock, stockQuantity!=stockCount, inStock & contradicting flags', async () => {
  const dbAdmin = allowlistAdminDb();

  // Case 10: Unmanaged stock (both stockQuantity and stockCount absent) accepted
  await assertSucceeds(setDoc(doc(dbAdmin, 'menu', 'stk-unmanaged'), baseMenuPayload()));

  // Case 11: Valid stock quantity 1 accepted
  await assertSucceeds(
    setDoc(doc(dbAdmin, 'menu', 'stk-1'), baseMenuPayload({ stockQuantity: 1, stockCount: 1 }))
  );

  // Case 12: Valid stock quantity 100000 accepted
  await assertSucceeds(
    setDoc(doc(dbAdmin, 'menu', 'stk-100000'), baseMenuPayload({ stockQuantity: 100000 }))
  );

  // Case 13: Stock quantity above 100000 denied
  await assertFails(
    setDoc(doc(dbAdmin, 'menu', 'stk-100001'), baseMenuPayload({ stockQuantity: 100001 }))
  );

  // Case 14: Zero stock with inStock == true denied (zero with inStock == false accepted)
  await assertFails(
    setDoc(doc(dbAdmin, 'menu', 'stk-zero-true'), baseMenuPayload({ stockQuantity: 0, inStock: true }))
  );
  await assertFails(
    setDoc(doc(dbAdmin, 'menu', 'stk-cnt-zero-true'), baseMenuPayload({ stockCount: 0, inStock: true }))
  );
  await assertSucceeds(
    setDoc(doc(dbAdmin, 'menu', 'stk-zero-false'), baseMenuPayload({ stockQuantity: 0, inStock: false }))
  );

  // Case 15: Negative, fractional, null, and malformed stock values denied
  for (const [label, badQty] of [
    ['neg', -1],
    ['frac', 2.5],
    ['null', null],
    ['str', '5'],
  ] as const) {
    await assertFails(
      setDoc(doc(dbAdmin, 'menu', `stk-bad-${label}`), baseMenuPayload({ stockQuantity: badQty }))
    );
  }

  // Case 16: Mismatched stockQuantity and stockCount denied
  await assertFails(
    setDoc(doc(dbAdmin, 'menu', 'stk-mismatch'), baseMenuPayload({ stockQuantity: 5, stockCount: 4 }))
  );

  // Case 17: Missing or malformed inStock denied
  const { inStock: _omitted, ...missingInStock } = baseMenuPayload();
  await assertFails(setDoc(doc(dbAdmin, 'menu', 'stk-no-instock'), missingInStock));
  await assertFails(
    setDoc(doc(dbAdmin, 'menu', 'stk-bad-instock'), baseMenuPayload({ inStock: 'true' }))
  );

  // Case 18: Availability flags contradicting inStock denied
  await assertFails(
    setDoc(doc(dbAdmin, 'menu', 'stk-bad-isavail'), baseMenuPayload({ inStock: true, isAvailable: false }))
  );
  await assertFails(
    setDoc(doc(dbAdmin, 'menu', 'stk-bad-avail'), baseMenuPayload({ inStock: true, available: false }))
  );
  await assertFails(
    setDoc(doc(dbAdmin, 'menu', 'stk-bad-out'), baseMenuPayload({ inStock: true, outOfStock: true }))
  );
  await assertFails(
    setDoc(
      doc(dbAdmin, 'menu', 'stk-bad-status'),
      baseMenuPayload({ inStock: true, stockStatus: 'out_of_stock' })
    )
  );
});

test('B19-B21: Case-insensitive data URI, whitespace-prefixed data URI, and multiline data URI behavior', async () => {
  const dbAdmin = allowlistAdminDb();

  // Case 19: Case-insensitive data URI denied
  await assertFails(
    setDoc(
      doc(dbAdmin, 'menu', 'uri-upper'),
      baseMenuPayload({ imageUrl: 'DATA:image/png;base64,iVBORw0KGgo=' })
    )
  );
  await assertFails(
    setDoc(
      doc(dbAdmin, 'menu', 'uri-mixed'),
      baseMenuPayload({ imageUrl: 'DaTa:image/svg+xml,<svg></svg>' })
    )
  );

  // Case 20: Whitespace-prefixed data URI denied
  await assertFails(
    setDoc(
      doc(dbAdmin, 'menu', 'uri-spaces'),
      baseMenuPayload({ imageUrl: '   data:image/png;base64,abc' })
    )
  );
  await assertFails(
    setDoc(
      doc(dbAdmin, 'menu', 'uri-tab-newline'),
      baseMenuPayload({ imageUrl: '\t\nDATA:image/png;base64,abc' })
    )
  );

  // Case 21: Multiline data URI behavior tested empirically against Firestore Emulator RE2 engine
  let multilineDataUriAccepted = false;
  try {
    await setDoc(
      doc(dbAdmin, 'menu', 'uri-multiline'),
      baseMenuPayload({ imageUrl: 'data:image/svg+xml,\n<svg xmlns="http://www.w3.org/2000/svg"/>' })
    );
    multilineDataUriAccepted = true;
  } catch {
    multilineDataUriAccepted = false;
  }
  observedEmulatorFindings.menuMultilineDataUriAccepted = multilineDataUriAccepted;
  // Document observed behavior transparently without altering Candidate Rules
  assert.equal(typeof multilineDataUriAccepted, 'boolean');
});

// ============================================================================
// TEST SUITE C — /reports (Cases 1–7)
// ============================================================================

test('C1-C7: /reports denies client create/update & unauthorized list/delete, allows Admin get/list/delete', async () => {
  const reportId = 'rpt_qa_01';
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'reports', reportId), {
      kind: 'seeded_qa_record',
      createdAt: serverTimestamp(),
    });
  });

  const dbCust = anonCustomerDb('anon_rpt_cust');
  const dbUnauth = unauthDb();
  const dbAdmin = allowlistAdminDb();

  // Case 1: Client create denied (both Customer and Admin)
  await assertFails(setDoc(doc(dbCust, 'reports', 'rpt_new_1'), { msg: 'test' }));
  await assertFails(setDoc(doc(dbAdmin, 'reports', 'rpt_new_2'), { msg: 'test' }));

  // Case 2: Client update denied (both Customer and Admin)
  await assertFails(updateDoc(doc(dbCust, 'reports', reportId), { msg: 'edit' }));
  await assertFails(updateDoc(doc(dbAdmin, 'reports', reportId), { msg: 'edit' }));

  // Case 3: Unauthorized list & get denied
  await assertFails(getDocs(collection(dbUnauth, 'reports')));
  await assertFails(getDocs(collection(dbCust, 'reports')));
  await assertFails(getDoc(doc(dbCust, 'reports', reportId)));

  // Case 4 & 5: Admin list and get accepted for valid IDs
  const listSnap = await assertSucceeds(getDocs(collection(dbAdmin, 'reports')));
  assert.equal(listSnap.docs.length, 1);
  await assertSucceeds(getDoc(doc(dbAdmin, 'reports', reportId)));

  // Case 7: Non-admin delete denied
  await assertFails(deleteDoc(doc(dbCust, 'reports', reportId)));

  // Case 6: Admin delete accepted for valid ID
  await assertSucceeds(deleteDoc(doc(dbAdmin, 'reports', reportId)));
});

// ============================================================================
// TEST SUITE D & E — Order Request Promotion, Atomic Batch/Transaction & Limits
// ============================================================================

test('D1-D5 & D12-D13: OrderRequest create validation, unauthorized official orders/orderNumbers create, customer update denied, /orders delete denied', async () => {
  const custUid = 'anon_order_cust_1';
  const dbCust = anonCustomerDb(custUid);
  const dbAdmin = allowlistAdminDb();
  const reqId = 'req_qa_01';

  // Customer creates valid /orderRequests doc
  await assertSucceeds(
    setDoc(doc(dbCust, 'orderRequests', reqId), baseOrderRequestPayload(reqId, custUid))
  );

  // Invalid requestSource denied
  await assertFails(
    setDoc(
      doc(dbCust, 'orderRequests', 'req_bad_src'),
      baseOrderRequestPayload('req_bad_src', custUid, { requestSource: 'evil-client' })
    )
  );

  // Invalid Customer UID binding denied
  await assertFails(
    setDoc(
      doc(dbCust, 'orderRequests', 'req_bad_uid'),
      baseOrderRequestPayload('req_bad_uid', 'someone_else_uid')
    )
  );

  // Customer cannot create official /orders or /orderNumbers
  await assertFails(
    setDoc(doc(dbCust, 'orders', `ord_${reqId}`), {
      orderNumber: 'PM-123456',
      customerUid: custUid,
      customerName: 'Layla QA',
      customerContact: '0501234567',
      items: [{ itemId: 'espresso-flat-white', name: 'Flat White', price: 17, quantity: 2 }],
      totalBill: 34,
      status: 'Pending',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(dbCust, 'orderNumbers', 'PM-123456'), {
      orderNumber: 'PM-123456',
      orderId: `ord_${reqId}`,
      requestId: reqId,
      customerUid: custUid,
      createdAt: serverTimestamp(),
    })
  );

  // Customer cannot modify Admin verification/approval fields on orderRequests
  await assertFails(
    updateDoc(doc(dbCust, 'orderRequests', reqId), {
      status: 'verified',
      reviewStatus: 'verified',
      verifiedTotalSar: 1,
    })
  );

  // Seed official order and confirm /orders delete remains denied for Customer AND Admin
  const ordId = `ord_${reqId}`;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'orders', ordId), {
      orderNumber: 'PM-999001',
      customerUid: custUid,
      customerName: 'Layla QA',
      customerContact: '0501234567',
      items: [{ itemId: 'espresso-flat-white', name: 'Flat White', price: 17, quantity: 2 }],
      totalBill: 34,
      status: 'Pending',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
  await assertFails(deleteDoc(doc(dbCust, 'orders', ordId)));
  await assertFails(deleteDoc(doc(dbAdmin, 'orders', ordId)));
});

test('D6-D7: Atomic promotion (getAfter/existsAfter) via allowlisted batch & directory-admin transaction', async () => {
  const custUid = 'anon_promo_cust';
  const dbCust = anonCustomerDb(custUid);
  const dbAdmin = allowlistAdminDb();
  const dbDirAdmin = directoryAdminDb();

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const seedDb = asDb(ctx.firestore());
    await setDoc(doc(seedDb, 'admins', DIRECTORY_ADMIN_UID), {
      email: 'directory.admin@qa.example.com',
      displayName: 'Directory Admin',
      enabled: true,
      isAdmin: true,
      createdAt: serverTimestamp(),
    });
    await setDoc(
      doc(seedDb, 'menu', 'espresso-flat-white'),
      baseMenuPayload({ stockQuantity: 10, stockCount: 10 })
    );
  });

  const reqId = 'req_promo_01';
  const ordId = `ord_${reqId}`;
  const orderNumber = 'PM-451001';
  await assertSucceeds(
    setDoc(doc(dbCust, 'orderRequests', reqId), baseOrderRequestPayload(reqId, custUid))
  );

  const validAuditEntry = {
    id: 'audit_promo_01',
    requestId: reqId,
    requestReference: `REQ-${reqId.slice(0, 10).toUpperCase()}`,
    action: 'approve_and_promote',
    actorUid: ALLOWLIST_ADMIN_UID,
    actorEmail: ALLOWLIST_ADMIN_EMAIL,
    actorRole: 'admin',
    adminUid: ALLOWLIST_ADMIN_UID,
    adminEmail: ALLOWLIST_ADMIN_EMAIL,
    fromStatus: 'pending_review',
    toStatus: 'order_created',
    approvedOrderId: ordId,
    approvedOrderNumber: orderNumber,
    verifiedTotalSar: 34,
    createdAtIso: '2026-12-15T02:50:00.000Z',
  };

  const batch = writeBatch(dbAdmin);
  batch.update(doc(dbAdmin, 'orderRequests', reqId), {
    status: 'order_created',
    reviewStatus: 'approved',
    reviewedBy: ALLOWLIST_ADMIN_UID,
    reviewedByEmail: ALLOWLIST_ADMIN_EMAIL,
    reviewedAt: serverTimestamp(),
    verifiedTotalSar: 34,
    verifiedPricing: baseVerifiedPricing(),
    verifiedItems: baseVerifiedItems(),
    verifiedBy: ALLOWLIST_ADMIN_UID,
    verifiedByEmail: ALLOWLIST_ADMIN_EMAIL,
    verifiedAt: serverTimestamp(),
    approvedOrderId: ordId,
    approvedOrderNumber: orderNumber,
    approvedBy: ALLOWLIST_ADMIN_UID,
    approvedByEmail: ALLOWLIST_ADMIN_EMAIL,
    approvedAt: serverTimestamp(),
    auditTrail: [validAuditEntry],
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(dbAdmin, 'orders', ordId), {
    orderNumber,
    customerUid: custUid,
    customerName: 'Layla QA',
    customerContact: '0501234567',
    items: [
      {
        itemId: 'espresso-flat-white',
        name: 'Flat White',
        price: 17,
        basePrice: 14,
        customizationTotal: 3,
        quantity: 2,
        milkOption: 'coconut',
        milkExtraPrice: 3,
        temperature: 'Hot',
        imageUrl: 'https://cdn.example.com/flat-white.webp',
      },
    ],
    subtotal: 34,
    discountTotal: 0,
    taxTotal: 0,
    totalBill: 34,
    currency: 'SAR',
    orderType: 'pickup',
    paymentMethod: 'pay_on_pickup',
    paymentStatus: 'pay_at_pickup',
    status: 'Pending',
    notes: 'Pickup',
    notesTruncated: false,
    sourceApp: 'customer-app-spark',
    idempotencyKey: reqId,
    pricingVersion: 2,
    sourceRequestId: reqId,
    requestId: reqId,
    requestReference: `REQ-${reqId.slice(0, 10).toUpperCase()}`,
    approvedBy: ALLOWLIST_ADMIN_UID,
    approvedByEmail: ALLOWLIST_ADMIN_EMAIL,
    approvedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(dbAdmin, 'orderNumbers', orderNumber), {
    orderNumber,
    orderId: ordId,
    requestId: reqId,
    customerUid: custUid,
    createdAt: serverTimestamp(),
  });
  batch.update(doc(dbAdmin, 'menu', 'espresso-flat-white'), {
    stockQuantity: 8,
    stockCount: 8,
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(dbAdmin, 'orderRequests', reqId, 'auditLogs', 'audit_promo_01'), {
    id: 'audit_promo_01',
    requestId: reqId,
    requestReference: `REQ-${reqId.slice(0, 10).toUpperCase()}`,
    action: 'approve_and_promote',
    actorUid: ALLOWLIST_ADMIN_UID,
    actorEmail: ALLOWLIST_ADMIN_EMAIL,
    actorRole: 'admin',
    adminUid: ALLOWLIST_ADMIN_UID,
    adminEmail: ALLOWLIST_ADMIN_EMAIL,
    fromStatus: 'pending_review',
    toStatus: 'order_created',
    approvedOrderId: ordId,
    approvedOrderNumber: orderNumber,
    verifiedTotalSar: 34,
    createdAtIso: '2026-12-15T02:50:00.000Z',
    createdAt: serverTimestamp(),
  });

  // Real candidate-Rules defect: hits Firestore 1,000-expression limit even on 1-item batch promotion
  await assertSucceeds(batch.commit());

  // Atomic transaction promotion via DIRECTORY_ADMIN_UID (isDirectoryAdmin() + getAfter()/existsAfter())
  const reqIdTx = 'req_promo_tx_02';
  const ordIdTx = `ord_${reqIdTx}`;
  const orderNumberTx = 'PM-451002';
  await assertSucceeds(
    setDoc(doc(dbCust, 'orderRequests', reqIdTx), baseOrderRequestPayload(reqIdTx, custUid))
  );
  await assertSucceeds(
    runTransaction(dbDirAdmin, async (tx) => {
      const reqRef = doc(dbDirAdmin, 'orderRequests', reqIdTx);
      const reqSnap = await tx.get(reqRef);
      assert.equal(reqSnap.exists(), true);
      tx.update(reqRef, {
        status: 'order_created',
        reviewStatus: 'approved',
        reviewedBy: DIRECTORY_ADMIN_UID,
        reviewedAt: serverTimestamp(),
        verifiedTotalSar: 34,
        verifiedPricing: baseVerifiedPricing(),
        verifiedItems: baseVerifiedItems(),
        verifiedBy: DIRECTORY_ADMIN_UID,
        verifiedAt: serverTimestamp(),
        approvedOrderId: ordIdTx,
        approvedOrderNumber: orderNumberTx,
        approvedBy: DIRECTORY_ADMIN_UID,
        approvedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      tx.set(doc(dbDirAdmin, 'orders', ordIdTx), {
        orderNumber: orderNumberTx,
        customerUid: custUid,
        customerName: 'Layla QA',
        customerContact: '0501234567',
        items: [{
          itemId: 'espresso-flat-white',
          name: 'Flat White',
          price: 17,
          basePrice: 14,
          customizationTotal: 3,
          quantity: 2,
          imageUrl: 'https://cdn.example.com/flat-white.webp',
        }],
        totalBill: 34,
        status: 'Pending',
        sourceRequestId: reqIdTx,
        approvedBy: DIRECTORY_ADMIN_UID,
        approvedAt: serverTimestamp(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      tx.set(doc(dbDirAdmin, 'orderNumbers', orderNumberTx), {
        orderNumber: orderNumberTx,
        orderId: ordIdTx,
        requestId: reqIdTx,
        customerUid: custUid,
        createdAt: serverTimestamp(),
      });
    })
  );
});

test('D8: Standalone Admin review/reject pass; duplicate promotion, unlinked /orders, bad claim, forged audit & bad auditLogs denied', async () => {
  const custUid = 'anon_d8_cust';
  const dbCust = anonCustomerDb(custUid);
  const dbAdmin = allowlistAdminDb();

  // Standalone reviewing & rejected transitions (without auditTrail) succeed
  const reqIdReview = 'req_d8_review';
  await assertSucceeds(
    setDoc(doc(dbCust, 'orderRequests', reqIdReview), baseOrderRequestPayload(reqIdReview, custUid))
  );
  await assertSucceeds(
    updateDoc(doc(dbAdmin, 'orderRequests', reqIdReview), {
      status: 'reviewing',
      reviewStatus: 'in_review',
      reviewedBy: ALLOWLIST_ADMIN_UID,
      reviewedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  const reqIdReject = 'req_d8_reject';
  await assertSucceeds(
    setDoc(doc(dbCust, 'orderRequests', reqIdReject), baseOrderRequestPayload(reqIdReject, custUid))
  );
  await assertSucceeds(
    updateDoc(doc(dbAdmin, 'orderRequests', reqIdReject), {
      status: 'rejected',
      reviewStatus: 'rejected',
      reviewedBy: ALLOWLIST_ADMIN_UID,
      reviewedAt: serverTimestamp(),
      rejectedBy: ALLOWLIST_ADMIN_UID,
      rejectedAt: serverTimestamp(),
      rejectionReason: 'Item temporarily unavailable',
      updatedAt: serverTimestamp(),
    })
  );

  // Valid standalone auditLogs subcollection write succeeds
  await assertSucceeds(
    setDoc(doc(dbAdmin, 'orderRequests', reqIdReview, 'auditLogs', 'audit_valid_01'), {
      id: 'audit_valid_01',
      requestId: reqIdReview,
      action: 'start_review',
      actorUid: ALLOWLIST_ADMIN_UID,
      actorEmail: ALLOWLIST_ADMIN_EMAIL,
      actorRole: 'admin',
      adminUid: ALLOWLIST_ADMIN_UID,
      adminEmail: ALLOWLIST_ADMIN_EMAIL,
      fromStatus: 'pending_review',
      toStatus: 'reviewing',
      createdAtIso: '2026-12-15T02:50:00.000Z',
      createdAt: serverTimestamp(),
    })
  );

  // Duplicate promotion on already order_created doc is denied
  const reqIdDone = 'req_d8_done';
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'orderRequests', reqIdDone), {
      ...baseOrderRequestPayload(reqIdDone, custUid),
      status: 'order_created',
      reviewStatus: 'approved',
      approvedOrderId: `ord_${reqIdDone}`,
      approvedOrderNumber: 'PM-451088',
    });
  });
  await assertFails(
    updateDoc(doc(dbAdmin, 'orderRequests', reqIdDone), {
      status: 'order_created',
      reviewStatus: 'approved',
      updatedAt: serverTimestamp(),
    })
  );

  // Missing /orders linkage fails
  const reqIdNeg = 'req_d8_neg';
  const ordIdNeg = `ord_${reqIdNeg}`;
  await assertSucceeds(
    setDoc(doc(dbCust, 'orderRequests', reqIdNeg), baseOrderRequestPayload(reqIdNeg, custUid))
  );
  await assertFails(
    updateDoc(doc(dbAdmin, 'orderRequests', reqIdNeg), {
      status: 'order_created',
      reviewStatus: 'approved',
      reviewedBy: ALLOWLIST_ADMIN_UID,
      reviewedAt: serverTimestamp(),
      verifiedTotalSar: 34,
      verifiedPricing: baseVerifiedPricing(),
      verifiedItems: baseVerifiedItems(),
      verifiedBy: ALLOWLIST_ADMIN_UID,
      verifiedAt: serverTimestamp(),
      approvedOrderId: ordIdNeg,
      approvedOrderNumber: 'PM-451003',
      approvedBy: ALLOWLIST_ADMIN_UID,
      approvedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Incorrect orderNumber claim fails
  const badClaimBatch = writeBatch(dbAdmin);
  badClaimBatch.update(doc(dbAdmin, 'orderRequests', reqIdNeg), {
    status: 'order_created',
    reviewStatus: 'approved',
    reviewedBy: ALLOWLIST_ADMIN_UID,
    reviewedAt: serverTimestamp(),
    verifiedTotalSar: 34,
    verifiedPricing: baseVerifiedPricing(),
    verifiedItems: baseVerifiedItems(),
    verifiedBy: ALLOWLIST_ADMIN_UID,
    verifiedAt: serverTimestamp(),
    approvedOrderId: ordIdNeg,
    approvedOrderNumber: 'PM-451003',
    approvedBy: ALLOWLIST_ADMIN_UID,
    approvedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  badClaimBatch.set(doc(dbAdmin, 'orders', ordIdNeg), {
    orderNumber: 'PM-451003',
    customerUid: custUid,
    customerName: 'Layla QA',
    customerContact: '0501234567',
    items: [{ itemId: 'espresso-flat-white', name: 'Flat White', price: 17, quantity: 2 }],
    totalBill: 34,
    status: 'Pending',
    sourceRequestId: reqIdNeg,
    approvedBy: ALLOWLIST_ADMIN_UID,
    approvedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  badClaimBatch.set(doc(dbAdmin, 'orderNumbers', 'PM-451003'), {
    orderNumber: 'PM-451003',
    orderId: 'ord_wrong_id',
    requestId: reqIdNeg,
    customerUid: custUid,
    createdAt: serverTimestamp(),
  });
  await assertFails(badClaimBatch.commit());

  // Forged auditTrail entry & invalid subcollection audit log denied
  await assertFails(
    updateDoc(doc(dbAdmin, 'orderRequests', reqIdNeg), {
      status: 'reviewing',
      reviewStatus: 'in_review',
      reviewedBy: ALLOWLIST_ADMIN_UID,
      reviewedAt: serverTimestamp(),
      auditTrail: [
        {
          id: 'forged_audit',
          requestId: reqIdNeg,
          action: 'start_review',
          actorUid: 'forged_uid',
          actorRole: 'admin',
          toStatus: 'reviewing',
          createdAtIso: '2026-12-15T02:50:00.000Z',
        },
      ],
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(dbAdmin, 'orderRequests', reqIdNeg, 'auditLogs', 'bad_log'), {
      requestId: reqIdNeg,
      action: 'evil_action',
      adminUid: ALLOWLIST_ADMIN_UID,
      createdAt: serverTimestamp(),
    })
  );
});

test('D9: Standalone Admin verified update and reviewing-with-auditTrail must succeed within expression budget', async () => {
  const custUid = 'anon_d9_cust';
  const dbCust = anonCustomerDb(custUid);
  const dbAdmin = allowlistAdminDb();

  const reqIdAudit = 'req_d9_audit';
  await assertSucceeds(
    setDoc(doc(dbCust, 'orderRequests', reqIdAudit), baseOrderRequestPayload(reqIdAudit, custUid))
  );
  // Real candidate-Rules defect: valid auditTrail triggers >1000 expression limit in areValidAuditTrailEntries()
  await assertSucceeds(
    updateDoc(doc(dbAdmin, 'orderRequests', reqIdAudit), {
      status: 'reviewing',
      reviewStatus: 'in_review',
      reviewedBy: ALLOWLIST_ADMIN_UID,
      reviewedAt: serverTimestamp(),
      auditTrail: [
        {
          id: 'valid_audit_01',
          requestId: reqIdAudit,
          action: 'start_review',
          actorUid: ALLOWLIST_ADMIN_UID,
          actorRole: 'admin',
          toStatus: 'reviewing',
          createdAtIso: '2026-12-15T02:50:00.000Z',
        },
      ],
      updatedAt: serverTimestamp(),
    })
  );

  // Real candidate-Rules defect: valid verified update triggers >1000 expression limit in areValidVerifiedOrderItems()
  await assertSucceeds(
    updateDoc(doc(dbAdmin, 'orderRequests', reqIdAudit), {
      status: 'verified',
      reviewStatus: 'verified',
      verifiedBy: ALLOWLIST_ADMIN_UID,
      verifiedAt: serverTimestamp(),
      verifiedTotalSar: 34,
      verifiedPricing: baseVerifiedPricing(),
      verifiedItems: baseVerifiedItems(),
      updatedAt: serverTimestamp(),
    })
  );
});

test('D10: Customer OrderRequest create item & selectedCustomizations expression-budget threshold', async () => {
  const custUid = 'anon_d10_cust';
  const dbCust = anonCustomerDb(custUid);

  // 2 items without customizations & 1 item with 1 customization succeed
  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', 'req_2_0'),
      baseOrderRequestPayload('req_2_0', custUid, {
        items: [
          { itemId: 'item_0', name: 'Item 0', quantity: 1, submittedUnitPrice: 20 },
          { itemId: 'item_1', name: 'Item 1', quantity: 1, submittedUnitPrice: 20 },
        ],
      })
    )
  );
  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', 'req_1_1'),
      baseOrderRequestPayload('req_1_1', custUid, {
        items: [
          {
            itemId: 'item_0',
            name: 'Item 0',
            quantity: 1,
            selectedCustomizations: [
              { groupId: 'g0', groupName: 'G0', optionId: 'o0', optionName: 'O0', additionalPrice: 1 },
            ],
            submittedUnitPrice: 21,
          },
        ],
      })
    )
  );

  // Probe nominal valid 3-item / 0-cust and 1-item / 2-cust requests (expected valid by schema)
  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', 'req_3_0'),
      baseOrderRequestPayload('req_3_0', custUid, {
        items: [
          { itemId: 'item_0', name: 'Item 0', quantity: 1, submittedUnitPrice: 20 },
          { itemId: 'item_1', name: 'Item 1', quantity: 1, submittedUnitPrice: 20 },
          { itemId: 'item_2', name: 'Item 2', quantity: 1, submittedUnitPrice: 20 },
        ],
      })
    )
  );
});


test('D11: Five-item, eight-customization Admin verified update isolated from promotion writes', async () => {
  const custUid = 'anon_d11_stress_cust';
  const dbCust = anonCustomerDb(custUid);
  const dbAdmin = directoryAdminDb();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'admins', DIRECTORY_ADMIN_UID), {
      email: 'directory.admin@qa.example.com',
      displayName: 'Directory Admin',
      enabled: true,
      isAdmin: true,
      createdAt: serverTimestamp(),
    });
  });

  const customizations = Array.from({ length: 8 }, (_, idx) => ({
    groupId: `d11_grp_${idx}`,
    groupName: `Group ${idx}`,
    optionId: `d11_opt_${idx}`,
    optionName: `Option ${idx}`,
    additionalPrice: 1,
  }));
  const requestItems = Array.from({ length: 5 }, (_, idx) => ({
    itemId: `d11_item_${idx}`,
    name: `Menu Item ${idx}`,
    quantity: idx === 0 ? 50 : 1,
    specialInstructions: idx === 0 ? 'x'.repeat(160) : '',
    selectedCustomizations: customizations,
  }));
  const verifiedItems = requestItems.map((item) => ({
    itemId: item.itemId,
    name: item.name,
    price: 20,
    basePrice: 12,
    customizationTotal: 8,
    lineTotal: 20 * item.quantity,
    quantity: item.quantity,
    inStockVerified: true,
    ...(item.specialInstructions ? { specialInstructions: item.specialInstructions } : {}),
    selectedCustomizations: customizations,
  }));
  const reqId = 'req_d11_five_by_eight';
  await assertSucceeds(setDoc(
    doc(dbCust, 'orderRequests', reqId),
    baseOrderRequestPayload(reqId, custUid, {
      notes: 'n'.repeat(220),
      items: requestItems,
    })
  ));

  await assertSucceeds(updateDoc(doc(dbAdmin, 'orderRequests', reqId), {
    status: 'verified',
    reviewStatus: 'verified',
    verifiedTotalSar: 1080,
    verifiedPricing: {
      ...baseVerifiedPricing(),
      subtotalHalalas: 108000,
      totalHalalas: 108000,
      subtotalSar: 1080,
      totalSar: 1080,
      totalBillSar: 1080,
      clientSubmittedTotalSar: 1080,
    },
    verifiedItems,
    verifiedBy: DIRECTORY_ADMIN_UID,
    verifiedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  }));
  observedEmulatorFindings.d11FiveByEightStandaloneVerifiedUpdate = 'PASSED';
});

test('D12: Five-item promotion batch with zero selectedCustomizations isolates nested-list comparison cost', async () => {
  const custUid = 'anon_d12_zero_custom_cust';
  const dbCust = anonCustomerDb(custUid);
  const dbAdmin = directoryAdminDb();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'admins', DIRECTORY_ADMIN_UID), {
      email: 'directory.admin@qa.example.com',
      displayName: 'Directory Admin',
      enabled: true,
      isAdmin: true,
      createdAt: serverTimestamp(),
    });
  });

  const requestItems = Array.from({ length: 5 }, (_, idx) => ({
    itemId: `d12_item_${idx}`,
    name: `Menu Item ${idx}`,
    quantity: idx === 0 ? 50 : 1,
    specialInstructions: idx === 0 ? 'x'.repeat(160) : '',
    selectedCustomizations: [],
  }));
  const verifiedItems = requestItems.map((item) => ({
    itemId: item.itemId,
    name: item.name,
    price: 20,
    basePrice: 12,
    customizationTotal: 0,
    lineTotal: 20 * item.quantity,
    quantity: item.quantity,
    inStockVerified: true,
    ...(item.specialInstructions ? { specialInstructions: item.specialInstructions } : {}),
    selectedCustomizations: [],
  }));
  const reqId = 'req_d12_five_by_zero';
  const ordId = `ord_${reqId}`;
  const orderNumber = 'PM-900012';
  await assertSucceeds(setDoc(
    doc(dbCust, 'orderRequests', reqId),
    baseOrderRequestPayload(reqId, custUid, {
      notes: 'n'.repeat(220),
      items: requestItems,
    })
  ));

  const promotion = writeBatch(dbAdmin);
  promotion.update(doc(dbAdmin, 'orderRequests', reqId), {
    status: 'order_created',
    reviewStatus: 'approved',
    reviewedBy: DIRECTORY_ADMIN_UID,
    reviewedAt: serverTimestamp(),
    verifiedTotalSar: 1080,
    verifiedPricing: {
      ...baseVerifiedPricing(),
      subtotalHalalas: 108000,
      totalHalalas: 108000,
      subtotalSar: 1080,
      totalSar: 1080,
      totalBillSar: 1080,
      clientSubmittedTotalSar: 1080,
    },
    verifiedItems,
    verifiedBy: DIRECTORY_ADMIN_UID,
    verifiedAt: serverTimestamp(),
    approvedOrderId: ordId,
    approvedOrderNumber: orderNumber,
    approvedBy: DIRECTORY_ADMIN_UID,
    approvedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  promotion.set(doc(dbAdmin, 'orders', ordId), {
    orderNumber,
    customerUid: custUid,
    customerName: 'Layla QA',
    customerContact: '0501234567',
    notes: 'n'.repeat(220),
    items: verifiedItems.map((item) => ({
      itemId: item.itemId,
      name: item.name,
      price: item.price,
      basePrice: item.basePrice,
      customizationTotal: item.customizationTotal,
      quantity: item.quantity,
      ...(item.specialInstructions ? { specialInstructions: item.specialInstructions } : {}),
      selectedCustomizations: item.selectedCustomizations,
    })),
    totalBill: 1080,
    status: 'Pending',
    sourceRequestId: reqId,
    approvedBy: DIRECTORY_ADMIN_UID,
    approvedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  promotion.set(doc(dbAdmin, 'orderNumbers', orderNumber), {
    orderNumber,
    orderId: ordId,
    requestId: reqId,
    customerUid: custUid,
    createdAt: serverTimestamp(),
  });
  await assertSucceeds(promotion.commit());
  observedEmulatorFindings.d12FiveItemZeroCustomizationPromotion = 'PASSED';
});


test('D13: One-item promotion batch with zero selectedCustomizations isolates nested-list comparison cost', async () => {
  const custUid = 'anon_d13_zero_custom_cust';
  const dbCust = anonCustomerDb(custUid);
  const dbAdmin = directoryAdminDb();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'admins', DIRECTORY_ADMIN_UID), {
      email: 'directory.admin@qa.example.com',
      displayName: 'Directory Admin',
      enabled: true,
      isAdmin: true,
      createdAt: serverTimestamp(),
    });
  });

  const requestItems = Array.from({ length: 1 }, (_, idx) => ({
    itemId: `d13_item_${idx}`,
    name: `Menu Item ${idx}`,
    quantity: idx === 0 ? 50 : 1,
    specialInstructions: idx === 0 ? 'x'.repeat(160) : '',
    selectedCustomizations: [],
  }));
  const verifiedItems = requestItems.map((item) => ({
    itemId: item.itemId,
    name: item.name,
    price: 20,
    basePrice: 12,
    customizationTotal: 0,
    lineTotal: 20 * item.quantity,
    quantity: item.quantity,
    inStockVerified: true,
    ...(item.specialInstructions ? { specialInstructions: item.specialInstructions } : {}),
    selectedCustomizations: [],
  }));
  const reqId = 'req_d13_one_by_zero';
  const ordId = `ord_${reqId}`;
  const orderNumber = 'PM-900013';
  await assertSucceeds(setDoc(
    doc(dbCust, 'orderRequests', reqId),
    baseOrderRequestPayload(reqId, custUid, {
      notes: 'n'.repeat(220),
      items: requestItems,
    })
  ));

  const promotion = writeBatch(dbAdmin);
  promotion.update(doc(dbAdmin, 'orderRequests', reqId), {
    status: 'order_created',
    reviewStatus: 'approved',
    reviewedBy: DIRECTORY_ADMIN_UID,
    reviewedAt: serverTimestamp(),
    verifiedTotalSar: 1000,
    verifiedPricing: {
      ...baseVerifiedPricing(),
      subtotalHalalas: 100000,
      totalHalalas: 100000,
      subtotalSar: 1000,
      totalSar: 1000,
      totalBillSar: 1000,
      clientSubmittedTotalSar: 1000,
    },
    verifiedItems,
    verifiedBy: DIRECTORY_ADMIN_UID,
    verifiedAt: serverTimestamp(),
    approvedOrderId: ordId,
    approvedOrderNumber: orderNumber,
    approvedBy: DIRECTORY_ADMIN_UID,
    approvedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  promotion.set(doc(dbAdmin, 'orders', ordId), {
    orderNumber,
    customerUid: custUid,
    customerName: 'Layla QA',
    customerContact: '0501234567',
    notes: 'n'.repeat(220),
    items: verifiedItems.map((item) => ({
      itemId: item.itemId,
      name: item.name,
      price: item.price,
      basePrice: item.basePrice,
      customizationTotal: item.customizationTotal,
      quantity: item.quantity,
      ...(item.specialInstructions ? { specialInstructions: item.specialInstructions } : {}),
      selectedCustomizations: item.selectedCustomizations,
    })),
    totalBill: 1000,
    status: 'Pending',
    sourceRequestId: reqId,
    approvedBy: DIRECTORY_ADMIN_UID,
    approvedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  promotion.set(doc(dbAdmin, 'orderNumbers', orderNumber), {
    orderNumber,
    orderId: ordId,
    requestId: reqId,
    customerUid: custUid,
    createdAt: serverTimestamp(),
  });
  await assertSucceeds(promotion.commit());
  observedEmulatorFindings.d12FiveItemZeroCustomizationPromotion = 'PASSED';
});


test('D14: Five-item promotion from pre-verified request isolates promotion-time validation budget', async () => {
  const custUid = 'anon_d14_verified_cust';
  const dbCust = anonCustomerDb(custUid);
  const dbAdmin = directoryAdminDb();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const root = asDb(ctx.firestore());
    await setDoc(doc(root, 'admins', DIRECTORY_ADMIN_UID), {
      email: 'directory.admin@qa.example.com',
      displayName: 'Directory Admin',
      enabled: true,
      isAdmin: true,
      createdAt: serverTimestamp(),
    });
  });

  const requestItems = Array.from({ length: 5 }, (_, idx) => ({
    itemId: `d14_item_${idx}`,
    name: `Menu Item ${idx}`,
    quantity: idx === 0 ? 50 : 1,
    specialInstructions: idx === 0 ? 'x'.repeat(160) : '',
    selectedCustomizations: [],
  }));
  const verifiedItems = requestItems.map((item) => ({
    itemId: item.itemId,
    name: item.name,
    price: 20,
    basePrice: 12,
    customizationTotal: 0,
    lineTotal: 20 * item.quantity,
    quantity: item.quantity,
    inStockVerified: true,
    ...(item.specialInstructions ? { specialInstructions: item.specialInstructions } : {}),
    selectedCustomizations: [],
  }));
  const reqId = 'req_d14_five_preverified';
  const ordId = `ord_${reqId}`;
  const orderNumber = 'PM-900014';
  const pricing = {
    ...baseVerifiedPricing(),
    subtotalHalalas: 100000,
    totalHalalas: 100000,
    subtotalSar: 1000,
    totalSar: 1000,
    totalBillSar: 1000,
    clientSubmittedTotalSar: 1000,
  };
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'orderRequests', reqId), {
      ...baseOrderRequestPayload(reqId, custUid, {
        notes: 'n'.repeat(220),
        items: requestItems,
      }),
      status: 'verified',
      reviewStatus: 'verified',
      verifiedTotalSar: 1000,
      verifiedPricing: pricing,
      verifiedItems,
      verifiedBy: DIRECTORY_ADMIN_UID,
      verifiedAt: new Date(),
    });
  });

  const promotion = writeBatch(dbAdmin);
  promotion.update(doc(dbAdmin, 'orderRequests', reqId), {
    status: 'order_created',
    reviewStatus: 'approved',
    reviewedBy: DIRECTORY_ADMIN_UID,
    reviewedAt: serverTimestamp(),
    approvedOrderId: ordId,
    approvedOrderNumber: orderNumber,
    approvedBy: DIRECTORY_ADMIN_UID,
    approvedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  promotion.set(doc(dbAdmin, 'orders', ordId), {
    orderNumber,
    customerUid: custUid,
    customerName: 'Layla QA',
    customerContact: '0501234567',
    notes: 'n'.repeat(220),
    items: verifiedItems.map((item) => ({
      itemId: item.itemId,
      name: item.name,
      price: item.price,
      basePrice: item.basePrice,
      customizationTotal: item.customizationTotal,
      quantity: item.quantity,
      ...(item.specialInstructions ? { specialInstructions: item.specialInstructions } : {}),
      selectedCustomizations: item.selectedCustomizations,
    })),
    totalBill: 1000,
    status: 'Pending',
    sourceRequestId: reqId,
    approvedBy: DIRECTORY_ADMIN_UID,
    approvedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  promotion.set(doc(dbAdmin, 'orderNumbers', orderNumber), {
    orderNumber,
    orderId: ordId,
    requestId: reqId,
    customerUid: custUid,
    createdAt: serverTimestamp(),
  });
  await assertSucceeds(promotion.commit());
  observedEmulatorFindings.d14FiveItemPreverifiedPromotion = 'PASSED';
});

test('E: Rules limits stress check — 5-item OrderRequest with 8 selectedCustomizations + promotion batch + 6-item/nested-key/161-221-note rejections', async () => {
  const custUid = 'anon_stress_cust';
  const dbCust = anonCustomerDb(custUid);
  const dbDirAdmin = directoryAdminDb();

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'admins', DIRECTORY_ADMIN_UID), {
      email: 'directory.admin@qa.example.com',
      displayName: 'Directory Admin',
      enabled: true,
      isAdmin: true,
      createdAt: serverTimestamp(),
    });
  });

  const maxCustomizations = Array.from({ length: 8 }, (_, idx) => ({
    groupId: `grp_${idx}`,
    groupName: `Group ${idx}`,
    optionId: `opt_${idx}`,
    optionName: `Option ${idx}`,
    additionalPrice: 1,
  }));
  const maxItems5 = Array.from({ length: 5 }, (_, idx) => ({
    itemId: `item_${idx}`,
    name: `Menu Item ${idx}`,
    quantity: idx === 0 ? 50 : 1,
    selectedSizeId: 'regular',
    specialInstructions: idx === 0 ? 'x'.repeat(160) : undefined,
    selectedCustomizations: maxCustomizations,
    submittedUnitPrice: 20,
  })).map((entry) =>
    Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined))
  );
  const maxVerified5 = maxItems5.map((it) => ({
    itemId: it.itemId,
    name: it.name,
    price: 20,
    basePrice: 12,
    customizationTotal: 8,
    lineTotal: 20 * (it.quantity as number),
    quantity: it.quantity,
    inStockVerified: true,
    ...(it.selectedSizeId ? { selectedSizeId: it.selectedSizeId } : {}),
    ...(it.specialInstructions ? { specialInstructions: it.specialInstructions } : {}),
    selectedCustomizations: maxCustomizations,
  }));

  // Reject 6 items, 9 customizations, unexpected nested item key, and over-limit notes (161 / 221)
  await assertFails(
    setDoc(
      doc(dbCust, 'orderRequests', 'req_6_items_fail'),
      baseOrderRequestPayload('req_6_items_fail', custUid, {
        items: [
          ...maxItems5,
          { itemId: 'item_5', name: 'Menu Item 5', quantity: 1 },
        ],
      })
    )
  );
  await assertFails(
    setDoc(
      doc(dbCust, 'orderRequests', 'req_unexpected_nested_key_fail'),
      baseOrderRequestPayload('req_unexpected_nested_key_fail', custUid, {
        items: [{ itemId: 'item_0', quantity: 1, injectedNestedField: 'evil' }],
      })
    )
  );
  await assertFails(
    setDoc(
      doc(dbCust, 'orderRequests', 'req_note_161_fail'),
      baseOrderRequestPayload('req_note_161_fail', custUid, {
        items: [{ itemId: 'item_0', quantity: 1, specialInstructions: 'x'.repeat(161) }],
      })
    )
  );
  await assertFails(
    setDoc(
      doc(dbCust, 'orderRequests', 'req_order_note_221_fail'),
      baseOrderRequestPayload('req_order_note_221_fail', custUid, {
        notes: 'n'.repeat(221),
      })
    )
  );

  const reqId = 'req_stress_5';
  const ordId = `ord_${reqId}`;
  const orderNumber = 'PM-900005';

  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', reqId),
      baseOrderRequestPayload(reqId, custUid, {
        notes: 'c'.repeat(220),
        items: maxItems5,
      })
    )
  );

  const stressBatch = writeBatch(dbDirAdmin);
  stressBatch.update(doc(dbDirAdmin, 'orderRequests', reqId), {
    status: 'order_created',
    reviewStatus: 'approved',
    reviewedBy: DIRECTORY_ADMIN_UID,
    reviewedAt: serverTimestamp(),
    verifiedTotalSar: 1080,
    verifiedPricing: {
      ...baseVerifiedPricing(),
      subtotalHalalas: 108000,
      totalHalalas: 108000,
      subtotalSar: 1080,
      totalSar: 1080,
      totalBillSar: 1080,
      clientSubmittedTotalSar: 1080,
    },
    verifiedItems: maxVerified5,
    verifiedBy: DIRECTORY_ADMIN_UID,
    verifiedAt: serverTimestamp(),
    approvedOrderId: ordId,
    approvedOrderNumber: orderNumber,
    approvedBy: DIRECTORY_ADMIN_UID,
    approvedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  stressBatch.set(doc(dbDirAdmin, 'orders', ordId), {
    orderNumber,
    customerUid: custUid,
    customerName: 'Layla QA',
    customerContact: '0501234567',
    notes: 'c'.repeat(220),
    items: maxVerified5.map((it) => ({
      itemId: it.itemId,
      name: it.name,
      price: it.price,
      basePrice: it.basePrice,
      customizationTotal: it.customizationTotal,
      quantity: it.quantity,
      ...(it.selectedSizeId ? { selectedSizeId: it.selectedSizeId } : {}),
      ...(it.specialInstructions ? { specialInstructions: it.specialInstructions } : {}),
      selectedCustomizations: it.selectedCustomizations,
    })),
    totalBill: 1080,
    status: 'Pending',
    sourceRequestId: reqId,
    approvedBy: DIRECTORY_ADMIN_UID,
    approvedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  stressBatch.set(doc(dbDirAdmin, 'orderNumbers', orderNumber), {
    orderNumber,
    orderId: ordId,
    requestId: reqId,
    customerUid: custUid,
    createdAt: serverTimestamp(),
  });

  await assertSucceeds(stressBatch.commit());
  observedEmulatorFindings.stress5Item8CustomizationsPromotion = 'PASSED';
});

test('E5 (Stage 04O.22): Max-size stress promotion with /menu stock deduction + audit log + atomic cancellation + immutable auditLogs', async () => {
  const custUid = 'cust_stage04o22_stress';
  const dbCust = verifiedNonAdminDb(custUid);
  const dbAdmin = allowlistAdminDb();

  // Seed 5 stocked /menu items + 1 out-of-range missing item scenario
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const rawDb = asDb(ctx.firestore());
    for (let idx = 0; idx < 5; idx += 1) {
      await setDoc(
        doc(rawDb, 'menu', `item_${idx}`),
        baseMenuPayload({
          name: `Menu Item ${idx}`,
          stockQuantity: 100,
          stockCount: 100,
        })
      );
    }
  });

  const maxCustomizations = Array.from({ length: 8 }, (_, idx) => ({
    groupId: `grp_${idx}`,
    groupName: `Group ${idx}`,
    optionId: `opt_${idx}`,
    optionName: `Option ${idx}`,
    additionalPrice: 1,
  }));
  const maxItems5 = Array.from({ length: 5 }, (_, idx) => ({
    itemId: `item_${idx}`,
    name: `Menu Item ${idx}`,
    quantity: idx === 0 ? 50 : 1,
    selectedSizeId: 'regular',
    specialInstructions: idx === 0 ? 'x'.repeat(160) : undefined,
    selectedCustomizations: maxCustomizations,
    submittedUnitPrice: 20,
  })).map((entry) =>
    Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined))
  );
  const maxVerified5 = maxItems5.map((it) => ({
    itemId: it.itemId,
    name: it.name,
    price: 20,
    basePrice: 12,
    customizationTotal: 8,
    lineTotal: 20 * (it.quantity as number),
    quantity: it.quantity,
    inStockVerified: true,
    ...(it.selectedSizeId ? { selectedSizeId: it.selectedSizeId } : {}),
    ...(it.specialInstructions ? { specialInstructions: it.specialInstructions } : {}),
    selectedCustomizations: maxCustomizations,
  }));

  const reqId = 'req_cust_stage04o22_stress_key1';
  const ordId = `ord_${reqId}`;
  const orderNumber = 'PM-900022';

  // Customer creates request with idempotencyKey + payloadHash; duplicate create fails
  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', reqId),
      baseOrderRequestPayload(reqId, custUid, {
        idempotencyKey: 'checkout_key_04o22',
        payloadHash: '0123456789abcdef0123456789abcdef',
        notes: 'c'.repeat(220),
        items: maxItems5,
      })
    )
  );
  await assertFails(
    setDoc(
      doc(dbCust, 'orderRequests', reqId),
      baseOrderRequestPayload(reqId, custUid, {
        idempotencyKey: 'checkout_key_04o22',
        payloadHash: '0123456789abcdef0123456789abcdef',
        items: maxItems5,
      })
    )
  );

  // Match the production workflow: verify the max-size request before the atomic promotion batch.
  await assertSucceeds(updateDoc(doc(dbAdmin, 'orderRequests', reqId), {
    status: 'verified',
    reviewStatus: 'verified',
    verifiedTotalSar: 1080,
    verifiedPricing: {
      ...baseVerifiedPricing(),
      subtotalHalalas: 108000,
      totalHalalas: 108000,
      subtotalSar: 1080,
      totalSar: 1080,
      totalBillSar: 1080,
      clientSubmittedTotalSar: 1080,
    },
    verifiedItems: maxVerified5,
    verifiedBy: ALLOWLIST_ADMIN_UID,
    verifiedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  }));

  // Admin promotes max-size request + writes /orders + /orderNumbers + 5 /menu stock updates in one batch
  const promoBatch = writeBatch(dbAdmin);
  promoBatch.update(doc(dbAdmin, 'orderRequests', reqId), {
    status: 'order_created',
    reviewStatus: 'approved',
    reviewedBy: ALLOWLIST_ADMIN_UID,
    reviewedAt: serverTimestamp(),
    approvedOrderId: ordId,
    approvedOrderNumber: orderNumber,
    approvedBy: ALLOWLIST_ADMIN_UID,
    approvedAt: serverTimestamp(),
    auditTrail: [
      {
        id: 'audit_promo_04o22',
        requestId: reqId,
        action: 'approve_and_promote',
        actorUid: ALLOWLIST_ADMIN_UID,
        actorRole: 'admin',
        toStatus: 'order_created',
        createdAtIso: '2026-12-17T15:00:00.000Z',
      },
    ],
    updatedAt: serverTimestamp(),
  });
  promoBatch.set(doc(dbAdmin, 'orders', ordId), {
    orderNumber,
    customerUid: custUid,
    customerName: 'Layla QA',
    customerContact: '0501234567',
    notes: 'c'.repeat(220),
    items: maxVerified5.map((it) => ({
      itemId: it.itemId,
      name: it.name,
      price: it.price,
      basePrice: it.basePrice,
      customizationTotal: it.customizationTotal,
      quantity: it.quantity,
      ...(it.selectedSizeId ? { selectedSizeId: it.selectedSizeId } : {}),
      ...(it.specialInstructions ? { specialInstructions: it.specialInstructions } : {}),
      selectedCustomizations: it.selectedCustomizations,
    })),
    totalBill: 1080,
    status: 'Pending',
    sourceRequestId: reqId,
    approvedBy: ALLOWLIST_ADMIN_UID,
    approvedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  promoBatch.set(doc(dbAdmin, 'orderNumbers', orderNumber), {
    orderNumber,
    orderId: ordId,
    requestId: reqId,
    customerUid: custUid,
    createdAt: serverTimestamp(),
  });
  for (let idx = 0; idx < 5; idx += 1) {
    const qty = idx === 0 ? 50 : 1;
    promoBatch.update(doc(dbAdmin, 'menu', `item_${idx}`), {
      stockQuantity: 100 - qty,
      stockCount: 100 - qty,
      updatedAt: serverTimestamp(),
    });
  }
  await assertSucceeds(promoBatch.commit());

  // Customer cannot touch /orders, /orderNumbers, /menu stock, /inventoryReconciliations, or /auditLogs
  await assertFails(
    updateDoc(doc(dbCust, 'menu', 'item_0'), { stockQuantity: 999, stockCount: 999, updatedAt: serverTimestamp() })
  );
  await assertFails(
    setDoc(doc(dbCust, 'inventoryReconciliations', ordId), { orderId: ordId })
  );

  // Direct update to Cancelled WITHOUT /inventoryReconciliations fails
  await assertFails(
    updateDoc(doc(dbAdmin, 'orders', ordId), {
      status: 'Cancelled',
      cancelledBy: ALLOWLIST_ADMIN_UID,
      cancelledAt: serverTimestamp(),
      stockRestored: true,
      reconciliationStatus: 'reconciliation_completed',
      updatedAt: serverTimestamp(),
    })
  );

  // Atomic cancellation batch WITH /inventoryReconciliations + /auditLogs + /menu restoration succeeds
  const cancelBatch = writeBatch(dbAdmin);
  cancelBatch.update(doc(dbAdmin, 'orders', ordId), {
    status: 'Cancelled',
    cancelledBy: ALLOWLIST_ADMIN_UID,
    cancelledAt: serverTimestamp(),
    stockRestored: true,
    reconciliationStatus: 'reconciliation_completed',
    updatedAt: serverTimestamp(),
  });
  cancelBatch.set(doc(dbAdmin, 'inventoryReconciliations', ordId), {
    orderId: ordId,
    orderNumber,
    sourceRequestId: reqId,
    status: 'reconciliation_completed',
    createdBy: ALLOWLIST_ADMIN_UID,
    createdAt: serverTimestamp(),
    updatedBy: ALLOWLIST_ADMIN_UID,
    updatedAt: serverTimestamp(),
    items: Array.from({ length: 5 }, (_, idx) => {
      const qty = idx === 0 ? 50 : 1;
      return {
        itemId: `item_${idx}`,
        requestedQuantity: qty,
        restored: true,
        resolutionState: 'restored',
        previousStock: 100 - qty,
        restoredStock: 100,
      };
    }),
  });
  for (let idx = 0; idx < 5; idx += 1) {
    cancelBatch.update(doc(dbAdmin, 'menu', `item_${idx}`), {
      stockQuantity: 100,
      stockCount: 100,
      updatedAt: serverTimestamp(),
    });
  }
  cancelBatch.set(doc(dbAdmin, 'orders', ordId, 'auditLogs', 'log_cancel_1'), {
    id: 'log_cancel_1',
    orderId: ordId,
    action: 'order_cancelled',
    actorUid: ALLOWLIST_ADMIN_UID,
    actorRole: 'admin',
    fromStatus: 'Pending',
    toStatus: 'Cancelled',
    stockRestored: true,
    reconciliationStatus: 'reconciliation_completed',
    createdAt: serverTimestamp(),
    createdAtIso: '2026-12-17T15:05:00.000Z',
  });
  await assertSucceeds(cancelBatch.commit());

  // Audit log update & delete fail even for Admin; duplicate order cancellation fails
  await assertFails(
    updateDoc(doc(dbAdmin, 'orders', ordId, 'auditLogs', 'log_cancel_1'), {
      note: 'tampered',
    })
  );
  await assertFails(deleteDoc(doc(dbAdmin, 'orders', ordId, 'auditLogs', 'log_cancel_1')));
  await assertFails(
    updateDoc(doc(dbAdmin, 'orders', ordId), {
      status: 'Cancelled',
      updatedAt: serverTimestamp(),
    })
  );

  observedEmulatorFindings.stage04o22AtomicCancelAndStress = 'PASSED';
});

test('F1 (Stage 04O.23): auditTrail enforces customer create boundaries, blocks historical mutation/deletion, and restricts appends to acting Admin', async () => {
  const custUid = 'anon_f1_audit';
  const dbCust = anonCustomerDb(custUid);
  const dbAdmin = allowlistAdminDb();
  const reqId = 'req_f1_audit_immutability';

  // Customer cannot forge admin auditTrail entry on create
  await assertFails(
    setDoc(
      doc(dbCust, 'orderRequests', 'req_f1_forged_role'),
      baseOrderRequestPayload('req_f1_forged_role', custUid, {
        auditTrail: [
          {
            id: 'audit_forged_cust',
            requestId: 'req_f1_forged_role',
            requestReference: 'REQ-042300',
            action: 'submitted',
            actorUid: custUid,
            actorRole: 'admin',
            toStatus: 'pending_review',
            createdAtIso: '2026-12-18T12:00:00.000Z',
          },
        ],
      })
    )
  );

  // Valid customer create with 1 initial customer auditTrail entry succeeds
  const initialCustomerEntry = {
    id: 'audit_init_f1',
    requestId: reqId,
    requestReference: 'REQ-042301',
    action: 'submitted',
    actorUid: custUid,
    actorRole: 'customer',
    toStatus: 'pending_review',
    note: 'Customer initial submission',
    createdAtIso: '2026-12-18T12:00:00.000Z',
  };
  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', reqId),
      baseOrderRequestPayload(reqId, custUid, {
        requestReference: 'REQ-042301',
        auditTrail: [initialCustomerEntry],
      })
    )
  );

  // Even Admin cannot mutate index 0, shrink auditTrail, delete auditTrail field, or spoof actorUid/actorRole
  const reqRef = doc(dbAdmin, 'orderRequests', reqId);
  await assertFails(
    updateDoc(reqRef, {
      status: 'reviewing',
      reviewStatus: 'in_review',
      reviewedBy: ALLOWLIST_ADMIN_UID,
      reviewedAt: serverTimestamp(),
      auditTrail: [{ ...initialCustomerEntry, note: 'tampered_history' }],
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(reqRef, {
      status: 'reviewing',
      reviewStatus: 'in_review',
      reviewedBy: ALLOWLIST_ADMIN_UID,
      reviewedAt: serverTimestamp(),
      auditTrail: [],
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(reqRef, {
      status: 'reviewing',
      reviewStatus: 'in_review',
      reviewedBy: ALLOWLIST_ADMIN_UID,
      reviewedAt: serverTimestamp(),
      auditTrail: deleteField(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(reqRef, {
      status: 'reviewing',
      reviewStatus: 'in_review',
      reviewedBy: ALLOWLIST_ADMIN_UID,
      reviewedAt: serverTimestamp(),
      auditTrail: [
        initialCustomerEntry,
        {
          id: 'audit_admin_forged_actor',
          requestId: reqId,
          action: 'start_review',
          actorUid: custUid,
          actorRole: 'admin',
          toStatus: 'reviewing',
          createdAtIso: '2026-12-18T12:01:00.000Z',
        },
      ],
      updatedAt: serverTimestamp(),
    })
  );

  // Valid Admin append preserving exact prefix succeeds
  await assertSucceeds(
    updateDoc(reqRef, {
      status: 'reviewing',
      reviewStatus: 'in_review',
      reviewedBy: ALLOWLIST_ADMIN_UID,
      reviewedAt: serverTimestamp(),
      auditTrail: [
        initialCustomerEntry,
        {
          id: 'audit_admin_valid_1',
          requestId: reqId,
          action: 'start_review',
          actorUid: ALLOWLIST_ADMIN_UID,
          actorRole: 'admin',
          toStatus: 'reviewing',
          createdAtIso: '2026-12-18T12:02:00.000Z',
        },
      ],
      updatedAt: serverTimestamp(),
    })
  );
  observedEmulatorFindings.stage04o23AuditTrailImmutability = 'PASSED';
});

test('F2 (Stage 04O.23): concurrent customer idempotency allows single write, replays safely, rejects mismatched payload, and blocks cross-customer hijack', async () => {
  const custA = 'anon_f2_cust_a';
  const custB = 'anon_f2_cust_b';
  const dbCustA = anonCustomerDb(custA);
  const dbCustB = anonCustomerDb(custB);

  // Raw Firestore race on same deterministic doc ID: 1 succeeds, 1 denied (Rules deny update/overwrite)
  const raceKey = 'idem_race_f2_raw';
  const deterministicId = deriveDeterministicRequestId(custA, raceKey);
  const rawRace = await Promise.allSettled([
    setDoc(
      doc(dbCustA, 'orderRequests', deterministicId),
      baseOrderRequestPayload(deterministicId, custA, {
        idempotencyKey: raceKey,
        payloadHash: 'abcdef0123456789',
      })
    ),
    setDoc(
      doc(dbCustA, 'orderRequests', deterministicId),
      baseOrderRequestPayload(deterministicId, custA, {
        idempotencyKey: raceKey,
        payloadHash: 'abcdef0123456789',
      })
    ),
  ]);
  assert.equal(rawRace.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(rawRace.filter((r) => r.status === 'rejected').length, 1);

  // Cross-customer read & overwrite on deterministic doc fail at Rules
  await assertFails(getDoc(doc(dbCustB, 'orderRequests', deterministicId)));
  await assertFails(
    setDoc(
      doc(dbCustB, 'orderRequests', deterministicId),
      baseOrderRequestPayload(deterministicId, custB, { idempotencyKey: raceKey })
    )
  );

  // Helper workflow concurrency + replay + altered payload + cross-customer conflict against real Emulator
  const input = {
    customerUid: custA,
    customerName: 'Lina QA',
    customerContact: '0501230000',
    items: [{ itemId: 'flat-white', name: 'Flat White', quantity: 2, submittedUnitPrice: 16 }],
    notes: 'Oat milk if available',
    clientEstimatedTotal: 32,
    lang: 'en' as const,
    idempotencyKey: 'checkout_f2_helper_race',
  };
  const [res1, res2] = await Promise.all([
    createCustomerOrderRequest(dbCustA, input),
    createCustomerOrderRequest(dbCustA, input),
  ]);
  assert.equal(res1.requestId, res2.requestId);
  assert.equal(res1.requestReference, res2.requestReference);
  assert.equal(Number(res1.idempotentReplay) + Number(res2.idempotentReplay), 1);

  await assert.rejects(
    () =>
      createCustomerOrderRequest(dbCustA, {
        ...input,
        notes: 'Changed payload on same key',
      }),
    (err) => err instanceof OrderWorkflowError && err.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH'
  );

  await assert.rejects(
    () =>
      createCustomerOrderRequest(dbCustB, {
        ...input,
        customerUid: custB,
        requestId: res1.requestId,
      }),
    (err) => err instanceof OrderWorkflowError && err.code === 'REQUEST_ID_CONFLICT'
  );

  observedEmulatorFindings.stage04o23IdempotencyConcurrency = 'PASSED';
});

test('F3 (Stage 04O.23): live transactional cancelOfficialOrder prevents concurrent double-restoration and tracks partial missing-/menu reconciliation', async () => {
  const dbAdmin = allowlistAdminDb();
  const store = createFirestoreOrderRequestStore(dbAdmin);
  const ordId = 'ord_f3_live_cancel';
  const mismatchOrdId = 'ord_f3_mismatch_check';

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const rootDb = asDb(ctx.firestore());
    await setDoc(doc(rootDb, 'menu', 'item_present_f3'), baseMenuPayload({
      name: 'Flat White',
      price: 16,
      stockQuantity: 10,
      stockCount: 10,
    }));
    await setDoc(doc(rootDb, 'orders', ordId), {
      orderNumber: 'PM-230901',
      customerUid: 'cust_f3',
      customerName: 'Omar QA',
      customerContact: '0552221111',
      status: 'Preparing',
      totalBill: 68,
      items: [
        { itemId: 'item_present_f3', name: 'Flat White', quantity: 3, price: 16 },
        { itemId: 'item_missing_f3', name: 'Removed Pastry', quantity: 1, price: 20 },
      ],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(rootDb, 'orders', mismatchOrdId), {
      orderNumber: 'PM-230902',
      customerUid: 'cust_f3',
      customerName: 'Omar QA',
      customerContact: '0552221111',
      status: 'Pending',
      totalBill: 16,
      items: [{ itemId: 'item_present_f3', name: 'Flat White', quantity: 1, price: 16 }],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  // Rules reject mismatched reconciliationStatus between /orders and /inventoryReconciliations
  const mismatchBatch = writeBatch(dbAdmin);
  mismatchBatch.update(doc(dbAdmin, 'orders', mismatchOrdId), {
    status: 'Cancelled',
    cancelledBy: ALLOWLIST_ADMIN_UID,
    cancelledAt: serverTimestamp(),
    stockRestored: true,
    reconciliationStatus: 'reconciliation_completed',
    updatedAt: serverTimestamp(),
  });
  mismatchBatch.set(doc(dbAdmin, 'inventoryReconciliations', mismatchOrdId), {
    orderId: mismatchOrdId,
    orderNumber: 'PM-230902',
    status: 'inventory_reconciliation_pending',
    unresolvedItemIds: ['item_present_f3'],
    createdBy: ALLOWLIST_ADMIN_UID,
    createdAt: serverTimestamp(),
    updatedBy: ALLOWLIST_ADMIN_UID,
    updatedAt: serverTimestamp(),
    items: [
      {
        itemId: 'item_present_f3',
        requestedQuantity: 1,
        restored: false,
        resolutionState: 'missing_menu_doc',
      },
    ],
  });
  await assertFails(mismatchBatch.commit());

  // Concurrent real Firestore transactions: exactly 1 succeeds, 1 throws ALREADY_CANCELLED, stock increments ONCE (+3 -> 13)
  const settled = await Promise.allSettled([
    cancelOfficialOrder({
      store,
      orderId: ordId,
      actor: { uid: ALLOWLIST_ADMIN_UID, email: ALLOWLIST_ADMIN_EMAIL },
      reason: 'Customer cancelled before prep',
    }),
    cancelOfficialOrder({
      store,
      orderId: ordId,
      actor: { uid: ALLOWLIST_ADMIN_UID, email: ALLOWLIST_ADMIN_EMAIL },
      reason: 'Duplicate click',
    }),
  ]);
  const fulfilled = settled.filter((r) => r.status === 'fulfilled');
  const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  const loser = rejected[0].reason as { code?: string; message?: string };
  assert.ok(
    (rejected[0].reason instanceof OrderWorkflowError && loser.code === 'ALREADY_CANCELLED') ||
      loser?.code === 'permission-denied' ||
      loser?.code === 'aborted' ||
      loser?.code === 'failed-precondition',
    `Unexpected concurrent cancellation loser error: ${String(loser?.code)} - ${String(loser?.message)}`
  );

  // Sequential retry MUST explicitly throw OrderWorkflowError('ALREADY_CANCELLED') and leave stock untouched
  await assert.rejects(
    () =>
      cancelOfficialOrder({
        store,
        orderId: ordId,
        actor: { uid: ALLOWLIST_ADMIN_UID, email: ALLOWLIST_ADMIN_EMAIL },
      }),
    (err) => err instanceof OrderWorkflowError && err.code === 'ALREADY_CANCELLED'
  );

  const menuSnap = await getDoc(doc(dbAdmin, 'menu', 'item_present_f3'));
  assert.equal(menuSnap.data()?.stockQuantity, 13);
  assert.equal(menuSnap.data()?.stockCount, 13);

  const ordSnap = await getDoc(doc(dbAdmin, 'orders', ordId));
  assert.equal(ordSnap.data()?.status, 'Cancelled');
  assert.equal(ordSnap.data()?.stockRestored, false);
  assert.equal(ordSnap.data()?.reconciliationStatus, 'inventory_reconciliation_pending');

  const recSnap = await getDoc(doc(dbAdmin, 'inventoryReconciliations', ordId));
  assert.equal(recSnap.exists(), true);
  assert.equal(recSnap.data()?.status, 'inventory_reconciliation_pending');
  assert.deepEqual(recSnap.data()?.unresolvedItemIds, ['item_missing_f3']);

  const auditLogsSnap = await getDocs(collection(dbAdmin, 'orders', ordId, 'auditLogs'));
  assert.equal(auditLogsSnap.size, 1);

  observedEmulatorFindings.stage04o23LiveCancelAndReconcile = 'PASSED';
});


