# Vaidh Workspace

A local collaborative legal workspace prototype implementing all five required tasks: firm/case isolation, evidence-linked bilingual DOCX/PDF editing, real-time WebSocket editing with offline conflict recovery, Git-style three-way branching/merging with digest-bound partner approval, and reviewed AI rewrite proposals with a key-free Demo mode.

## Prerequisites

* **Node.js 22.x** (uses the built-in `node:sqlite` `DatabaseSync` module with WAL mode and foreign keys — zero native compilation or external database server required)
* **npm 10+**
* Works on macOS, Linux, and Windows.

## Local Setup & Startup

```bash
# 1. Install dependencies (.npmrc enables legacy-peer-deps automatically)
npm install

# 2. (Optional) Copy environment template
cp .env.example .env

# 3. Seed the database and encrypted sample DOCX/PDF files
npm run reset

# 4. Start the full-stack server (Express API + WebSockets + Vite UI on port 3000)
npm run dev
```

Open **http://localhost:3000** in your browser.

To run a production build locally:

```bash
# macOS / Linux
npm run build
NODE_ENV=production npm run dev

# Windows PowerShell
npm run build
$env:NODE_ENV="production"; npm run dev
```

### Reset Seed Data Anytime

```bash
npm run reset
```

This cleanly wipes and re-creates `./data/vaidh.sqlite`, `./data/encrypted_files/*.enc`, and the `07_acquisition_agreement_v2.docx` fixture. Lead partner **Maya Sen** also has a **Reset seed** button in the sidebar.

## Local Test Accounts

Default password for all local demo accounts: **`Demo@2026!`** (configurable via `DEMO_SEED_PASSWORD`).

| User | Email | Firm | Role & Access |
| --- | --- | --- | --- |
| Maya Sen | `maya@mehtarao.example` | Mehta & Rao Legal | Partner — `A-ACQ-001` (Sahyadri), `A-RESTRICTED-002` (Aravali) |
| Arjun Rao | `arjun@mehtarao.example` | Mehta & Rao Legal | Editor — `A-ACQ-001` (Sahyadri), `A-RESTRICTED-002` (Aravali) |
| Nisha Verma | `nisha@mehtarao.example` | Mehta & Rao Legal | Editor — `A-ACQ-001` **only** (no Aravali) |
| Kabir Das | `kabir@reviewer.example` | Mehta & Rao Legal (invited) | Reviewer — `A-ACQ-001` **only** (comment only) |
| Leena Shah | `leena@iyermenon.example` | Iyer & Menon Associates | Partner — `B-MATTER-001` (Malabar) **only** (no Mehta & Rao) |

## Supplied Legal Documents

The 4 supplied PDF source files are loaded directly from `public/assets/aistudio/` (exact SHA-256 hashes matching `source_manifest.json`) and encrypted at rest using **AES-256-GCM envelope encryption** (unique per-file DEK wrapped by a 256-bit master key in `FILE_ENCRYPTION_KEY` or auto-generated `./data/.master.key`):

* `01_acquisition_agreement_v1.docx` (`SRC-AGREEMENT` r1) — Sahyadri first draft (15 June 2027, INR 3,000,000, 3 numbered clauses, no notice clause)
* `02_commercial_terms.pdf` (`SRC-TERMS` r1, supplied PDF) — Proposed 1 July 2027, INR 5,000,000, no notice period agreed
* `03_bilingual_client_note.docx` (`SRC-CLIENT-NOTE` r1) — English + Hindi Devanagari note with headings, bullets, numbering, bold, and italic
* `04_due_diligence_note.pdf` (`SRC-DILIGENCE` r1, supplied PDF) — Findings 1–4 summary
* `05_requested_amendments.docx` (`SRC-AMENDMENTS` r1) — Requested amendments
* `06_closing_checklist.pdf` (`SRC-CLOSING` r1, supplied PDF) — Deadline 30 June 2027 at 17:00 Asia/Kolkata
* `07_acquisition_agreement_v2.docx` (`SRC-AGREEMENT` r2) — Held as a replaceable later draft (**Import v2 draft** button on v1)
* `08_aravali_restricted_dispute.pdf` (`SRC-ARAVALI-BRIEF` r1, supplied PDF) — Restricted Aravali case (`ARAVALI-PRIVATE-7421`, Maya & Arjun only)
* `09_malabar_supplier_agreement.docx` (`SRC-MALABAR-AGREEMENT` r1) — Iyer & Menon Associates only

## Automated End-to-End Verification

