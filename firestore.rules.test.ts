// Phase 0 Security Rules Specification Test Suite
// Verifies the Dirty Dozen payloads against firestore.rules expectations.

export interface SecurityTestCase {
  name: string;
  path: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  authUid: string | null;
  emailVerified: boolean;
  payload?: Record<string, unknown>;
  expected: 'PERMISSION_DENIED' | 'ALLOWED';
}

const VALID_TIME_MS = Date.now() + 2 * 60 * 60 * 1000;

export const DIRTY_DOZEN_TESTS: SecurityTestCase[] = [
  {
    name: '1. Unauthenticated access to scans',
    path: '/users/userA/scans/scan_1',
    operation: 'get',
    authUid: null,
    emailVerified: false,
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '2. Unverified email write',
    path: '/users/userA',
    operation: 'create',
    authUid: 'userA',
    emailVerified: false,
    payload: { uid: 'userA', displayName: 'Test', email: 'a@test.com', defaultColorMode: 'bw', darkMode: false },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '3. Cross-user NID/Scan read',
    path: '/users/userB/scans/scan_1',
    operation: 'get',
    authUid: 'userA',
    emailVerified: true,
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '4. Identity spoofing ownerId on create',
    path: '/users/userA/scans/scan_1',
    operation: 'create',
    authUid: 'userA',
    emailVerified: true,
    payload: { id: 'scan_1', ownerId: 'userB', title: 'NID' },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '5. Shadow field injection on create (isAdmin)',
    path: '/users/userA',
    operation: 'create',
    authUid: 'userA',
    emailVerified: true,
    payload: { uid: 'userA', isAdmin: true },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '6. Shadow field / immutable field mutation on update',
    path: '/users/userA/scans/scan_1',
    operation: 'update',
    authUid: 'userA',
    emailVerified: true,
    payload: { expiresAtMs: VALID_TIME_MS + 99999999 },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '7. Path ID poisoning with invalid characters',
    path: '/users/userA/scans/bad.id$123',
    operation: 'create',
    authUid: 'userA',
    emailVerified: true,
    payload: { id: 'bad.id$123', ownerId: 'userA' },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '8. Client-supplied timestamp forgery',
    path: '/users/userA/scans/scan_1',
    operation: 'create',
    authUid: 'userA',
    emailVerified: true,
    payload: { id: 'scan_1', ownerId: 'userA', createdAt: '2020-01-01T00:00:00Z' },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '9. Expiry window bypass (> 2 hours)',
    path: '/users/userA/scans/scan_1',
    operation: 'create',
    authUid: 'userA',
    emailVerified: true,
    payload: { id: 'scan_1', ownerId: 'userA', expiresAtMs: Date.now() + 86400000 },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '10. Oversized extractedText payload (> 25000 chars)',
    path: '/users/userA/scans/scan_1',
    operation: 'create',
    authUid: 'userA',
    emailVerified: true,
    payload: { id: 'scan_1', ownerId: 'userA', extractedText: 'x'.repeat(25001) },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '11. Invalid scanType enum',
    path: '/users/userA/scans/scan_1',
    operation: 'create',
    authUid: 'userA',
    emailVerified: true,
    payload: { id: 'scan_1', ownerId: 'userA', scanType: 'passport' },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '12. Terminal state mutation after printed',
    path: '/users/userA/scans/scan_1',
    operation: 'update',
    authUid: 'userA',
    emailVerified: true,
    payload: { printStatus: 'ready', title: 'Tampered' },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '13. Cross-user multi-page document page read',
    path: '/users/userB/scans/scan_1/pages/page_1',
    operation: 'get',
    authUid: 'userA',
    emailVerified: true,
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '14. Page index out of bounds (>= 30)',
    path: '/users/userA/scans/scan_1/pages/page_31',
    operation: 'create',
    authUid: 'userA',
    emailVerified: true,
    payload: { id: 'page_31', ownerId: 'userA', pageIndex: 30, imageData: 'data:image/jpeg;base64,a' },
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '15. Cross-user pushToken list read',
    path: '/users/userB/pushTokens/dev_1',
    operation: 'get',
    authUid: 'userA',
    emailVerified: true,
    expected: 'PERMISSION_DENIED',
  },
  {
    name: '16. Oversized pushToken payload (> 512 chars)',
    path: '/users/userA/pushTokens/dev_1',
    operation: 'create',
    authUid: 'userA',
    emailVerified: true,
    payload: { id: 'dev_1', ownerId: 'userA', token: 't'.repeat(513), platform: 'web', enabled: true },
    expected: 'PERMISSION_DENIED',
  },
];
