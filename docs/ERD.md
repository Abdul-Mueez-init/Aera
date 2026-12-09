# Aera — Entity Relationship Diagram

> Drawn from `backend/prisma/schema.prisma` at commit `6c35294`. **56 models, 43 enums.** Only key fields are shown per entity (full field documentation lives in `schema.md`). PLANNED V1 entities that do **not** exist in the schema yet are shown in their own clearly-marked diagram at the end — never mix them into the as-built diagrams when reasoning about current code.

## How to read this

- Every business entity carries `companyId` — Aera is multi-tenant and `Company` is the tenant root. Most relationships are shown once on `Company` in the tenancy diagram and not repeated in every other diagram.
- `||--o{` = one-to-many, `||--o|` / `|o--o|` = optional relations, `}o--o|` etc. follow standard Mermaid crow's-foot notation.
- Many foreign keys are **composite** `(childId, companyId) → (id, companyId)`, which is why so many entities have a `@@unique([id, companyId])`. The diagrams show the logical relation; `schema.md` lists the exact composite keys.

## 1. Identity & tenancy

```mermaid
erDiagram
    User ||--o{ CompanyMember : "belongs via"
    Company ||--o{ CompanyMember : has
    User ||--o{ RefreshSession : has
    Company ||--o{ RefreshSession : scopes
    User ||--o{ PasswordResetToken : requests
    Company ||--o{ CompanyCounter : owns
    Company ||--o{ CompanyService : offers
    Company ||--o{ CompanyBusinessHours : sets
    Company ||--o{ CompanyServiceZone : covers
    Company ||--o{ TechnicianWorkingHours : sets
    User ||--o{ TechnicianWorkingHours : works
    Company ||--o{ TechnicianTimeOff : records
    User ||--o{ TechnicianTimeOff : takes
    CompanyService ||--o{ TechnicianSkill : "is skill"
    User ||--o{ TechnicianSkill : has

    User {
        uuid id PK
        string email UK
        string phone UK
        string passwordHash
        boolean isActive
    }
    Company {
        uuid id PK
        string slug UK
        string timezone
        string bookingMode
        string defaultCurrency
    }
    CompanyMember {
        uuid id PK
        uuid companyId FK
        uuid userId FK
        string role "OWNER|DISPATCHER|TECHNICIAN"
        string status "INVITED|ACTIVE|SUSPENDED"
    }
    RefreshSession {
        uuid id PK
        uuid companyId FK
        uuid userId FK
        string tokenHash UK
        datetime revokedAt
    }
    PasswordResetToken {
        uuid id PK
        uuid userId FK
        string codeHash
        int failedAttempts
    }
    CompanyCounter {
        uuid id PK
        uuid companyId FK
        string kind
        int lastValue
    }
    CompanyService {
        uuid id PK
        uuid companyId FK
        string normalizedName
        int defaultDurationMinutes
    }
    CompanyBusinessHours {
        uuid id PK
        uuid companyId FK
        int weekday
    }
    CompanyServiceZone {
        uuid id PK
        uuid companyId FK
        string providerPlaceId
    }
    TechnicianWorkingHours {
        uuid id PK
        uuid companyId FK
        uuid technicianId FK
        int weekday
    }
    TechnicianTimeOff {
        uuid id PK
        uuid companyId FK
        uuid technicianId FK
        datetime startsAt
        datetime endsAt
    }
    TechnicianSkill {
        uuid id PK
        uuid companyId FK
        uuid technicianId FK
        uuid serviceId FK
    }
```

## 2. Customers & addresses

```mermaid
erDiagram
    Company ||--o{ Customer : owns
    Customer ||--o{ ServiceAddress : has
    Company ||--o{ ServiceAddress : scopes

    Customer {
        uuid id PK
        uuid companyId FK
        string firstName
        string lastName
        string email
        string phone
        string status "ACTIVE|ARCHIVED"
        datetime deletedAt
    }
    ServiceAddress {
        uuid id PK
        uuid companyId FK
        uuid customerId FK
        string label
        string line1
        string city
        string countryCode
        decimal lat
        decimal lng
    }
```

## 3. Service requests (front door) & booking

