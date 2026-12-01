# Flutter customer app — account deletion (Play Store / App Store)

**Audience:** Flutter customer app engineers  
**API prefix:** `/api/v1`  
**Auth:** Customer access JWT (`Authorization: Bearer …`, `typ=CUSTOMER`)  
**Verified against backend commit:** `a820460`  
**Canonical copies:**  
- `swarnagrow-backend/docs/FLUTTER_ACCOUNT_DELETION_API.md`  
- `SwarnaGrow-Tenant-Admin/docs/FLUTTER_ACCOUNT_DELETION_API.md`

Related: [`FLUTTER_CUSTOMER_API_GUIDE.md`](./FLUTTER_CUSTOMER_API_GUIDE.md) (general app APIs), [`FLUTTER_CUSTOMER_HANDOVER_OTP_AND_SUPPORT.md`](./FLUTTER_CUSTOMER_HANDOVER_OTP_AND_SUPPORT.md) (grievance threads after staff reply).

---

## 1. Purpose

Google Play and Apple require an **in-app path** to request account (and associated data) deletion. SwarnaGrow does **not** delete the customer record immediately from the app. A signed-in customer submits a deletion request; the backend opens a **support grievance** (`category: ACCOUNT_DELETION`, **HIGH** priority) that appears in the jeweller’s **Admin → Support** queue. Staff verify identity, settle open schemes/orders/KYC per policy, then delete or anonymize the record and close the ticket.

Your app must:

1. Expose **Delete account** in Settings (or equivalent).
2. Require explicit confirmation (`confirm: true`).
3. Call **POST** `/app/account/deletion-request`.
4. Show the returned status message and ticket id/number.
5. Optionally poll **GET** `/app/account/deletion-request` when the user returns to the screen.
6. Link to the tenant’s privacy policy (use `policyUrl` from GET, or your existing privacy URL).

---

## 2. Endpoints

| Method | Path | Idempotency | Maintenance gate |
|--------|------|-------------|------------------|
| `GET` | `/app/account/deletion-request` | No | **Allowed** (no `requireCustomerAppWrite`) |
| `POST` | `/app/account/deletion-request` | **Yes** — send `x-idempotency-key` | **Allowed** |

Base URL example: `https://api.swarnagrow.com/api/v1/app/account/deletion-request`

---

## 3. POST — submit deletion request

### Request

```http
POST /api/v1/app/account/deletion-request
Authorization: Bearer <customerAccessToken>
Content-Type: application/json
x-idempotency-key: <uuid-or-ulid>
```

**Body**

| Field | Type | Required | Notes |
|-------|------|----------|--------|
| `confirm` | `true` | Yes | Must be JSON literal `true`; `false` or omitted → **400** |
| `reason` | string | No | Max 2000 chars, trimmed |

```json
{
  "confirm": true,
  "reason": "I no longer use this jeweller's schemes"
}
```

### Success `201`

Wrapper: `{ "success": true, "data": { ... } }`

```json
{
  "grievanceId": "grv_01HXXXX",
  "ticketNumber": "SG-2026-000042",
  "category": "ACCOUNT_DELETION",
  "status": "OPEN",
  "priority": "HIGH",
  "subject": "Delete my account (app profile)",
  "createdAt": "2026-12-01T06:00:00.000Z",
  "alreadyRequested": false,
  "message": "Your deletion request was received. Support will process it after verifying your identity and any open schemes or orders."
}
```

| Field | Meaning |
|-------|--------|
| `alreadyRequested` | `false` on first open ticket; `true` if an active ticket already existed (same payload shape, still **201**) |
| `grievanceId` | Use for optional deep link to grievance detail (`GET /app/grievances/{id}`) |
| `ticketNumber` | Show in UI (“Reference: SG-2026-000042”) |

### Idempotent repeat

If the customer already has an **open** grievance with category `ACCOUNT_DELETION` (`OPEN`, `IN_PROGRESS`, or `WAITING_FOR_CUSTOMER`), POST returns the **existing** ticket with `alreadyRequested: true` and does **not** create a duplicate.

Active statuses are defined server-side; closed/resolved tickets allow a **new** request later.

### Errors

| HTTP | When |
|------|------|
| **400** | Validation (`confirm` not `true`, `reason` too long) |
| **401** | Missing/invalid token |
| **403** | Not a customer token |

