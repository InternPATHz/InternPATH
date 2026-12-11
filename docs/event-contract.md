# Event Contract (InternPath)

> ที่เก็บหลักของ **Event ทั้งหมด** — Envelope, Payload, Routing, Retry/DLQ
> สรุประดับ Service ดู [architecture.md](architecture.md) §2 | กฎธุรกิจที่ทำให้เกิด Event ดู [README.md](../README.md) หัวข้อ 5.x ที่อ้างในแต่ละรายการ
> ชนิดข้อมูล (TypeScript) อยู่ที่ `libs/contracts/events/*.ts` — ต้องตรงกับเอกสารนี้

---

## 1. Envelope (ใช้เหมือนกันทุก Event)

```json
{
  "event_id": "uuid-v4",
  "type": "ApplicationStatusChanged",
  "version": 1,
  "occurred_at": "2026-11-13T08:30:00.000Z",
  "correlation_id": "uuid-v4",
  "producer": "lifecycle",
  "payload": { }
}
```

| ฟิลด์ | ความหมาย |
| :--- | :--- |
| `event_id` | ใช้ทำ Idempotency ฝั่ง Consumer (`processed_events`) |
| `type` | ชื่อ Event (PascalCase) |
| `version` | **เวอร์ชันของ Schema Payload** (integer) เริ่มที่ 1 — เปลี่ยนเมื่อ Payload ไม่เข้ากันย้อนหลัง |
| `occurred_at` | เวลาที่เหตุการณ์เกิดจริง (UTC) |
| `correlation_id` | สืบต่อจาก Request ต้นทาง |
| `producer` | ชื่อ Service ผู้ส่ง |
| `payload` | ข้อมูลเฉพาะ Event |

**ข้อห้ามของ Payload:** ห้ามพกข้อมูลส่วนบุคคล (อีเมล เบอร์โทร ชื่อ-นามสกุล เนื้อเรซูเม่) — พก `user_id` เท่านั้น (README 4.3 Notification, 5.11) ข้อยกเว้น (เนื้อหาที่เป็นสาธารณะหรือจำเป็นต่อการตรวจ): Snapshot ชื่อ/โลโก้ **บริษัท** ใน `CompanyStatusChanged`, เนื้อหาประกาศงานใน `JobSubmitted`, และข้อความรีวิวใน `ReviewSubmitted` (รีวิวอาจมีข้อมูลติดต่อส่วนตัวซึ่งเป็นสิ่งที่ Verification ต้องตรวจ — ห้าม Log เนื้อหานี้)

## 2. Transport

| รายการ | ค่า |
| :--- | :--- |
| Exchange | `internpath.events` (type: `topic`, durable) |
| Routing key | `<producer>.<EventType>` เช่น `lifecycle.ApplicationStatusChanged` |
| Queue ต่อ Consumer | `<consumer>.<EventType>` เช่น `notification.ApplicationStatusChanged` (durable) ผูกกับ routing key ที่ต้องการ |
| Dead Letter Exchange | `internpath.dlx` → queue `<consumer>.<EventType>.dlq` |
| Message | `content_type: application/json`, `delivery_mode: 2` (persistent), `message_id = event_id`, header `x-correlation-id` |
| Ack | Manual ack หลังบันทึก `processed_events` + ผลลัพธ์ใน Transaction เดียวกัน |

## 3. กติกาความทนทาน (ตาม README 5.8)

### 3.1 Outbox (ฝั่งผู้ส่ง)
เขียนแถวลง `outbox_events` **ใน Transaction เดียวกับการเปลี่ยนข้อมูล**; Relay แยกอ่านไปส่ง RabbitMQ แล้ว mark `published_at`

```text
outbox_events(id=event_id, type, version, payload jsonb, correlation_id,
              created_at, published_at NULL, attempts int)
```
- ส่งแบบ at-least-once (อาจซ้ำ) • Relay เรียงตาม `created_at` ต่อ `aggregate_id` เพื่อรักษาลำดับต่อ entity
- `OutboxWriter` เป็นคนกำหนด `created_at` เอง (เพิ่มทีละ ≥ 1 ms ต่อ process) เพราะค่าเริ่มต้นของ DB คือเวลาเริ่ม Transaction ซึ่ง event หลายตัวใน Transaction เดียวกันจะเท่ากัน และ relay ใช้ `id` (สุ่ม) เป็นตัวตัดสินเมื่อเวลาเท่ากัน
- ผู้ส่งไม่ใช้ `mandatory`: ข้อความที่ไม่มีคิวผูกอยู่ถูก broker ทิ้งแต่ถือว่าส่งสำเร็จ — คิวผู้รับถูกประกาศตอน `subscribe` จึงต้องมี Service ผู้รับรันอย่างน้อยหนึ่งครั้งก่อนที่ Event ชนิดนั้นจะถูกส่ง

### 3.2 Idempotency (ฝั่งผู้รับ)
- ก่อนประมวลผล: `INSERT INTO processed_events(event_id, consumer) ... ON CONFLICT DO NOTHING` ถ้าไม่ได้แถวใหม่ → ข้าม แล้ว Ack
- การเขียนผลกับ `processed_events` อยู่ใน Transaction เดียวกัน

### 3.3 Retry และ DLQ
| ครั้งที่ | หน่วงก่อนลองใหม่ |
| :-: | :-: |
| 1 | 5 วินาที |
| 2 | 30 วินาที |
| 3 | 2 นาที |
| เกิน 3 | ส่งเข้า DLQ + ส่งแจ้งเตือนผู้ดูแล (Log ระดับ `error` + Notification แจ้ง Admin) |

ทำด้วย retry queue + TTL + DLX; Header `x-retry-count` เก็บจำนวนครั้ง

กลไกที่ `libs/common` ใช้ (ทดสอบกับ RabbitMQ 3.13 จริง):
- **retry queue ร่วมต่อ Service 3 คิว** `<service>.retry.1|2|3` ตั้ง `x-message-ttl` = 5 วินาที / 30 วินาที / 2 นาที และ `x-dead-letter-exchange = internpath.retry-return`
- ผู้รับ publish ข้อความลง retry queue พร้อม header **`origin-queue`** = ชื่อคิวต้นทาง แล้วจึง ack ต้นฉบับ
- `internpath.retry-return` เป็น **headers exchange**; คิวผู้รับแต่ละตัวผูกด้วย `x-match=all, origin-queue=<ชื่อคิวตัวเอง>` ข้อความหมด TTL แล้วจึงกลับเข้าคิวต้นทางเอง
- ชื่อ header จับคู่ **ห้ามขึ้นต้นด้วย `x-`** เพราะ RabbitMQ ไม่นำ header `x-*` มาจับคู่ binding (ถ้าใช้ ข้อความจะกลับเข้าทุกคิว)
- คิวผู้รับตั้ง `x-dead-letter-exchange = internpath.dlx`, `x-dead-letter-routing-key = <ชื่อคิว>`; ผู้รับ `nack(requeue=false)` เมื่อครบ 3 ครั้งหรือข้อความเสีย (JSON พัง, ไม่มี `event_id`, `version` ที่ไม่รองรับ) ข้อความจึงเข้า `<ชื่อคิว>.dlq`
- การแจ้ง Admin เมื่อเข้า DLQ: ตอนนี้ log ระดับ `error` (ไม่มี payload) และมี hook `onDeadLetter`; ยังไม่ผูก Notification