```mermaid
erDiagram
    Customer ||--o{ ServiceRequest : submits
    ServiceAddress ||--o{ ServiceRequest : at
    ServiceRequest ||--o{ ServiceRequestEvent : logs
    ServiceRequest ||--o{ ServiceRequestUpload : receives
    ServiceRequest ||--o{ ServiceRequestAttachment : has
    ServiceRequest ||--o{ ServiceRequestMessage : discusses
    ServiceRequest ||--o{ Job : "converts to"
    ServiceRequest ||--o{ Quote : "quoted by"
    ServiceRequest ||--o{ Invoice : "billed by"
    ServiceRequest ||--o{ AppointmentProposal : offered
    ServiceRequest ||--o{ AppointmentHold : held
    Job ||--o{ AppointmentProposal : offered
    Job ||--o{ AppointmentHold : held
    Quote ||--o{ AppointmentProposal : offered
    Quote ||--o{ AppointmentHold : held

    ServiceRequest {
        uuid id PK
        uuid companyId FK
        uuid customerId FK
        uuid serviceAddressId FK
        int requestNumber
        string status
        string source "PHONE|WALK_IN|WEB_PORTAL|STAFF_DIRECT"
        string equipmentInfo "free text only"
        string submissionKey "idempotency"
    }
    ServiceRequestEvent {
        uuid id PK
        uuid requestId FK
        string type
        string fromStatus
        string toStatus
    }
    ServiceRequestUpload {
        uuid id PK
        uuid requestId FK
        string objectKey UK
        datetime confirmedAt
    }
    ServiceRequestAttachment {
        uuid id PK
        uuid requestId FK
        string kind "PHOTO|VIDEO|DOCUMENT"
        bigint sizeBytes
    }
    ServiceRequestMessage {
        uuid id PK
        uuid requestId FK
        string authorType "STAFF|CUSTOMER"
        string body
    }
    AppointmentProposal {
        uuid id PK
        uuid companyId FK
        json windows
        string status "OPEN|PICKED|EXPIRED|CANCELLED"
        datetime expiresAt
    }
    AppointmentHold {
        uuid id PK
        uuid companyId FK
        uuid technicianId FK
        datetime windowStart
        datetime windowEnd
        string status "HELD|CONFIRMED|RELEASED|EXPIRED"
    }
```

## 4. Jobs & field execution

```mermaid
erDiagram
    Customer ||--o{ Job : requests
    ServiceAddress ||--o{ Job : at
    User |o--o{ Job : "assigned technician"
    Job ||--o{ JobStatusHistory : logs
    Job ||--o{ JobNote : has
    Job ||--o{ JobPhoto : evidences
    Job ||--o{ JobPart : uses
    Job ||--o{ JobFinding : finds
    Job ||--o{ JobChangeRequest : changes
    Job ||--o{ PresignedUpload : receives
    Job ||--o| JobTrackingState : tracks
    Job ||--o{ CustomerReview : reviewed

    Job {
        uuid id PK
        uuid companyId FK
        uuid customerId FK
        uuid serviceAddressId FK
        uuid serviceRequestId FK
        uuid sourceQuoteId UK "quote that spawned it"
        int jobNumber
        string status
        string type
        string priority
        string reviewState
        int handshakeFailedAttempts
        datetime handshakeVerifiedAt
        datetime scheduledStart
        datetime completedAt
    }
    JobStatusHistory {
        uuid id PK
        uuid jobId FK
        uuid actorUserId FK
        string fromStatus
        string toStatus
    }
    JobNote {
        uuid id PK
        uuid jobId FK
        string visibility "INTERNAL|CUSTOMER"
        string body
    }
    JobPhoto {
        uuid id PK
        uuid jobId FK
        string objectKey
        string kind "BEFORE|AFTER|OTHER"
        bigint sizeBytes
    }
    JobPart {
        uuid id PK
        uuid jobId FK
        string name
        decimal quantity
        bigint unitPriceMinor
    }
    JobFinding {
        uuid id PK
        uuid jobId FK
        string summary
        json equipmentInfo "freeform, not a record"
        boolean customerVisible
    }
    JobChangeRequest {
        uuid id PK
        uuid jobId FK
        uuid technicianId FK
        bigint estimatedPriceMinor
        string status "OPEN|QUOTED|DECLINED|WITHDRAWN"
    }
    PresignedUpload {
        uuid id PK
        uuid jobId FK
        string objectKey UK
        datetime confirmedAt
    }
    JobTrackingState {
        uuid id PK
        uuid jobId UK
        float lastLat
        float lastLng
        boolean sharingActive
    }
```

## 5. Quotes

