# Security Specification: PressDesk Photostat & Scan Sync

## 1. Data Invariants
1. **Strict Ownership**: A `UserProfile` at `/users/{userId}`, any `ScanJob` at `/users/{userId}/scans/{scanId}`, any `ScanDocumentPage` at `/users/{userId}/scans/{scanId}/pages/{pageId}`, and any `PushToken` at `/users/{userId}/pushTokens/{tokenId}` can only be read, created, updated, or deleted by the authenticated, email-verified user whose `request.auth.uid == userId`.
2. **Identity Integrity**: On creation, `uid` (for profiles) and `ownerId` (for scans, pages, and push tokens) must strictly equal `request.auth.uid`. On update, `uid`, `ownerId`, `id`, and `createdAt` are immutable.
3. **Parent Gate & Existence**: Creating a `ScanJob` under `/users/{userId}/scans/{scanId}` or `PushToken` under `/users/{userId}/pushTokens/{tokenId}` requires `/users/{userId}` to exist. Creating or updating a `ScanDocumentPage` under `/users/{userId}/scans/{scanId}/pages/{pageId}` requires the parent `ScanJob` to exist and belong to `request.auth.uid`.
4. **Temporal & Expiry Integrity**: `createdAt` and `updatedAt` must equal `request.time`. `expiresAtMs` must be bounded within 2 hours (7,260,000 ms including clock skew) of `request.time.toMillis()`, and immutable after creation.
5. **Volumetric & Type Safety**: Every string field has strict `.size()` caps, IDs match `^[a-zA-Z0-9_-]+$`, `frontImageData`, `backImageData`, and page `imageData` are bounded below 350,000 chars each, `PushToken.token` is `[20..512]` chars, `pageCount` is bounded `[1..30]` (`pageIndex` `[0..29]`), and `keys().hasOnly(...)` / `affectedKeys().hasOnly(...)` reject all unknown shadow fields.
6. **Terminal State Protection**: Once a `ScanJob` has `printStatus == 'printed'`, neither the job nor its child pages can be mutated except by deletion.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Unauthenticated Read/Write**: Reading or writing `/users/{uid}/scans/{scanId}` with `auth == null`.
2. **Unverified Email Write**: Signed-in user with `email_verified: false` attempting to create a `UserProfile` or `ScanJob`.
3. **Cross-User Read (PII / NID Leak)**: User A attempting `get` or `list` on `/users/{userB}/scans` or `/users/{userB}/pushTokens`.
4. **Identity Spoofing on Create**: User A creating `/users/{userA}/scans/{scanId}` or `/users/{userA}/pushTokens/{tokenId}` with `ownerId: "userB"`.
5. **Shadow Field Injection (Create)**: Creating a `ScanJob` with an extra field `isAdmin: true` or `role: "staff"`.
6. **Shadow Field Injection (Update)**: Updating a `ScanJob` with an unauthorized field `ownerId` or `expiresAtMs`.
7. **ID Poisoning**: Creating a document with a 200-char or invalid-character `scanId` (`"../../etc"`).
8. **Timestamp Forgery**: Creating a `ScanJob` with client-supplied `createdAt` instead of `request.time`.
9. **Expiry Bypass**: Creating a `ScanJob` with `expiresAtMs` set 30 days in the future (`> request.time.toMillis() + 7260000`).
10. **Denial-of-Wallet Payload**: Creating a `ScanJob` with `extractedText` > 25,000 chars, `frontImageData` > 350,000 chars, or `PushToken.token` > 512 chars.
11. **Invalid Enum State**: Setting `scanType: "passport"` or `colorMode: "sepia"` or `printStatus: "archived"`.
12. **Terminal State Reopen**: Updating a `ScanJob` whose existing `printStatus == "printed"` back to `"ready"` or changing its `title`.