> **เพดานแผนฟรีของ CloudAMQP:** จำนวน queue จำกัด (Consumer มีประมาณ 32 คิวตาม §4 และ DLQ อีกต่อคิว) จึงให้ใช้ **retry queue ร่วมต่อ Service** (หนึ่งชุด 5 วินาที / 30 วินาที / 2 นาที ต่อ Service แทนการแยกต่อ `<consumer>.<EventType>`) และตรวจตัวเลขเพดานจริงของแผนก่อนใช้งาน

### 3.4 ลำดับ Event
- Event ที่เป็น "สถานะล่าสุดของ entity" ต้องมี `entity_version` (integer เพิ่มทีละ 1 ต่อ entity ที่ผู้ส่ง) ใน Payload
- ผู้รับเขียนทับเฉพาะเมื่อ `entity_version` ใหม่ > ที่เก็บไว้; ถ้าน้อยกว่าให้ทิ้ง (ไม่ใช่ข้อผิดพลาด) — ใช้กับ Snapshot บริษัท (`CompanyStatusChanged`), สถานะประกาศ (`JobStatusChanged`)

### 3.5 Schema Evolution
- เพิ่มฟิลด์ **ที่ไม่บังคับ** = ไม่ต้องเปลี่ยน `version`
- ลบ/เปลี่ยนชนิดฟิลด์ = เพิ่ม `version` และผู้ส่งส่งทั้ง 2 เวอร์ชันชั่วคราวจนกว่าผู้รับครบ
- Consumer ต้อง **ไม่ล้มเมื่อเจอฟิลด์ที่ไม่รู้จัก**

---

## 4. สรุป Event ทั้งหมด

| # | Event | ผู้ส่ง | ผู้รับ | กฎธุรกิจ (README) |
| :-: | :--- | :--- | :--- | :--- |
| E01 | `JobSubmitted` | job | verification | 5.1 |
| E02 | `JobVerified` | verification | job | 5.1, 5.1.3, 5.1.4 |
| E03 | `JobStatusChanged` | job | lifecycle, notification, verification | 5.1.1, 5.1.2 |
| E04 | `ReportThresholdReached` | verification | job, notification | 5.1.3 |
| E05 | `CompanyStatusChanged` | identity | job, lifecycle, verification, notification | 5.6 |
| E06 | `CompanyEntitlementChanged` | identity | job | 3, 5.6 |
| E07 | `AdvisorLinkChanged` | identity | lifecycle, notification | 5.6 |
| E08 | `ApplicationStatusChanged` | lifecycle | notification | 5.2 |
| E09 | `ReviewSubmitted` | lifecycle | verification | 5.5 |
| E10 | `ReviewModerationResult` | verification | lifecycle, notification | 5.5 |
| E11 | `ReviewPublished` | lifecycle | identity, notification | 5.5 |
| E12 | `CertificateIssued` | lifecycle | notification | 5.4 |
| E13 | `CertificateRevoked` | lifecycle | notification | 5.4 |
| E14 | `ReminderDue` | lifecycle | notification | 5.3 |
| E15 | `UserDeletionRequested` | identity | lifecycle, job, verification, notification | 5.11 |
| E16 | `UserSuspended` *(เพิ่มใหม่)* | identity | gateway (cache denylist), notification | 5.7 |
| E17 | `ProblemReportCreated` *(เพิ่มใหม่)* | lifecycle | notification | 5.2.2 |
| E18 | `CompanyFlagChanged` *(เพิ่มใหม่)* | verification | job, notification | 5.1.4 |
| E19 | `ConductReportCreated` *(เพิ่มใหม่ 2026-11-26)* | lifecycle | notification | 5.2.2 |

> **E03 รับโดย verification เพิ่ม** เพื่อรู้ว่าประกาศถูกตั้ง `PENDING_REVIEW` โดย Fail-safe (สร้างรายการคิว Admin) และเพื่อนับการถูกปฏิเสธ/ระงับ/ลบ (เกณฑ์ `UNDER_REVIEW`) — **Verification รับ E03 ทุกตัว** (สไลซ์ 2): เก็บสำเนาสถานะ/`company_id` ของประกาศ (`job_snapshots`) และนับ `to_status ∈ {AUTO_REJECTED, ADMIN_REJECTED, SUSPENDED, REMOVED}` เป็นเหตุการณ์ปฏิเสธของบริษัท ดังนั้น **Job ต้องส่ง E03 ทุกการเปลี่ยนสถานะ พร้อม `company_id` และ `entity_version` ที่เพิ่มขึ้น**
> **E04/E18 ส่งโดย verification:** E04 = รายงานนับเข้าเกณฑ์ครบ 3 บัญชี (ส่งครั้งเดียวต่อรอบรีเซ็ต) — Job ระงับได้เฉพาะจาก `PUBLISHED` ตาม [data-schema.md](data-schema.md) §8.2; E18 ส่งเมื่อธงเปลี่ยนจริง (`entity_version` เพิ่มทีละ 1)
> **E16–E18** ทีมยืนยันแล้วและได้เพิ่มในตารางสรุป README 5.8 แล้ว (Denylist ทันที, แจ้งอาจารย์/Admin เมื่อมีรายงานปัญหา, ธงบริษัทมีผลกับ Job)

---

## 5. Payload รายตัว

ทุก `*_at` (รวม `occurred_at` ใน Envelope) เป็น ISO-8601 UTC ลงท้าย `Z` **เศษวินาทีไม่เกิน 3 หลัก** (ระดับมิลลิวินาที เช่น `2026-11-13T08:30:00.000Z` — ผู้ส่งใช้ `Date#toISOString()`) ห้ามส่งไมโครวินาที เพราะ JavaScript `Date` เก็บไม่ได้ การแปลงทำให้เวลาที่ต่างกันกลายเป็นค่าเดียวกันและทำให้การเทียบลำดับผิด (PM ตัดสิน 2026-11-18, E04-05) • `?` = ไม่บังคับ • `entity_version` ดู §3.4