```mermaid
erDiagram
    Customer ||--o{ Quote : receives
    Job |o--o{ Quote : "job quotes"
    Quote ||--o{ QuoteItem : contains
    Quote ||--o{ QuoteApprovalEvent : logs
    Quote ||--o| QuoteAcceptance : "accepted as"
    Quote |o--o{ Quote : "supersedes (revision chain)"
    Quote |o--o{ Job : "sourceQuote spawns"

    Quote {
        uuid id PK
        uuid companyId FK
        uuid customerId FK
        uuid jobId FK
        uuid serviceRequestId FK
        uuid basisJobId FK
        string kind "INSPECTION|REPAIR|INSTALLATION|CHANGE_ORDER|GENERAL"
        string status "DRAFT|SENT|APPROVED|DECLINED|EXPIRED"
        bigint subtotalMinor
        bigint taxMinor
        bigint totalMinor
        bigint depositMinor
        string currency
    }
    QuoteItem {
        uuid id PK
        uuid quoteId FK
        string description
        decimal quantity
        bigint unitPriceMinor
        bigint totalMinor
        int sortOrder
    }
    QuoteAcceptance {
        uuid id PK
        uuid quoteId UK
        string acceptedByType "STAFF|PORTAL"
        bigint totalMinor "frozen snapshot"
        json itemsSnapshot
        json termsSnapshot
    }
    QuoteApprovalEvent {
        uuid id PK
        uuid quoteId FK
        string action "APPROVED|DECLINED"
        string source
    }
```

## 6. Invoices & payments

```mermaid
erDiagram
    Customer ||--o{ Invoice : billed
    Job |o--o{ Invoice : "one invoice per job (unique companyId+jobId)"
    Quote |o--o{ Invoice : "from quote"
    Invoice ||--o{ InvoiceItem : contains
    Invoice ||--o{ PaymentOperation : attempted
    Invoice ||--o{ Payment : "ledger entries"
    Payment ||--o{ Refund : refunded
    Invoice ||--o{ Refund : refunds
    Invoice ||--o{ PaymentSession : checkout
    Invoice ||--o{ InvoiceCreditApplication : "credit source"
    Invoice ||--o{ InvoiceCreditApplication : "credit target"
    Invoice ||--o{ InvoiceDispute : disputed
    InvoiceDispute ||--o{ InvoiceDisputeEvent : logs
    Invoice ||--o{ InvoiceReminderClaim : reminders
    Company |o--o{ ProviderWebhookEvent : receives

    Invoice {
        uuid id PK
        uuid companyId FK
        uuid customerId FK
        uuid jobId FK
        string invoiceNumber
        string kind "STANDARD|DEPOSIT"
        string status "DRAFT|ISSUED|PARTIALLY_PAID|PAID|VOID|OVERDUE"
        bigint totalMinor
        bigint amountPaidMinor
        bigint balanceDueMinor
        string currency
    }
    InvoiceItem {
        uuid id PK
        uuid invoiceId FK
        string description
        bigint totalMinor
        string sourceType "QUOTE_ITEM|JOB_PART|AUTHORIZATION|MANUAL"
    }
    PaymentOperation {
        uuid id PK
        uuid invoiceId FK
        string idempotencyKey "UK with companyId"
        string status "PENDING|PROCESSING|PROVIDER_ACCEPTED|COMPLETED|FAILED"
        string source "STAFF|PORTAL|WEBHOOK"
        bigint amountMinor
        string ledgerPaymentId
    }
    Payment {
        uuid id PK
        uuid invoiceId FK
        bigint amountMinor
        string method "CASH|CARD|BANK_TRANSFER|OTHER"
        string providerPaymentId
        string idempotencyKey "traceability only"
    }
    PaymentSession {
        uuid id PK
        uuid invoiceId FK
        string provider
        string providerSessionId UK
        string status "OPEN|COMPLETED|EXPIRED|FAILED"
        string checkoutUrl
    }
    ProviderWebhookEvent {
        uuid id PK
        string provider
        string eventId "UK with provider"
        string payloadHash
        string outcome
    }
    Refund {
        uuid id PK
        uuid paymentId FK
        bigint amountMinor
        string status "PENDING|COMPLETED|FAILED"
        string providerRefundId
    }
    InvoiceCreditApplication {
        uuid id PK
        uuid sourceInvoiceId FK
        uuid targetInvoiceId FK
        bigint amountMinor
    }
    InvoiceDispute {
        uuid id PK
        uuid invoiceId FK
        uuid customerId FK
        string reason
        string status "OPEN|UNDER_REVIEW|RESOLVED"
        string resolution "UPHELD|ADJUSTED|REFUNDED"
    }
    InvoiceDisputeEvent {
        uuid id PK
        uuid disputeId FK
        string type
        string fromStatus
        string toStatus
    }
    InvoiceReminderClaim {
        uuid id PK
        uuid invoiceId FK
        datetime windowStart
    }
```