Validation error example:

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [...]
  }
}
```

---

## 4. GET — deletion request status

### Request

```http
GET /api/v1/app/account/deletion-request
Authorization: Bearer <customerAccessToken>
```

### Success `200`

```json
{
  "success": true,
  "data": {
    "active": null,
    "policyUrl": "/privacy-policy"
  }
}
```

When a request is pending:

```json
{
  "success": true,
  "data": {
    "active": {
      "grievanceId": "grv_01HXXXX",
      "ticketNumber": "SG-2026-000042",
      "category": "ACCOUNT_DELETION",
      "status": "OPEN",
      "priority": "HIGH",
      "subject": "Delete my account (app profile)",
      "createdAt": "2026-12-01T06:00:00.000Z",
      "alreadyRequested": false,
      "message": "Your deletion request was received. Support will process it after verifying your identity and any open schemes or orders."
    },
    "policyUrl": "/privacy-policy"
  }
}
```

- `active: null` → user has not submitted, or the last ticket is **resolved/closed**.
- `policyUrl` is a **path** on the customer portal host (e.g. `https://www.swarnagrow.com/customer/{tenantSlug}/privacy-policy`). Resolve using your existing tenant base URL builder.

---

## 5. Flutter integration notes

### Idempotency key

Use the same pattern as payments and enrolments: generate a fresh UUID/ULid per user tap; retries with the **same** key return the same HTTP response.

```dart
final headers = {
  'Authorization': 'Bearer $accessToken',
  'Content-Type': 'application/json',
  'x-idempotency-key': idempotencyKey,
};
```

### Suggested UI flow

1. **Settings → Delete account**
2. Screen explains: data is held by the jeweller; deletion is processed by support; active schemes may delay closure.
3. Checkbox + destructive button (disabled until checked).
4. Optional multiline `reason`.
5. On submit → POST with `confirm: true`.
6. Success state: show `message`, `ticketNumber`, button **Done** (sign-out optional).
7. On reopen screen → GET; if `active != null`, show pending state instead of form.

### What not to promise

Do **not** tell users the account is deleted instantly. Copy should match `message` from the API.

### Grievance follow-up

Staff replies on the ticket appear on `GET /app/grievances/{grievanceId}` (public messages only). FCM/socket patterns are in `FLUTTER_CUSTOMER_HANDOVER_OTP_AND_SUPPORT.md`.

---

## 6. Dart example (minimal)

```dart
class AccountDeletionResult {
  AccountDeletionResult.fromJson(Map<String, dynamic> j)
      : grievanceId = j['grievanceId'] as String,
        ticketNumber = j['ticketNumber'] as String,
        alreadyRequested = j['alreadyRequested'] as bool? ?? false,
        message = j['message'] as String? ?? '';

  final String grievanceId;
  final String ticketNumber;
  final bool alreadyRequested;
  final String message;
}

Future<AccountDeletionResult> requestAccountDeletion({
  required String apiBase, // e.g. https://api.example.com/api/v1
  required String accessToken,
  required String idempotencyKey,
  String? reason,
}) async {
  final uri = Uri.parse('$apiBase/app/account/deletion-request');
  final body = <String, dynamic>{'confirm': true};
  if (reason != null && reason.trim().isNotEmpty) {
    body['reason'] = reason.trim();
  }
  final res = await http.post(
    uri,
    headers: {
      'Authorization': 'Bearer $accessToken',
      'Content-Type': 'application/json',
      'x-idempotency-key': idempotencyKey,
    },
    body: jsonEncode(body),
  );
  final map = jsonDecode(res.body) as Map<String, dynamic>;
  if (res.statusCode != 201 || map['success'] != true) {
    throw Exception(map['error']?['message'] ?? 'Deletion request failed');
  }
  return AccountDeletionResult.fromJson(map['data'] as Map<String, dynamic>);
}

Future<AccountDeletionResult?> fetchActiveDeletionRequest({
  required String apiBase,
  required String accessToken,
}) async {
  final uri = Uri.parse('$apiBase/app/account/deletion-request');
  final res = await http.get(
    uri,
    headers: {'Authorization': 'Bearer $accessToken'},
  );
  final map = jsonDecode(res.body) as Map<String, dynamic>;
  if (res.statusCode != 200 || map['success'] != true) {
    throw Exception(map['error']?['message'] ?? 'Status check failed');
  }
  final active = map['data']?['active'];
  if (active == null) return null;
  return AccountDeletionResult.fromJson(active as Map<String, dynamic>);
}
```

---

## 7. Store review checklist

| Requirement | Implementation |
|-------------|----------------|
| In-app deletion request | POST `/app/account/deletion-request` |
| No web-only deletion | Same API from Flutter |
| User confirmation | `confirm: true` + UI checkbox |
| Reasonable timeline | Staff queue; show `ticketNumber` + support `message` |
| Privacy policy | `policyUrl` on GET + in-app link |

---

## 8. Admin side (context only)

Jewellers see tickets under **Support** with category **`ACCOUNT_DELETION`**. Admin list filter:  
`GET /api/v1/admin/grievances?category=ACCOUNT_DELETION`  
(Not used from Flutter.)