### E01 `JobSubmitted`  (job → verification)
```ts
{
  job_id: string
  company_id: string
  submission_id: string            // 1 ครั้งที่ส่งตรวจ (idempotency ของการตรวจ)
  submission_kind: 'NEW' | 'EDIT' | 'RESUBMIT'   // RESUBMIT = แก้หลัง ADMIN_REJECTED แล้วส่งใหม่
  changed_fields?: string[]        // กรณี EDIT
  content: {                       // ฟิลด์ข้อความให้ Admin อ่านในคิว (ไม่มีการสแกนอัตโนมัติ)
    job_title: string
    description: string
    responsibilities: string
    qualifications: string
    allowance_text: string           // ส่ง '' เมื่อไม่มีข้อความ (ฟิลด์ใน job_db เป็น NULL ได้)
    location: string
    contact_notes?: string
  }
  work_mode: 'ONSITE' | 'REMOTE' | 'HYBRID'
  hours_per_week: number
  allowance: { type: 'AMOUNT' | 'NONE', amount_thb?: number }   // amount_thb = จำนวนเงินต่อเดือน (บาท)
  company_flag_under_review: boolean   // snapshot ณ ตอนส่ง
  fast_track: boolean                  // snapshot ณ ตอนส่ง
  submitted_at: string
}
```
*(เนื้อหาประกาศงานเป็นข้อมูลสาธารณะอยู่แล้ว ไม่ใช่ข้อมูลส่วนบุคคล)*

> **ปรับ Requirement 2026-11-21:** Job ส่ง E01 **เฉพาะเมื่อบริษัทติดธง `UNDER_REVIEW`** (ซึ่งส่งทุก kind) — บริษัทปกติเผยแพร่ทันทีโดยไม่ผ่าน Verification จึงไม่มี E01/E02 ให้ Verification ตัดสินใจเนื้อหา Tag ทักษะไม่อยู่ใน payload (เป็นข้อมูลโครงสร้างของ Job)

### E02 `JobVerified`  (verification → job)
```ts
{
  job_id: string
  submission_id?: string           // บังคับทุก decision ยกเว้น REMOVE | RESTORE (ดูด้านล่าง)
  decision: 'APPROVE' | 'PENDING_REVIEW'                     // ผลคัดกรอง: บริษัทติดธง ⇒ PENDING_REVIEW เสมอ (APPROVE สงวนไว้)
          | 'ADMIN_APPROVE' | 'ADMIN_REJECT'                 // คำตัดสิน Admin
          | 'REMOVE' | 'RESTORE'                             // ผลตัดสินคำร้อง Report (RESTORE = ยกคำร้อง)
  reasons: Array<{ code: string, detail: string }>   // เช่น FLAGGED_COMPANY, หมายเหตุของ Admin
  decided_by: 'SYSTEM' | 'ADMIN'
  decided_at: string
  queue_item_id?: string            // บังคับเมื่อ decision = REMOVE | RESTORE: รายการคิวรายงานที่ตัดสิน (= queue_item_id ของ E04 ที่ระงับประกาศ)
}
```
**`REMOVE`/`RESTORE` ไม่ตรวจ `submission_id` (PM ตัดสิน 2026-11-18):** คำตัดสินเรื่องรายงานไม่ใช่ผลตรวจเนื้อหา — Job ใช้เฉพาะ `queue_item_id` (รอบรายงาน) และ **ไม่เทียบ `submission_id` กับ `current_submission_id`** (ถ้าเทียบ รายการรายงานที่เปิดไว้บน submission A แล้วประกาศถูกส่งตรวจใหม่เป็น B จะทำให้คำตัดสินถูกข้ามและประกาศค้าง `SUSPENDED`) ส่วนคำตัดสินที่เป็นผลตรวจเนื้อหา (`APPROVE`, `PENDING_REVIEW`, `AUTO_REJECT`, `APPEAL_ACCEPTED`, `ADMIN_APPROVE`, `ADMIN_REJECT`) ยังต้องผ่าน Current-Submission Guard ตาม data-schema §8.2 • `submission_id` ใน payload ของ `REMOVE`/`RESTORE` **ไม่บังคับ (PM ตัดสิน 2026-11-22)** — ถ้าประกาศเคยส่งตรวจ Verification แนบ submission ล่าสุด ณ ตอนยกระดับรายงาน; ถ้าไม่เคย (บริษัทปกติเผยแพร่ทันทีตาม Requirement 2026-11-21) ไม่มีฟิลด์นี้ และ Verification ต้องไม่ปฏิเสธคำตัดสินด้วย `SUBMISSION_UNKNOWN` (เดิมทำให้ประกาศค้าง `SUSPENDED`) Job ไม่ใช้ค่านี้ตัดสินอยู่แล้ว

**กันเหตุการณ์ข้ามรอบ (REMOVE/RESTORE):** Job เก็บ `queue_item_id` ของ E04 ที่ระงับประกาศอยู่ แล้วรับ `REMOVE`/`RESTORE` เฉพาะที่ `queue_item_id` ตรงกัน — ไม่ตรงหรือประกาศไม่ได้ถูกระงับอยู่ให้ข้ามพร้อม log ไม่ throw/retry (ผลตัดสินของรอบเก่าที่มาช้าจึงไม่กระทบการระงับรอบใหม่); ค่านี้ส่งเฉพาะ `REMOVE`/`RESTORE`
การระงับชั่วคราว (`SUSPENDED`) เกิดจาก E04 `ReportThresholdReached` ไม่ใช่ `JobVerified`
Job ใช้ `UPDATE ... WHERE status = <สถานะที่คาดไว้>` ตามตาราง Map ใน [data-schema.md](data-schema.md) §8.2

### E03 `JobStatusChanged`  (job → lifecycle, notification, verification)
```ts
{
  job_id: string
  company_id: string
  from_status: JobStatus
  to_status: JobStatus
  reason_code?: string             // เช่น VERIFY_TIMEOUT (Fail-safe), REPORT_THRESHOLD, ADMIN_DISMISSED, DEADLINE_EXPIRED (Job ปิดอัตโนมัติเมื่อหมดเขตรับสมัคร), ADMIN_REMOVED (Admin ลบประกาศโดยตรง — `POST /admin/jobs/{id}/actions/remove`)
  reason?: string
  submission_id?: string           // ต้องส่งเมื่อ reason_code = VERIFY_TIMEOUT: การส่งตรวจ (E01) ที่หมดเวลา — Verification ใช้ใส่ใน JobVerified ที่ Admin ตัดสินรายการ Fail-safe ซึ่งอาจยังไม่เคยมีผลตรวจ
  entity_version: number
  changed_at: string
  application_effect?: 'FREEZE' | 'UNFREEZE' | 'CANCEL_PRE_APPROVAL' | 'FLAG_POST_APPROVAL' | 'NONE'
}
```
`application_effect` เป็นคำแนะนำให้ Lifecycle ตามตาราง README 5.1.2 (Lifecycle เป็นผู้ตัดสินใจเปลี่ยนใบสมัครเอง)