Keep the server running in **Terminal 1** (`npm run dev` on `http://localhost:3000`), then open a **second terminal** and run:

```bash
npm run test:verify
```

This tests firm/case isolation, single-use invitation locking, bilingual DOCX round-trip with Hindi, review table conflict/unknown rules, offline same-clause conflict vs disjoint auto-merge, dropped-reply idempotency, three-way merge LCA + conflict resolution + partner-only digest-bound approval + stale approval rejection + atomic mid-merge rollback + double-send merge idempotency, AI cancel-race/stale-reply blocking, and immediate access revocation.

## Design Choices & Brainstorming Summary

* **Backend authorization**: Every REST endpoint and WebSocket subscribe/broadcast passes through `checkCaseAccess(userId, caseId, minRole)` in `server.ts`, checking both active `case_memberships.revoked_at IS NULL` and firm equality (unless explicitly invited). Denied reads/searches return generic `403` errors without leaking private file names or counts.
* **Database choice**: SQLite (`node:sqlite` `DatabaseSync`) with `WAL` mode and `BEGIN IMMEDIATE` transactions. Chosen for zero external setup, ACID atomicity during merges, restart durability, and single-command reset. Alternative considered: PostgreSQL — better for multi-node cloud deployment, unnecessary friction for a local single-machine prototype.
* **Collaboration & recovery**: Clause-level optimistic concurrency (`clauseId` UUID + `baseRevisionId` + `clientMutationId` idempotency key) over WebSockets (`/ws`). Disjoint clause edits auto-merge cleanly; overlapping same-clause edits return `409 Conflict` with both drafts displayed side-by-side so neither edit is silently lost. Alternative considered: Yjs CRDT — merges character-level edits automatically without conflicts, but makes server-side revocation enforcement per-message and explicit legal conflict approval harder to audit.
* **Git-style revision & merge engine**: Immutable full-clause snapshots (`revisions` table) with parent links (`parent_revision_id`, `second_parent_revision_id`) and canonical SHA-256 content digests. Partner approvals bind strictly to `(sourceRevisionId, targetRevisionId, combinedDigest)`. Any branch change or wording edit invalidates the approval and requires a fresh preview.
* **AI Demo Mode**: Zero API keys required (`AI_MODE=demo`). Supports prepared replies plus testable scenarios (`standard`, `delayed`, `duplicate`, `cancel_race`, `failure`). Optionally supports live Gemini calls server-side when `GEMINI_API_KEY` is configured and the user selects Live mode.

## Timing Measurement (Task 03)

* **Measured propagation latency**: In local testing (two browser tabs on `localhost:3000` over WebSocket `/ws`), a saved clause edit propagated from the sender's `Save` click to the second user's UI in **\~4–18 ms** (displayed live next to the presence avatars using `serverBroadcastAt` / `clientSentAt` echo).
* **Delay/order note**: Because the server serializes revisions inside SQLite `BEGIN IMMEDIATE` transactions using `baseRevisionId`, out-of-order delayed HTTP retries never silently overwrite newer text; stale requests either auto-merge disjoint clauses or return `409 Conflict`.

## Known Limitations & Unfinished Parts

* Removing a member's access immediately closes live WebSockets and blocks future reads, writes, searches, and reconnect saves, **but cannot erase files already downloaded to the user's device**.
* DOCX import/export preserves text, headings (H1–H3), bullet lists, numbered lists, bold, italic, and Hindi Devanagari Unicode. Fonts, margins, headers/footers, tracked changes XML, and page breaks may differ after export.
* Uploaded arbitrary PDFs use a lightweight text scan for case-scoped search; complex scanned/image PDFs do not run OCR.
* In-page rich text editing uses structured clause blocks with block-level bold/italic toggles rather than inline selection-range formatting ribbons.
* Session tokens are held in React memory (never `localStorage`), so a full browser refresh signs the tab back out intentionally.
* Dependency note: `.npmrc` sets `legacy-peer-deps=true` automatically so plain `npm install` bypasses an `esbuild`/`vite` peer dependency mismatch.

## Reused Libraries & AI Assistance

* **Libraries**: React, Vite, Express, `ws`, `docx`, `mammoth`, `pdfkit`, `jszip`, `lucide-react`, `@google/genai`, `dotenv`, `multer`, `tsx`, and Node's built-in `node:sqlite`.
* **AI assistance**: This prototype was generated with assistance from Google AI Studio (Gemini) and verified locally on Windows PowerShell using `npm run test:verify`.