## 7. Portal, notifications, AI

```mermaid
erDiagram
    Customer ||--o{ PortalAccessGrant : granted
    Job |o--o{ PortalAccessGrant : scopes
    PortalAccessGrant ||--o{ PortalSession : "consumed into"
    PortalAccessGrant ||--o{ PortalDeliveryToken : delivers
    PortalSession ||--o{ QuoteAcceptance : accepts
    PortalSession ||--o{ PaymentSession : pays
    PortalSession ||--o{ ServiceRequestMessage : writes
    Company ||--o{ PortalAuditEvent : audits
    Customer ||--o{ CustomerPortalToken : "LEGACY deprecated"
    User ||--o{ Notification : receives
    User |o--o{ NotificationOutbox : receives
    User ||--o{ DeviceToken : registers
    User ||--o{ AiConversation : chats
    AiConversation ||--o{ AiMessage : contains
    Job ||--o{ CustomerReview : reviewed

    PortalAccessGrant {
        uuid id PK
        uuid companyId FK
        uuid customerId FK
        uuid jobId FK
        string scope "JOB|WORKSPACE"
        string linkTokenHash UK "hash only"
        datetime linkExpiresAt
        string status "ACTIVE|DEACTIVATED"
        string deactivatedReason
    }
    PortalDeliveryToken {
        uuid id PK
        uuid grantId FK
        string tokenHash UK
        datetime consumedAt
    }
    PortalSession {
        uuid id PK
        uuid grantId FK
        uuid companyId FK
        uuid customerId FK
        string sessionTokenHash UK "hash only"
        datetime expiresAt
        datetime revokedAt
    }
    PortalAuditEvent {
        uuid id PK
        uuid companyId FK
        string action
        string resourceType
    }
    CustomerPortalToken {
        uuid id PK
        uuid customerId FK
        string token UK
        datetime expiresAt
        string note "DEPRECATED ADR-020"
    }
    CustomerReview {
        uuid id PK
        uuid companyId FK
        uuid jobId FK "UK with companyId - one review per job"
        int rating
    }
    Notification {
        uuid id PK
        uuid recipientUserId FK
        string type
        json payload
        datetime readAt
    }
    DeviceToken {
        uuid id PK
        uuid userId FK
        string token UK
        string platform "ANDROID|IOS|WEB"
    }
    NotificationOutbox {
        uuid id PK
        string channel "IN_APP|EMAIL|SMS|PUSH"
        string dedupeKey UK
        string status "QUEUED|PROVIDER_ACCEPTED|DELIVERED|FAILED|DEAD"
        int attempts
    }
    AiConversation {
        uuid id PK
        uuid companyId FK
        uuid userId FK
        string title
    }
    AiMessage {
        uuid id PK
        uuid conversationId FK
        string role "USER|ASSISTANT|TOOL"
        string content
    }
```

## 8. PLANNED V1 — does NOT exist yet (do not code against this as if built)

These entities are locked V1 scope but have **no Prisma models today**. They are shown only so the shape of the plan is visible. Field lists are design intent from the locked plan, not schema truth.

```mermaid
erDiagram
    ServiceAddress ||--o{ Equipment_PLANNED : "unit installed at"
    Customer ||--o{ Equipment_PLANNED : owns
    Equipment_PLANNED ||--o{ ServiceAgreement_PLANNED : "covered by"
    JobFinding }o--o| Equipment_PLANNED : "will link findings to a real unit"
    Company ||--o{ AccountingConnection_PLANNED : connects
    AccountingConnection_PLANNED ||--o{ AccountingSyncRecord_PLANNED : maps

    Equipment_PLANNED {
        string note "PLANNED V1 - no model yet"
        string make_model_serial
        string installDate_age
        string nameplatePhoto
    }
    ServiceAgreement_PLANNED {
        string note "PLANNED V1 - no model yet"
        string visitsOwed_vs_done
        string renewalDate
        string billingTerms
    }
    AccountingConnection_PLANNED {
        string note "PLANNED V1 - QuickBooks + Xero"
        string provider "QUICKBOOKS|XERO"
        string oauthTokensEncrypted
    }
    AccountingSyncRecord_PLANNED {
        string note "PLANNED V1 - idempotent sync map"
        string localEntity "CUSTOMER|INVOICE|PAYMENT"
        string externalId
    }
```

Today, equipment information lives only in `ServiceRequest.equipmentInfo` (free text) and `JobFinding.equipmentInfo` (freeform JSON). There is no agreement, accounting-connection, or priced-pricebook entity anywhere in the schema.