**Job ต้องส่ง E03 ทุกการเปลี่ยนสถานะ** รวมทุกแถวที่เข้า `VERIFYING` (ส่งคู่กับ E01 ใน transaction เดียว ส่ง E03 ก่อน) — ค่า `application_effect` ของแถวเหล่านั้น: `PUBLISHED → VERIFYING` = `FREEZE` (มีใบสมัครค้างได้), `DRAFT`/`AUTO_REJECTED`/`ADMIN_REJECTED → VERIFYING` = `NONE`; `→ SUSPENDED` = `FREEZE`; `SUSPENDED → PUBLISHED|CLOSED` (RESTORE) = `UNFREEZE` (ดู [data-schema.md](data-schema.md) §8.2) — PM ตัดสิน 2026-11-15

**`application_effect` ของการตีกลับ/ลบ และของผลตรวจ (PM ตัดสิน 2026-11-16):** `→ ADMIN_REJECTED` (และ `→ REMOVED` เมื่อ Job ทำ E02 `REMOVE`) = `CANCEL_PRE_APPROVAL` — ค่าเดียวนี้หมายถึงทั้งสองกรณีตาม README 5.1.2 โดย Lifecycle ตรวจสถานะใบสมัครแต่ละใบเอง: ยังไม่ถึง `ADVISOR_APPROVED` ⇒ `CANCELLED` (ระบุเหตุผลว่างานถูกตีกลับ/ระงับถาวร) พร้อมแจ้งนักศึกษาและอาจารย์ที่ปรึกษา และคืนโควตาที่จองไว้; ตั้งแต่ `ADVISOR_APPROVED` ขึ้นไป (รวม `IN_PROGRESS`) ⇒ ไม่ยกเลิกอัตโนมัติ แต่ติดธงเตือนให้อาจารย์พิจารณา — `FLAG_POST_APPROVAL` สงวนไว้ ยังไม่มีผู้ส่ง (Lifecycle ไม่ต้องรอค่านี้) ส่วนการเข้า `PUBLISHED` จากผลตรวจ (`APPROVE`/`ADMIN_APPROVE`) = `UNFREEZE` และการเข้า `PENDING_REVIEW` (`PENDING_REVIEW`/`APPEAL_ACCEPTED`/Fail-safe `VERIFY_TIMEOUT`) = `FREEZE`

**ค่าที่ Job ตั้งเมื่อรับ E02 (PM ตัดสิน 2026-11-16):** `published_at = now` เฉพาะเมื่ออนุมัติ (`VERIFYING → PUBLISHED`, `PENDING_REVIEW → PUBLISHED`) ไม่ตั้งตอน `RESTORE` (`SUSPENDED → PUBLISHED`) เพื่อไม่ให้ประกาศที่ถูกระงับแล้วคืนสถานะเด้งขึ้นบนสุดของหน้าค้นหา; `verifying_since` ตั้งเมื่อเข้า `VERIFYING` และเคลียร์เป็น NULL เมื่อออกจาก `VERIFYING` (ใช้ทำ Fail-safe 5 นาที); `status_history.actor_role` ของการเปลี่ยนจาก E02 = `PLATFORM_ADMIN` เมื่อ `decided_by = ADMIN` ไม่เช่นนั้น `SYSTEM` (`actor_id` เป็น NULL เพราะ E02 ไม่พก user id)

### E04 `ReportThresholdReached`  (verification → job, notification)
```ts
{
  job_id: string
  company_id: string
  report_count: number          // นับเฉพาะรายงานที่นับเข้าเกณฑ์
  queue_item_id: string         // รายการคิว Admin ที่สร้างแล้ว (Job เก็บไว้เทียบกับ `queue_item_id` ของ E02 REMOVE/RESTORE — กันเหตุการณ์ข้ามรอบ)
  reached_at: string
}
```
**ผลต่อประกาศ (Job):** `PUBLISHED → SUSPENDED` และ `CLOSED → SUSPENDED` (PM ตัดสิน 2026-11-15: ประกาศ `CLOSED` รายงานได้ตาม R5-G01) — Job เก็บสถานะเดิมใน `suspended_from_status` (`PUBLISHED` หรือ `CLOSED`) แล้วส่ง E03 (`application_effect=FREEZE`, `reason_code=REPORT_THRESHOLD`); `JobVerified.RESTORE` คืนสถานะเดิมตาม `suspended_from_status` (ถ้าเลย `application_deadline` ระหว่างระงับ ⇒ `CLOSED`), `REMOVE` ⇒ `REMOVED` — ตาราง Map ใน [data-schema.md](data-schema.md) §8.2

**คีย์ของรอบรายงาน (Job — PM ตัดสิน 2026-11-16):** `queue_item_id` คือตัวระบุรอบที่ไม่ซ้ำกัน (หนึ่งรอบ = หนึ่งรายการคิว) ไม่ใช่ `event_id` Job เก็บทุก `queue_item_id` ที่เคยรับของแต่ละประกาศ พร้อมสถานะ `ACTIVE`/`CLOSED` และ `reached_at` (เช่นตาราง `report_rounds`) แล้วใช้กติกานี้ — ข้ามพร้อม log ไม่ throw ไม่ retry ทุกกรณี:
1. **E04 ซ้ำ:** `queue_item_id` เคยรับแล้ว (รอบ `ACTIVE` หรือ `CLOSED`) ⇒ ข้าม แม้ส่งซ้ำด้วย `event_id` ใหม่และแม้ไม่มีรอบ `ACTIVE` แล้ว (เช่นหลัง `RESTORE`)
2. **E04 มาช้าข้ามรอบ:** `reached_at` เก่ากว่า (น้อยกว่า) รอบล่าสุดที่เคยรับของประกาศเดียวกัน ⇒ ข้าม; เท่ากันพอดีแต่ `queue_item_id` ต่างกัน ⇒ **ไม่ถือว่าเก่ากว่า** (ผ่านเป็นรอบใหม่)
3. **E04 ใหม่ที่ผ่านข้อ 1–2:** ประกาศอยู่ `PUBLISHED`/`CLOSED` ⇒ ระงับและเปิดรอบ `ACTIVE`; สถานะอื่นให้ข้ามพร้อม log
4. **E02 `REMOVE`/`RESTORE`:** ปิดรอบ (`ACTIVE → CLOSED`) เฉพาะเมื่อ `queue_item_id` ตรงกับรอบ `ACTIVE` ของประกาศนั้น ไม่เทียบ `submission_id` (ดู E02) — `queue_item_id` เคยรู้จักแล้วแต่ไม่ใช่รอบ `ACTIVE` หรือประกาศไม่ได้ถูกระงับอยู่ ⇒ ข้าม; `queue_item_id` ที่ **ไม่เคยรู้จักเลย** ⇒ ข้อ 5
5. **คำตัดสินมาก่อน E04 (PM ตัดสิน 2026-11-18):** E04 อาจเข้า Retry Queue แล้ว E02 `REMOVE`/`RESTORE` มาถึงก่อน — ห้ามทิ้งคำตัดสิน ให้ Job บันทึกแถวรอบสถานะ `DECIDED` (เก็บ `decision`, `decided_at`, `decided_by` และ `correlation_id` ของ E02 — รวมทุกฟิลด์ที่เส้นทางปกติดึงจาก E02 ไปสร้าง `status_history`/E03 เช่น `reasons` ถ้าเส้นทางปกติใช้ เพื่อให้ผลลัพธ์ของสองเส้นทางเหมือนกัน; `UNIQUE (job_id, queue_item_id)`) โดยไม่แตะประกาศ แล้วเมื่อ E04 ของ `queue_item_id` นั้นมาถึง (ข้อ 1 ไม่นับ `DECIDED` เป็น "เคยรับ" และข้อ 2 ยังใช้ตามเดิม) ให้ประมวลผลตามคำตัดสินใน Transaction เดียว:
   - `RESTORE` ⇒ **ไม่ระงับ** ปิดรอบเป็น `CLOSED` ประกาศไม่เปลี่ยน ไม่ส่ง E03
   - `REMOVE` ⇒ ประกาศ `PUBLISHED`/`CLOSED` ⇒ `REMOVED` ส่ง E03 ลำดับเดียวกับเส้นทางปกติ: `FREEZE` (`reason_code=REPORT_THRESHOLD`) ตามด้วย E03 ของ `REMOVE` (Lifecycle/Notification เห็นลำดับเหมือนเดิม) — `correlation_id` ของ `FREEZE` และ `status_history` ของการระงับใช้ของ **E04** (เหตุของรายการนั้น, actor `SYSTEM`) ส่วน E03 ของ `REMOVE` และ `status_history` ของมันใช้ `correlation_id` และ `decided_by` ที่เก็บไว้จาก **E02** (`decided_by = ADMIN` ⇒ `actor_role = PLATFORM_ADMIN`)
   - ประกาศอยู่สถานะอื่น ⇒ ข้ามพร้อม log (เหมือนข้อ 3); รอบที่ถูกประมวลผลแล้วเป็น `CLOSED`
   - แถว `DECIDED` ที่ไม่มี E04 มาจับคู่เกิน 30 วัน ⇒ ล้างพร้อม log ระดับ `warn`
6. **E04 ที่ payload ไม่ถูกต้อง (PM ตัดสิน 2026-11-18 — ข้อยกเว้นเดียวของ "ไม่ throw ไม่ retry" ข้างต้น):** `job_id`/`company_id`/`queue_item_id` ไม่ใช่ UUID, `report_count` ไม่ใช่จำนวนเต็ม ≥ 1 หรือ `reached_at` ไม่ตรงรูปแบบ `YYYY-MM-DDTHH:mm:ss(.s{1,3})?Z` (UTC ลงท้าย `Z`, เศษวินาที 0–3 หลัก), เป็นวันที่ที่ไม่มีอยู่จริง (เช่น เดือน 13) หรือเป็นค่าว่าง (`null`, สตริงว่าง) — รวมถึง **เศษวินาทีละเอียดกว่ามิลลิวินาที** เช่น `.000900Z` (ปฏิเสธก่อนแปลงเป็น `Date` เพราะการปัดทำให้ Stale-Round Guard ในข้อ 2 ตรวจไม่พบ — PM ตัดสิน 2026-11-18, E04-05) ⇒ **ไม่ระงับประกาศ** ส่ง Dead-letter ไม่ retry พร้อม log ระดับ `error` (เป็นข้อผิดพลาดของผู้ส่ง ต้องไม่เงียบ) ห้ามแปลงค่าที่ผิดเป็นวันที่ใดๆ
> **หมายเหตุ:** การแจ้ง "อาจารย์ที่ปรึกษาของนักศึกษาที่มีใบสมัครกับประกาศนั้น" ทำโดย Lifecycle เมื่อรับ `JobStatusChanged` (to=`SUSPENDED`) เพราะ Lifecycle รู้ใบสมัคร Notification ที่รับ E04 แจ้งเฉพาะ Admin

### E05 `CompanyStatusChanged`  (identity → job, lifecycle, verification, notification)
```ts
{
  company_id: string
  status: 'PENDING' | 'NEED_MORE_INFO' | 'VERIFIED' | 'REJECTED' | 'SUSPENDED'
  previous_status?: string
  snapshot: {
    name: string
    logo_key?: string
    university_partner: boolean
    verified_badge: boolean
  }
  owner_user_id?: string
  reason?: string
  entity_version: number
  changed_at: string
}
```
ส่งทุกครั้งที่ **สถานะ หรือ Snapshot (ชื่อ/โลโก้/ป้าย Partner)** เปลี่ยน

`status = SUSPENDED`: Job/Lifecycle **ไม่เปลี่ยนสถานะประกาศ** แต่ซ่อนและปิดรับสมัครตามเงื่อนไขร่วม "ประกาศ `PUBLISHED` และบริษัท `VERIFIED`" และ Lifecycle Freeze SLA ของใบสมัครที่ยังไม่ `IN_PROGRESS` จนกว่าจะกลับเป็น `VERIFIED` ([data-schema.md](data-schema.md) §8.2.2)

### E06 `CompanyEntitlementChanged`  (identity → job)
```ts
{ company_id: string, featured_enabled: boolean, fast_track_enabled: boolean,
  entity_version: number, changed_at: string }
```
**ผู้รับมีแค่ Job** (PM ตัดสิน 2026-11-15): Job ใช้ `featured_enabled` ตอนเปิด Featured และใส่ `fast_track` ลงใน `JobSubmitted` เป็น snapshot ณ ตอนส่งตรวจ — Verification ใช้ค่านั้นจาก E01 จึงไม่ต้องรับ E06 และไม่เก็บสำเนา `company_entitlements`

### E07 `AdvisorLinkChanged`  (identity → lifecycle, notification)
```ts
{
  student_user_id: string
  old_advisor_id?: string
  new_advisor_id?: string
  link_status: 'LINKED' | 'UNLINKED'     // ADVISOR_LINK_PENDING เลิกใช้ (2026-11-21)
  changed_by: 'STUDENT' | 'ADVISOR' | 'ADMIN'
  entity_version: number
  changed_at: string
}
```
Lifecycle ย้าย `advisor_id` ของใบสมัครที่ยังไม่สิ้นสุดเมื่อ `link_status = LINKED`

### E08 `ApplicationStatusChanged`  (lifecycle → notification)
```ts
{
  application_id: string
  job_id: string
  company_id: string
  student_user_id: string
  advisor_user_id?: string
  hr_user_ids?: string[]          // ผู้รับแจ้งฝั่งบริษัท (ถ้าเจาะจง)
  from_status?: ApplicationStatus // ไม่มีเมื่อสร้างใบสมัคร (to_status = PENDING) — PM ตัดสิน 2026-11-18: ห้ามใส่ค่าหลอก
  to_status: ApplicationStatus
  actor_user_id?: string          // null = SYSTEM
  actor_role: 'STUDENT' | 'COMPANY_HR' | 'ADVISOR' | 'PLATFORM_ADMIN' | 'SYSTEM'
  reason?: string
  terminated_by?: 'COMPANY' | 'STUDENT' | 'ADVISOR' | 'ADMIN'
  entity_version: number
  changed_at: string
}
```

### E09 `ReviewSubmitted`  (lifecycle → verification)
```ts
{
  review_id: string
  application_id: string
  student_user_id: string                       // เจ้าของรีวิว (ใช้ส่งต่อใน E10 เพื่อแจ้งนักศึกษา — เป็น user_id ไม่ใช่ข้อมูลส่วนบุคคล)
  company_id: string
  content: { title?: string, body: string }     // เผยแพร่ทันที (ไม่สแกนเนื้อหา)
  rating: 1 | 2 | 3 | 4 | 5
  outcome_label: 'PASS' | 'FAIL' | 'TERMINATED' | 'NO_EVALUATION'
  submitted_at: string
}
```

### E10 `ReviewModerationResult`  (verification → lifecycle, notification)
```ts
{
  review_id: string
  student_user_id: string                    // ส่งต่อจาก E09 — Notification ใช้แจ้งนักศึกษา (ไม่ต้องหาเจ้าของรีวิวเอง)
  decision: 'PUBLISH' | 'HOLD' | 'ADMIN_PUBLISH' | 'ADMIN_REMOVE'   // Verification ตอบ PUBLISH ทุกครั้งที่รับ E09 (HOLD เลิกใช้); ADMIN_REMOVE มาจากคิว REVIEW_REPORT
  reasons: Array<{ code: 'REPORTED' | 'ADMIN', detail?: string }>
  decided_by: 'SYSTEM' | 'ADMIN'
  decided_at: string
}
```
`HOLD` เลิกใช้ (2026-11-21: ไม่มีการสแกนคำต้องห้าม/ข้อมูลติดต่อในรีวิว) — ค่าคงไว้ใน enum เพื่อความเข้ากันได้ย้อนหลัง

**กติกาของผู้รับ (Lifecycle) — สไลซ์ 3 แบบ A:** `ADMIN_REMOVE` ใช้ได้กับรีวิวที่ `SUBMITTED` **หรือ `PUBLISHED`** (`HELD` เลิกใช้) (จาก `PUBLISHED` ⇒ เปลี่ยนเป็น `REMOVED` และส่ง `ReviewPublished` ใหม่ให้ตัวนับคะแนนตรง — มาจาก Admin ตัดสินรายการ `REVIEW_REPORT`); `ADMIN_PUBLISH` ของรีวิวที่ `PUBLISHED` อยู่แล้ว ⇒ ข้ามเงียบ (เป็นการยืนยันให้คงอยู่); E10 ที่สถานะรีวิวไม่ตรงกับที่คาด ⇒ ข้ามพร้อม log ไม่ throw; `reasons` ของการตัดสินโดย Admin มี `ADMIN` (พร้อม `detail` เมื่อมีเหตุผล) และ `REPORTED` เมื่อมาจากรายงาน

### E11 `ReviewPublished`  (lifecycle → identity, notification)
```ts
{
  review_id: string
  company_id: string
  change: 'PUBLISHED' | 'REMOVED' // PUBLISHED = รีวิวเพิ่งเผยแพร่; REMOVED = Admin ถอดรีวิวที่เผยแพร่แล้ว (ADMIN_REMOVE) — PM ตัดสิน 2026-11-22
  rating: number
  company_review_count: number     // จำนวนรีวิวที่เผยแพร่รวมของบริษัท หลังรวมรีวิวนี้
  company_rating_sum: number       // ผลรวมคะแนน (Identity คำนวณค่าเฉลี่ยเอง)
  entity_version: number           // เวอร์ชันของ "ชุดสถิติบริษัท" ที่ Lifecycle นับ
  published_at: string
}
```
ส่งสถิติรวมแบบ absolute (ไม่ใช่ delta) เพื่อให้ Idempotent และรองรับลำดับสลับ

**`change` (PM ตัดสิน 2026-11-22):** event เดียวใช้ทั้งตอนเผยแพร่และตอนถอดรีวิว (คงชื่อเดิม) — Identity ใช้เฉพาะสถิติ (ไม่สน `change`, เลือกค่าตาม `entity_version`) ส่วน Notification แจ้ง HR "มีรีวิวใหม่" **เฉพาะ `change = PUBLISHED`** และข้าม `REMOVED` เงียบ ๆ; ผู้รับที่ได้ event ไม่มี `change` (ส่งก่อนเพิ่มฟิลด์นี้) ให้ถือเป็น `PUBLISHED`; `published_at` ของ `REMOVED` คือเวลาที่ถอด

### E12 `CertificateIssued`  (lifecycle → notification)
```ts
{ certificate_id: string, application_id: string, student_user_id: string,
  company_id: string, issued_by_user_id: string, issued_at: string }
```

### E13 `CertificateRevoked`  (lifecycle → notification)
```ts
{ certificate_id: string, application_id: string, student_user_id: string,
  revoked_by_user_id: string, revoked_by_role: 'COMPANY_HR' | 'PLATFORM_ADMIN',
  reason: string, revoked_at: string }
```

### E14 `ReminderDue`  (lifecycle → notification)
```ts
{
  reminder_type: string            // ดูรายการด้านล่าง
  entity_type: 'APPLICATION' | 'CERTIFICATE' | 'PROBLEM_REPORT'
  entity_id: string
  due_date: string                 // YYYY-MM-DD (Asia/Bangkok) — ส่วนหนึ่งของ unique key ใน reminder_log
  audience: Array<{ user_id: string, role: string }>
  context: { application_id?: string, days_overdue?: number, deadline_at?: string }
}
```
`reminder_type` ที่ใช้ (ตาม README 5.3): `HR_RESPOND_PENDING_D3`, `HR_RESPOND_PENDING_D7`, `STUDENT_CONFIRM_D3`, `ADVISOR_APPROVE_D3`, `ADVISOR_APPROVE_ESCALATE_ADMIN_D7`, `HR_START_CONFIRM_ON_START`, `HR_START_CONFIRM_D3`, `START_CONFIRM_ESCALATE_D7`, `HR_EVALUATE_D3`, `EVALUATE_ESCALATE_D14`, `HR_ISSUE_CERT_D3`, `ISSUE_CERT_ESCALATE_D14`, `ADVISOR_DISPUTE_D3`, `DISPUTE_ESCALATE_D7`, `COMPANY_SUSPENDED_DECISION`

`COMPANY_SUSPENDED_DECISION` (PM ตัดสิน 2026-11-18): ไม่ใช่การเตือนตามเวลา แต่ใช้แจ้งว่าบริษัทถูกระงับขณะ `IN_PROGRESS` และอาจารย์ต้องตัดสิน `continue`/`terminate` (data-schema §8) — ส่งตอน Lifecycle ตั้ง `company_suspended_decision = PENDING` (Consumer E05); `entity_type = APPLICATION`, `audience` = อาจารย์ที่ดูแลและนักศึกษาของใบนั้น, `due_date` = วันที่ (Asia/Bangkok) ที่รับ E05 (ชนกับ unique key ของ `reminder_log` ⇒ ไม่แจ้งซ้ำเมื่อรับ E05 ซ้ำ); ถูกระงับรอบใหม่ (คนละวัน) ⇒ แจ้งใหม่ได้

> `EXPIRED` **ไม่ส่งเป็น `ReminderDue`** — เป็นการเปลี่ยนสถานะโดย Lifecycle แล้วส่ง `ApplicationStatusChanged`

### E15 `UserDeletionRequested`  (identity → lifecycle, job, verification, notification)
```ts
{ user_id: string, role: string, company_id?: string, requested_at: string,
  mode: 'DELETE_AND_ANONYMIZE', anonymous_actor_id: string }
```
`anonymous_actor_id` คือรหัสนิรนามที่ทุก Service ใช้แทน `actor_id` ใน `status_history` / `admin_audit_log` (README 5.11) ผู้รับตอบกลับด้วย Log เท่านั้น (ไม่ต้องมี Event ตอบรับ ในเฟสนี้) — การแทนค่าทำได้ภายใต้ Authorized Anonymization Operation เท่านั้น (trigger append-only ยอมให้แก้เฉพาะคอลัมน์ actor ภายใน transaction ที่ตั้ง `internpath.anonymize`; ดู [data-schema.md](data-schema.md) §2.3)

### E16 `UserSuspended`  (identity → gateway, notification)
```ts
{ user_id: string, suspended: boolean, reason?: string, entity_version: number, at: string }
```
Gateway ใช้อัปเดต Denylist ทันที (`suspended=false` = ถอดออก)

### E17 `ProblemReportCreated`  (lifecycle → notification)
```ts
{ problem_report_id: string, application_id: string, student_user_id: string,
  advisor_user_id: string, category: string, created_at: string }
```
**ห้ามแจ้ง HR/บริษัท** (README 5.2.2)

### E19 `ConductReportCreated`  (lifecycle → notification)
```ts
{ conduct_report_id: string, application_id: string, student_user_id: string,
  advisor_user_id: string, company_id: string, category: string, created_at: string }
```
HR รายงานพฤติกรรมนักศึกษาที่กำลังฝึกงานถึงอาจารย์ — แจ้ง**อาจารย์ที่ปรึกษาเท่านั้น** (in-app + อีเมล ลิงก์ `/advisor/conduct-reports`); ไม่มีรายละเอียดใน Event

### E18 `CompanyFlagChanged`  (verification → job, notification)
```ts
{ company_id: string, flag: 'UNDER_REVIEW', active: boolean,
  trigger_count?: number, set_by: 'SYSTEM' | 'ADMIN', entity_version: number, at: string }
```
Job เก็บค่าไว้เพื่อใส่ใน `JobSubmitted.company_flag_under_review`

---

## 6. ตารางผู้รับ → การแจ้งเตือน (Notification)

| Event | ผู้ได้รับแจ้ง | เงื่อนไข |
| :--- | :--- | :--- |
| `JobStatusChanged` | HR ของบริษัท | to ∈ {`PUBLISHED`, `PENDING_REVIEW`, `ADMIN_REJECTED`, `SUSPENDED`, `REMOVED`}; `ADMIN_REJECTED` แจ้งทางอีเมลด้วย (README UAT-32) |
| `ReportThresholdReached` | Admin | เสมอ |
| `CompanyStatusChanged` | HR Owner | เมื่อสถานะ = `VERIFIED` / `NEED_MORE_INFO` / `REJECTED` / `SUSPENDED` |
| `AdvisorLinkChanged` | อาจารย์ที่ผูกกับนักศึกษา, นักศึกษา | In-app ตาม `link_status` และกฎผู้รับด้านล่าง อาจารย์สร้างนักศึกษา = `LINKED` ทันที (`changed_by=ADVISOR`); ยกเลิกบัญชีที่ยังไม่ตั้งรหัสผ่าน = `UNLINKED` (`changed_by=ADVISOR`). อีเมลคำเชิญและการส่งซ้ำเป็นหน้าที่ของ Identity |
| `ApplicationStatusChanged` | ตาม **Recipient Matrix §6.1** (แยกตาม `to_status`) | ผู้รับ: นักศึกษา, HR, อาจารย์ ตามสถานะ |
| `ReviewModerationResult` | นักศึกษา (`student_user_id` ใน payload) | เฉพาะ `ADMIN_REMOVE` |
| `ReviewPublished` | HR ของบริษัท | มีรีวิวใหม่ (เฉพาะ `change = PUBLISHED`) |
| `CertificateIssued` / `CertificateRevoked` | นักศึกษา | — |
| `ReminderDue` | `audience` ใน Payload; **ชนิดยกระดับ 5 ชนิด** (`ADVISOR_APPROVE_ESCALATE_ADMIN_D7`, `START_CONFIRM_ESCALATE_D7`, `EVALUATE_ESCALATE_D14`, `ISSUE_CERT_ESCALATE_D14`, `DISPUTE_ESCALATE_D7`) Notification **เพิ่ม Admin เอง** (รายชื่อจาก `GET /internal/v1/admins` — Lifecycle เรียก Identity endpoint นี้ไม่ได้ จึงไม่ใส่ Admin ใน `audience`) • `audience` ว่างได้ (เช่น `ADVISOR_APPROVE_ESCALATE_ADMIN_D7` ส่งถึง Admin อย่างเดียว) ⇒ Notification **ต้องไม่ทิ้ง Event** ต้องเติม Admin แล้วส่งตามปกติ (PM ตัดสิน 2026-11-18) | In-App และอีเมล (README UAT-32) |
| `ProblemReportCreated` | อาจารย์ + Admin | เสมอ |
| `ConductReportCreated` | อาจารย์ที่ปรึกษา | เสมอ (in-app + อีเมล) |
| `CompanyFlagChanged` | Admin | `active=true` |
| `UserDeletionRequested` | — | ลบกล่องข้อความ/บันทึกส่ง |
| `UserSuspended` | — | บันทึกเท่านั้น |

### 6.1 Recipient Matrix ของ `ApplicationStatusChanged` (E08) — **ยืนยันแล้ว (PM) 2026-11-15 (v2)**

> Tester (เจ้าของ Lifecycle) แก้ได้ถ้ามีเหตุผลด้านโดเมน แต่ต้องแก้ตารางนี้ในเอกสารและแจ้งเจ้าของ Notification (กฎ "contract ล็อก" — developer-guide §4 ข้อ 8) v2 แก้จากร่างแรก: `HR_REJECTED` ไม่แจ้งอาจารย์, `ADVISOR_REJECTED` แจ้ง HR, `IN_PROGRESS` ส่งอีเมลถึงนักศึกษา และอาจารย์ได้รับแจ้งเรื่องถอน/ถอนข้อเสนอ/หมดเวลาเฉพาะเมื่อใบสมัครเคยถึงขั้นของอาจารย์

In-App + อีเมล = แจ้งทั้งสองช่องทาง • In-app = In-App อย่างเดียว • — = ไม่แจ้ง (ตามสถานะ `to_status`)

| `to_status` | นักศึกษา | HR | อาจารย์ |
| :--- | :-: | :-: | :-: |
| `PENDING` | — | In-App + อีเมล | — |
| `HR_ACCEPTED` | In-App + อีเมล | — | — |
| `ADVISOR_PENDING` | — | In-app | In-App + อีเมล |
| `ADVISOR_APPROVED` | In-App + อีเมล | In-App + อีเมล | — |
| `IN_PROGRESS` | In-App + อีเมล (HR ปรับ `start_date`/`end_date` ได้ตอนยืนยัน — UAT-35) | — | In-app |
| `EVALUATED_PASS` | In-App + อีเมล | — | In-app |
| `EVALUATED_FAIL` | In-App + อีเมล | — | In-App + อีเมล |
| `FAIL_DISPUTED` | — | In-app | In-App + อีเมล |
| `REEVALUATION_REQUESTED` | In-app | In-App + อีเมล | — |
| `COMPLETED`, `NO_EVALUATION` | In-app | In-app | In-app |
| `TERMINATED` | In-App + อีเมล | In-App + อีเมล | In-App + อีเมล |
| `HR_REJECTED` | In-App + อีเมล | — | — |
| `ADVISOR_REJECTED` | In-App + อีเมล | In-app | — |
| `OFFER_RESCINDED` | In-App + อีเมล | — | In-app เฉพาะเมื่อ `from_status` ∈ {`ADVISOR_PENDING`, `ADVISOR_APPROVED`} |
| `CANCELLED` (ประกาศถูกตีกลับ/ลบ — README 5.1.2) | In-App + อีเมล | — | In-app (แจ้งเสมอ) |
| `STUDENT_DECLINED` | — | In-app | — |
| `WITHDRAWN` | — | In-app | In-app เฉพาะเมื่อ `from_status` ∈ {`ADVISOR_PENDING`, `ADVISOR_APPROVED`} |
| `EXPIRED` | In-app | In-app | In-app เฉพาะเมื่อ `from_status = ADVISOR_APPROVED` |

ผู้รับใช้ `advisor_user_id` ของ payload (ผูกกับใบสมัครตั้งแต่ตอนสมัคร) — การจำกัดอาจารย์ตาม `from_status` ในตารางเป็นการตัดสินเรื่องปริมาณการแจ้งเตือน ไม่ใช่ข้อจำกัดทางเทคนิค • แถว `PENDING` (สร้างใบสมัคร) ไม่มี `from_status` (ฟิลด์เป็น optional) — Notification ต้องไม่พึ่ง `from_status` เมื่อ `to_status = PENDING` (เงื่อนไข `from_status` ในตารางใช้กับสถานะอื่นเท่านั้น) • Admin ไม่อยู่ใน E08 (Admin รับแจ้งจาก E04, E10, E14 ฯลฯ) • ใบรับรอง/รีวิว/เตือน SLA ใช้ E11–E14 ไม่ใช่ตารางนี้

กฎกลาง: **ไม่แจ้งผู้กระทำเอง** (`actor_user_id`) • ผู้รับฝั่งบริษัทใช้ `hr_user_ids` ถ้ามี ไม่มีให้ดึงสมาชิกบริษัทจาก `GET /internal/v1/companies/{id}/members` • ผู้ใช้ที่ถูกระงับ/ลบไม่ได้รับ • 1 แถวต่อ (`source_event_id`, `user_id`, `type`) (`notifications` UNIQUE) • เมื่อ Event เดียวมีหลายผู้รับ ผู้รับแต่ละคนได้ 1 รายการ

**นโยบายอีเมลและการส่งซ้ำ (PM ตัดสิน 2026-11-15):** ก่อนส่งอีเมลให้เขียนแถว `delivery_logs` (unique ต่อ `notification_id` + `channel`) สถานะ `PENDING` แล้วจึงส่ง เมื่อส่งสำเร็จอัปเดตเป็น `SENT` — ถ้า Consumer ล้มหลังส่งแต่ก่อนบันทึกผล การ retry จะเห็นแถว `PENDING` และ **ส่งซ้ำ** (ยอมรับอีเมลซ้ำนานๆ ครั้ง ดีกว่าให้แจ้งเตือนเรื่อง deadline หาย); แถวที่เป็น `SENT` แล้วต้องไม่ส่งอีก

---

## 7. Checklist เมื่อเพิ่ม Event ใหม่
1. เพิ่มแถวใน §4 และ Payload ใน §5
2. เพิ่ม Type ที่ `libs/contracts/events`
3. ผู้ส่งเขียนผ่าน Outbox เท่านั้น • ผู้รับทำ Idempotency + `entity_version` (ถ้าเป็นสถานะ)
4. อัปเดตคอลัมน์ Consume/Publish ใน [architecture.md](architecture.md) §2
5. เพิ่มเทสต์: ส่งซ้ำ, ส่งสลับลำดับ, Consumer ล้มเหลวจน DLQ
