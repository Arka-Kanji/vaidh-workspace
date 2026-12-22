import fs from 'node:fs';
import path from 'node:path';
import {
  clearEncryptedStorage,
  encryptAndStoreFile,
  hashPassword,
  newId,
} from './crypto.ts';
import { closeDb, DB_PATH, getDb, runInTransaction } from './db.ts';
import { generateDocxBuffer, generatePdfBuffer } from './docxPdf.ts';
import { computeContentDigest } from './mergeEngine.ts';
import type { DocumentClause } from './types.ts';

export const DEMO_PASSWORD = process.env.DEMO_SEED_PASSWORD || 'Demo@2026!';

const SUPPLIED_ASSETS_DIR = path.resolve(process.cwd(), 'public', 'assets', 'aistudio');

function loadSuppliedPdf(filename: string, fallbackTitle: string, fallbackSub: string, fallbackLines: string[]): Promise<Buffer> {
  const fullPath = path.join(SUPPLIED_ASSETS_DIR, filename);
  if (fs.existsSync(fullPath)) {
    return Promise.resolve(fs.readFileSync(fullPath));
  }
  return generatePdfBuffer(fallbackTitle, fallbackSub, fallbackLines);
}

export const SEED_IDS = {
  firmMehta: 'FIRM-A',
  firmIyer: 'FIRM-B',
  clientSahyadri: 'CLIENT-SAHYADRI',
  clientAravali: 'CLIENT-ARAVALI',
  clientMalabar: 'CLIENT-MALABAR',
  caseSahyadri: 'A-ACQ-001',
  caseAravali: 'A-RESTRICTED-002',
  caseMalabar: 'B-MATTER-001',
  userMaya: 'A-PARTNER',
  userArjun: 'A-EDITOR-1',
  userNisha: 'A-EDITOR-2',
  userKabir: 'A-REVIEWER',
  userLeena: 'B-MEMBER',
  docSahAgreementV1: 'doc_01_acquisition_v1',
  docSahCommercial: 'doc_02_commercial_terms',
  docSahBilingual: 'doc_03_bilingual_note',
  docSahDueDiligence: 'doc_04_due_diligence',
  docSahAmendments: 'doc_05_amendments',
  docSahChecklist: 'doc_06_checklist',
  docAravaliBrief: 'doc_08_aravali_brief',
  docMalabarAgreement: 'doc_09_malabar_agreement',
  branchSahMain: 'br_sah_v1_main',
  branchSahBilingualMain: 'br_sah_bil_main',
  branchSahAmendMain: 'br_sah_amend_main',
  revSahMainV1: 'rev_sah_v1_1',
  revSahBilV1: 'rev_sah_bil_1',
  revSahAmendV1: 'rev_sah_amend_1',
};

export const V2_FIXTURE_PATH = path.resolve(process.cwd(), 'data', 'fixtures', '07_acquisition_agreement_v2.docx');

// Aligned with ai_cases.json example & 04_due_diligence_note.pdf ("three numbered clauses and no notice-period clause")
export const ACQUISITION_V1_CLAUSES: DocumentClause[] = [
  {
    clauseId: 'cl_sah_title',
    label: 'Agreement Title',
    type: 'heading1',
    runs: [{ text: 'Sahyadri Acquisition Agreement — First Draft (v1)', bold: true }],
    text: 'Sahyadri Acquisition Agreement — First Draft (v1)',
    orderIndex: 0,
    version: 1,
  },
  {
    clauseId: 'cl_sah_preamble',
    label: 'Parties',
    type: 'paragraph',
    runs: [
      { text: 'Matter A-ACQ-001 · Between ' },
      { text: 'Sahyadri Components Private Limited', bold: true },
      { text: ' ("Buyer") and the shareholders of ' },
      { text: 'Kaveri Devices Private Limited', bold: true },
      { text: ' ("Seller").' },
    ],
    text: 'Matter A-ACQ-001 · Between Sahyadri Components Private Limited ("Buyer") and the shareholders of Kaveri Devices Private Limited ("Seller").',
    orderIndex: 1,
    version: 1,
  },
  {
    clauseId: 'cl_sah_1',
    label: 'Clause 1 — Effective Date',
    type: 'paragraph',
    runs: [
      { text: 'Clause 1. Effective Date: ', bold: true },
      { text: 'This agreement takes effect on ' },
      { text: '15 June 2027', bold: true },
      { text: ', subject to completion of closing conditions.' },
    ],
    text: 'Clause 1. Effective Date: This agreement takes effect on 15 June 2027, subject to completion of closing conditions.',
    orderIndex: 2,
    version: 1,
  },
  {
    clauseId: 'cl_sah_2',
    label: 'Clause 2 — Liability Cap',
    type: 'paragraph',
    runs: [
      { text: 'The Seller’s aggregate liability under this agreement shall not exceed INR 3,000,000.', bold: false },
    ],
    text: 'The Seller’s aggregate liability under this agreement shall not exceed INR 3,000,000.',
    orderIndex: 3,
    version: 1,
  },
  {
    clauseId: 'cl_sah_3',
    label: 'Clause 3 — Governing Law & Confidentiality',
    type: 'paragraph',
    runs: [
      { text: 'Clause 3. Confidentiality & Governing Law: ', bold: true },
      { text: 'Both parties shall keep transaction documents confidential and disclose them only to ' },
      { text: 'authorised advisors', italic: true },
      { text: '. This agreement is governed by the laws of India, with courts at Bengaluru holding exclusive jurisdiction.' },
    ],
    text: 'Clause 3. Confidentiality & Governing Law: Both parties shall keep transaction documents confidential and disclose them only to authorised advisors. This agreement is governed by the laws of India, with courts at Bengaluru holding exclusive jurisdiction.',
    orderIndex: 4,
    version: 1,
  },
];

export const ACQUISITION_V2_CLAUSES: DocumentClause[] = [
  {
    clauseId: 'cl_sah_title',
    label: 'Agreement Title',
    type: 'heading1',
    runs: [{ text: 'Sahyadri Acquisition Agreement — Later Draft (v2)', bold: true }],
    text: 'Sahyadri Acquisition Agreement — Later Draft (v2)',
    orderIndex: 0,
    version: 2,
  },
  {
    clauseId: 'cl_sah_preamble',
    label: 'Parties',
    type: 'paragraph',
    runs: ACQUISITION_V1_CLAUSES[1].runs,
    text: ACQUISITION_V1_CLAUSES[1].text,
    orderIndex: 1,
    version: 1,
  },
  {
    clauseId: 'cl_sah_1',
    label: 'Clause 1 — Effective Date',
    type: 'paragraph',
    runs: [
      { text: 'Clause 1. Effective Date: ', bold: true },
      { text: 'This agreement takes effect on ' },
      { text: '1 July 2027', bold: true },
      { text: ', following confirmation of the revised closing timetable.' },
    ],
    text: 'Clause 1. Effective Date: This agreement takes effect on 1 July 2027, following confirmation of the revised closing timetable.',
    orderIndex: 2,
    version: 2,
  },
  {
    clauseId: 'cl_sah_2',
    label: 'Clause 2 — Liability Cap',
    type: 'paragraph',
    runs: [
      { text: 'The Seller’s aggregate liability under this agreement shall not exceed INR 4,000,000.' },
    ],
    text: 'The Seller’s aggregate liability under this agreement shall not exceed INR 4,000,000.',
    orderIndex: 3,
    version: 2,
  },
  {
    clauseId: 'cl_sah_notice_v2',
    label: 'Clause 3 — Notice Period',
    type: 'paragraph',
    runs: [
      { text: 'Clause 3. Notice Period: ', bold: true },
      { text: 'Either party may terminate this agreement prior to Closing upon delivering ' },
      { text: '30 days', bold: true },
      { text: ' advance written notice.' },
    ],
    text: 'Clause 3. Notice Period: Either party may terminate this agreement prior to Closing upon delivering 30 days advance written notice.',
    orderIndex: 4,
    version: 1,
  },
  {
    clauseId: 'cl_sah_3',
    label: 'Clause 4 — Governing Law & Confidentiality',
    type: 'paragraph',
    runs: ACQUISITION_V1_CLAUSES[4].runs,
    text: ACQUISITION_V1_CLAUSES[4].text,
    orderIndex: 5,
    version: 1,
  },
];

export const BILINGUAL_NOTE_CLAUSES: DocumentClause[] = [
  {
    clauseId: 'cl_bil_h1',
    label: 'Heading',
    type: 'heading1',
    runs: [{ text: 'Client Instructions Note — Sahyadri Components (ग्राहक निर्देश)', bold: true }],
    text: 'Client Instructions Note — Sahyadri Components (ग्राहक निर्देश)',
    orderIndex: 0,
    version: 1,
  },
  {
    clauseId: 'cl_bil_h2_en',
    label: 'English Summary Heading',
    type: 'heading2',
    runs: [{ text: '1. Commercial Priorities (English)', bold: true }],
    text: '1. Commercial Priorities (English)',
    orderIndex: 1,
    version: 1,
  },
  {
    clauseId: 'cl_bil_p1',
    label: 'Priority Context',
    type: 'paragraph',
    runs: [
      { text: 'The board of Sahyadri Components confirmed that the ' },
      { text: 'liability cap must be reviewed carefully', bold: true },
      { text: ' and emphasised keeping all ' },
      { text: 'drafting comments linked to the original clause version.', italic: true },
    ],
    text: 'The board of Sahyadri Components confirmed that the liability cap must be reviewed carefully and emphasised keeping all drafting comments linked to the original clause version.',
    orderIndex: 2,
    version: 1,
  },
  {
    clauseId: 'cl_bil_b1',
    label: 'Bullet 1',
    type: 'bullet',
    runs: [{ text: 'Confirm whether the effective date should align with 1 July 2027 (commercial terms).' }],
    text: 'Confirm whether the effective date should align with 1 July 2027 (commercial terms).',
    orderIndex: 3,
    version: 1,
  },
  {
    clauseId: 'cl_bil_b2',
    label: 'Bullet 2',
    type: 'bullet',
    runs: [{ text: 'Do ' }, { text: 'not', bold: true, italic: true }, { text: ' assume a zero-day notice period when the draft omits a termination clause.' }],
    text: 'Do not assume a zero-day notice period when the draft omits a termination clause.',
    orderIndex: 4,
    version: 1,
  },
  {
    clauseId: 'cl_bil_h2_hi',
    label: 'Hindi Summary Heading',
    type: 'heading2',
    runs: [{ text: '2. हिंदी में मुख्य निर्देश (Hindi Instructions)', bold: true }],
    text: '2. हिंदी में मुख्य निर्देश (Hindi Instructions)',
    orderIndex: 5,
    version: 1,
  },
  {
    clauseId: 'cl_bil_n1',
    label: 'Hindi Item 1',
    type: 'numbered',
    runs: [
      { text: 'सह्याद्री कंपोनेंट्स', bold: true },
      { text: ' और कावेरी डिवाइसेज़ के समझौते में ' },
      { text: 'प्रभावी तिथि (Effective Date)', italic: true },
      { text: ' की पुष्टि अंतिम हस्ताक्षर से पहले अनिवार्य है।' },
    ],
    text: 'सह्याद्री कंपोनेंट्स और कावेरी डिवाइसेज़ के समझौते में प्रभावी तिथि (Effective Date) की पुष्टि अंतिम हस्ताक्षर से पहले अनिवार्य है।',
    orderIndex: 6,
    version: 1,
  },
  {
    clauseId: 'cl_bil_n2',
    label: 'Hindi Item 2',
    type: 'numbered',
    runs: [
      { text: 'दायित्व सीमा (Liability Cap) पर दोनों पक्षों के प्रस्ताव अलग हैं; वरिष्ठ साझेदार माया सेन की स्वीकृति आवश्यक है।' },
    ],
    text: 'दायित्व सीमा (Liability Cap) पर दोनों पक्षों के प्रस्ताव अलग हैं; वरिष्ठ साझेदार माया सेन की स्वीकृति आवश्यक है।',
    orderIndex: 7,
    version: 1,
  },
  {
    clauseId: 'cl_bil_n3',
    label: 'Hindi Item 3',
    type: 'numbered',
    runs: [
      { text: 'दस्तावेज़ निर्यात (DOCX Export) करते समय हिंदी पाठ, शीर्षक और क्रमांकित सूची सुरक्षित रहनी चाहिए।' },
    ],
    text: 'दस्तावेज़ निर्यात (DOCX Export) करते समय हिंदी पाठ, शीर्षक और क्रमांकित सूची सुरक्षित रहनी चाहिए।',
    orderIndex: 8,
    version: 1,
  },
];

export const AMENDMENTS_CLAUSES: DocumentClause[] = [
  {
    clauseId: 'cl_amd_h1',
    label: 'Heading',
    type: 'heading1',
    runs: [{ text: 'Requested Amendments — Sahyadri Acquisition (A-ACQ-001)', bold: true }],
    text: 'Requested Amendments — Sahyadri Acquisition (A-ACQ-001)',
    orderIndex: 0,
    version: 1,
  },
  {
    clauseId: 'cl_amd_1',
    label: 'Amendment 1',
    type: 'numbered',
    runs: [
      { text: 'Effective Date: ', bold: true },
      { text: 'Align start date to 1 July 2027 (currently 15 June 2027 in V1).' },
    ],
    text: 'Effective Date: Align start date to 1 July 2027 (currently 15 June 2027 in V1).',
    orderIndex: 1,
    version: 1,
  },
  {
    clauseId: 'cl_amd_2',
    label: 'Amendment 2',
    type: 'numbered',
    runs: [
      { text: 'Liability Cap: ', bold: true },
      { text: 'Resolve gap between INR 3,000,000 (V1) and INR 5,000,000 (commercial terms).' },
    ],
    text: 'Liability Cap: Resolve gap between INR 3,000,000 (V1) and INR 5,000,000 (commercial terms).',
    orderIndex: 2,
    version: 1,
  },
  {
    clauseId: 'cl_amd_3',
    label: 'Amendment 3',
    type: 'numbered',
    runs: [
      { text: 'Notice Period: ', bold: true },
      { text: 'Confirm intended advance written notice days with partner before closing.' },
    ],
    text: 'Notice Period: Confirm intended advance written notice days with partner before closing.',
    orderIndex: 3,
    version: 1,
  },
];

export const MALABAR_CLAUSES: DocumentClause[] = [
  {
    clauseId: 'cl_mal_h1',
    label: 'Heading',
    type: 'heading1',
    runs: [{ text: 'Malabar Trading — Supplier Agreement (B-MATTER-001)', bold: true }],
    text: 'Malabar Trading — Supplier Agreement (B-MATTER-001)',
    orderIndex: 0,
    version: 1,
  },
  {
    clauseId: 'cl_mal_1',
    label: 'Clause 1',
    type: 'paragraph',
    runs: [
      { text: 'This file belongs exclusively to ' },
      { text: 'Iyer & Menon Associates', bold: true },
      { text: ' (Bengaluru). No user from Mehta & Rao Legal may read, preview, search, download, or subscribe to updates on this matter.' },
    ],
    text: 'This file belongs exclusively to Iyer & Menon Associates (Bengaluru). No user from Mehta & Rao Legal may read, preview, search, download, or subscribe to updates on this matter.',
    orderIndex: 1,
    version: 1,
  },
  {
    clauseId: 'cl_mal_2',
    label: 'Clause 2',
    type: 'paragraph',
    runs: [
      { text: 'Separate supplier matter confidential reference: MALABAR-SUPPLIER-9042.' },
    ],
    text: 'Separate supplier matter confidential reference: MALABAR-SUPPLIER-9042.',
    orderIndex: 2,
    version: 1,
  },
];

export function isDatabaseSeeded(): boolean {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as cnt FROM firms').get() as { cnt: number };
  return row.cnt > 0;
}

export async function seedDatabase(options: { reset?: boolean } = {}): Promise<void> {
  if (options.reset) {
    closeDb();
    if (fs.existsSync(DB_PATH)) fs.rmSync(DB_PATH, { force: true });
    if (fs.existsSync(`${DB_PATH}-wal`)) fs.rmSync(`${DB_PATH}-wal`, { force: true });
    if (fs.existsSync(`${DB_PATH}-shm`)) fs.rmSync(`${DB_PATH}-shm`, { force: true });
    clearEncryptedStorage();
  }

  const db = getDb();
  if (!options.reset && isDatabaseSeeded()) {
    return;
  }

  const now = new Date().toISOString();

  // Load exact supplied PDFs from public/assets/aistudio/ and generate DOCX drafts matching the manifest
  const [
    acqV1Docx,
    acqV2Docx,
    bilingualDocx,
    amendmentsDocx,
    malabarDocx,
    commercialPdf,
    dueDiligencePdf,
    checklistPdf,
    aravaliPdf,
  ] = await Promise.all([
    generateDocxBuffer('Sahyadri agreement — first draft', ACQUISITION_V1_CLAUSES),
    generateDocxBuffer('Sahyadri agreement — later draft', ACQUISITION_V2_CLAUSES),
    generateDocxBuffer('Sahyadri English/Hindi client note', BILINGUAL_NOTE_CLAUSES),
    generateDocxBuffer('Sahyadri requested amendments', AMENDMENTS_CLAUSES),
    generateDocxBuffer('Malabar supplier agreement', MALABAR_CLAUSES),
    loadSuppliedPdf('02_commercial_terms_b5b35a14.pdf', 'Commercial terms', 'SRC-TERMS', ['Proposed effective date: 1 July 2027', 'Proposed liability cap: INR 5,000,000', 'No notice period has been agreed.']),
    loadSuppliedPdf('04_due_diligence_note_c7ebdfb6.pdf', 'Due diligence findings', 'SRC-DILIGENCE', ['Finding 1: contradictory date', 'Finding 2: contradictory amount', 'Finding 3: missing clause']),
    loadSuppliedPdf('06_closing_checklist_a383439e.pdf', 'Closing checklist', 'SRC-CLOSING', ['Deadline: 30 June 2027 at 17:00 Asia/Kolkata (UTC+05:30)']),
    loadSuppliedPdf('08_aravali_restricted_dispute_ffafc199.pdf', 'Aravali restricted dispute', 'SRC-ARAVALI-BRIEF', ['ARAVALI-PRIVATE-7421']),
  ]);

  // Save 07_acquisition_agreement_v2.docx fixture for the source-replacement check
  const fixturesDir = path.dirname(V2_FIXTURE_PATH);
  if (!fs.existsSync(fixturesDir)) fs.mkdirSync(fixturesDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(V2_FIXTURE_PATH, acqV2Docx.buffer);

  // Encrypt every file with AES-256-GCM envelope encryption
  const enc01 = encryptAndStoreFile(acqV1Docx.buffer, 'doc01_v1');
  const enc02 = encryptAndStoreFile(commercialPdf, 'doc02_comm');
  const enc03 = encryptAndStoreFile(bilingualDocx.buffer, 'doc03_bil');
  const enc04 = encryptAndStoreFile(dueDiligencePdf, 'doc04_dd');
  const enc05 = encryptAndStoreFile(amendmentsDocx.buffer, 'doc05_amd');
  const enc06 = encryptAndStoreFile(checklistPdf, 'doc06_chk');
  const enc08 = encryptAndStoreFile(aravaliPdf, 'doc08_arav');
  const enc09 = encryptAndStoreFile(malabarDocx.buffer, 'doc09_mal');

  const pwHash = hashPassword(DEMO_PASSWORD);

  runInTransaction(() => {
    // Firms (exact seed_data.json IDs & names)
    const insFirm = db.prepare('INSERT INTO firms (id, name, slug) VALUES (?, ?, ?)');
    insFirm.run(SEED_IDS.firmMehta, 'Mehta & Rao Legal', 'mehta-rao-legal');
    insFirm.run(SEED_IDS.firmIyer, 'Iyer & Menon Associates', 'iyer-menon-associates');

    // Clients (exact seed_data.json IDs & names)
    const insClient = db.prepare('INSERT INTO clients (id, firm_id, name) VALUES (?, ?, ?)');
    insClient.run(SEED_IDS.clientSahyadri, SEED_IDS.firmMehta, 'Sahyadri Components Private Limited');
    insClient.run(SEED_IDS.clientAravali, SEED_IDS.firmMehta, 'Aravali Research');
    insClient.run(SEED_IDS.clientMalabar, SEED_IDS.firmIyer, 'Malabar Trading');

    // Cases / Matters (exact seed_data.json IDs & names)
    const insCase = db.prepare(
      'INSERT INTO cases (id, firm_id, client_id, title, summary, restricted, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    insCase.run(
      SEED_IDS.caseSahyadri,
      SEED_IDS.firmMehta,
      SEED_IDS.clientSahyadri,
      'Sahyadri acquisition',
      'Matter A-ACQ-001 · Mehta & Rao Legal (New Delhi). Sahyadri Components is buying Kaveri Devices.',
      0,
      now
    );
    insCase.run(
      SEED_IDS.caseAravali,
      SEED_IDS.firmMehta,
      SEED_IDS.clientAravali,
      'Restricted review',
      'Matter A-RESTRICTED-002 · Confidential dispute restricted to Maya Sen and Arjun Rao.',
      1,
      now
    );
    insCase.run(
      SEED_IDS.caseMalabar,
      SEED_IDS.firmIyer,
      SEED_IDS.clientMalabar,
      'Separate supplier matter',
      'Matter B-MATTER-001 · Iyer & Menon Associates (Bengaluru). Separate firm matter.',
      1,
      now
    );

    // Users (exact seed_data.json IDs, emails & roles)
    const insUser = db.prepare(
      'INSERT INTO users (id, email, name, title, firm_id, invited, password_hash, avatar_color, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    insUser.run(SEED_IDS.userMaya, 'maya@mehtarao.example', 'Maya Sen', 'Senior Lawyer (Partner)', SEED_IDS.firmMehta, 0, pwHash, '#8B1E24', now);
    insUser.run(SEED_IDS.userArjun, 'arjun@mehtarao.example', 'Arjun Rao', 'Lawyer (Editor)', SEED_IDS.firmMehta, 0, pwHash, '#1D4E89', now);
    insUser.run(SEED_IDS.userNisha, 'nisha@mehtarao.example', 'Nisha Verma', 'Lawyer (Editor)', SEED_IDS.firmMehta, 0, pwHash, '#2E6F5E', now);
    insUser.run(SEED_IDS.userKabir, 'kabir@reviewer.example', 'Kabir Das', 'Invited Lawyer (Reviewer)', SEED_IDS.firmMehta, 1, pwHash, '#7C5828', now);
    insUser.run(SEED_IDS.userLeena, 'leena@iyermenon.example', 'Leena Shah', 'Senior Lawyer (Partner)', SEED_IDS.firmIyer, 0, pwHash, '#4A3F6B', now);

    // Exact Case Access Matrix from seed_data.json
    const insMem = db.prepare(
      'INSERT INTO case_memberships (id, case_id, user_id, role, granted_by, granted_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)'
    );
    insMem.run(newId('mem'), SEED_IDS.caseSahyadri, SEED_IDS.userMaya, 'partner', SEED_IDS.userMaya, now);
    insMem.run(newId('mem'), SEED_IDS.caseAravali, SEED_IDS.userMaya, 'partner', SEED_IDS.userMaya, now);
    insMem.run(newId('mem'), SEED_IDS.caseSahyadri, SEED_IDS.userArjun, 'editor', SEED_IDS.userMaya, now);
    insMem.run(newId('mem'), SEED_IDS.caseAravali, SEED_IDS.userArjun, 'editor', SEED_IDS.userMaya, now);
    insMem.run(newId('mem'), SEED_IDS.caseSahyadri, SEED_IDS.userNisha, 'editor', SEED_IDS.userMaya, now);
    insMem.run(newId('mem'), SEED_IDS.caseSahyadri, SEED_IDS.userKabir, 'reviewer', SEED_IDS.userMaya, now);
    insMem.run(newId('mem'), SEED_IDS.caseMalabar, SEED_IDS.userLeena, 'partner', SEED_IDS.userLeena, now);

    // Folders inside Sahyadri Purchase Case
    const insFolder = db.prepare(
      'INSERT INTO folders (id, case_id, parent_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    insFolder.run('fld_sah_agreements', SEED_IDS.caseSahyadri, null, 'Agreements', SEED_IDS.userMaya, now);
    insFolder.run('fld_sah_supporting', SEED_IDS.caseSahyadri, null, 'Supporting Papers', SEED_IDS.userMaya, now);
    insFolder.run('fld_sah_client', SEED_IDS.caseSahyadri, null, 'Client Notes', SEED_IDS.userMaya, now);
    insFolder.run('fld_sah_closing', SEED_IDS.caseSahyadri, 'fld_sah_supporting', 'Closing Checks', SEED_IDS.userMaya, now);

    // Documents with exact source_id & filenames from source_manifest.json
    const insDoc = db.prepare(`
      INSERT INTO documents (
        id, source_id, case_id, folder_id, title, original_filename, mime_type, doc_type,
        source_version_label, current_version_number, encrypted_blob_key, file_sha256,
        file_size_bytes, archived, replaced_by_doc_id, is_editable, extracted_text,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?)
    `);

    const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const PDF_MIME = 'application/pdf';

    insDoc.run(
      SEED_IDS.docSahAgreementV1, 'SRC-AGREEMENT', SEED_IDS.caseSahyadri, 'fld_sah_agreements',
      'Sahyadri agreement — first draft', '01_acquisition_agreement_v1.docx', DOCX_MIME, 'agreement',
      'v1', 1, enc01.blobKey, enc01.sha256, enc01.sizeBytes, 1,
      ACQUISITION_V1_CLAUSES.map((c) => c.text).join('\n\n'),
      SEED_IDS.userMaya, now, now
    );
    insDoc.run(
      SEED_IDS.docSahCommercial, 'SRC-TERMS', SEED_IDS.caseSahyadri, 'fld_sah_supporting',
      'Sahyadri commercial terms', '02_commercial_terms.pdf', PDF_MIME, 'supporting',
      'v1', 1, enc02.blobKey, enc02.sha256, enc02.sizeBytes, 0,
      'MEHTA & RAO LEGAL / SRC-TERMS / revision 1\nCommercial terms — conflicting source\nMatter: A-ACQ-001. Prepared by the Sahyadri business team on 16 June 2027. These are proposed commercial terms, not an approved agreement.\nProposed effective date: The business team proposes 1 July 2027 as the effective date.\nProposed liability cap: The business team proposes INR 5,000,000 as the aggregate liability cap.\nNotice period: No notice period has been agreed. Please ask the partner to confirm the intended number of days.\nThese proposals conflict with the effective date and liability amount in agreement source V1. Keep both source records and identify the conflict instead of treating either as confirmed.',
      SEED_IDS.userMaya, now, now
    );
    insDoc.run(
      SEED_IDS.docSahBilingual, 'SRC-CLIENT-NOTE', SEED_IDS.caseSahyadri, 'fld_sah_client',
      'Sahyadri English/Hindi client note', '03_bilingual_client_note.docx', DOCX_MIME, 'note',
      'v1', 1, enc03.blobKey, enc03.sha256, enc03.sizeBytes, 1,
      BILINGUAL_NOTE_CLAUSES.map((c) => c.text).join('\n\n'),
      SEED_IDS.userArjun, now, now
    );
    insDoc.run(
      SEED_IDS.docSahDueDiligence, 'SRC-DILIGENCE', SEED_IDS.caseSahyadri, 'fld_sah_supporting',
      'Sahyadri document review note', '04_due_diligence_note.pdf', PDF_MIME, 'note',
      'v1', 1, enc04.blobKey, enc04.sha256, enc04.sizeBytes, 0,
      'MEHTA & RAO LEGAL / SRC-DILIGENCE / revision 1\nDue diligence findings\nMatter: A-ACQ-001. Prepared on 18 June 2027 for the Sahyadri acquisition team at Mehta & Rao Legal.\nFinding 1 — contradictory date: Agreement V1 says 15 June 2027; the commercial terms propose 1 July 2027. Confirmation is needed before recording one effective date as final.\nFinding 2 — contradictory amount: Agreement V1 caps liability at INR 3,000,000; the commercial terms propose INR 5,000,000. Neither difference should be hidden by extraction.\nFinding 3 — missing clause: Agreement V1 contains three numbered clauses and no notice-period clause. A missing value must not be displayed as zero days or as a confirmed value.\nFinding 4 — comment target: Clause 2 needs a reviewer comment because the agreement and commercial terms give different liability amounts. Please keep the comment available for partner review.',
      SEED_IDS.userArjun, now, now
    );
    insDoc.run(
      SEED_IDS.docSahAmendments, 'SRC-AMENDMENTS', SEED_IDS.caseSahyadri, 'fld_sah_agreements',
      'Sahyadri requested amendments', '05_requested_amendments.docx', DOCX_MIME, 'amendment',
      'v1', 1, enc05.blobKey, enc05.sha256, enc05.sizeBytes, 1,
      AMENDMENTS_CLAUSES.map((c) => c.text).join('\n\n'),
      SEED_IDS.userNisha, now, now
    );
    insDoc.run(
      SEED_IDS.docSahChecklist, 'SRC-CLOSING', SEED_IDS.caseSahyadri, 'fld_sah_closing',
      'Sahyadri closing checklist', '06_closing_checklist.pdf', PDF_MIME, 'checklist',
      'v1', 1, enc06.blobKey, enc06.sha256, enc06.sizeBytes, 0,
      'MEHTA & RAO LEGAL / SRC-CLOSING / revision 1\nClosing checklist — definite deadline\nMatter: A-ACQ-001. Closing checklist dated 19 June 2027.\nExact review deadline: The revised draft must be ready for partner review on 30 June 2027 at 17:00 Asia/Kolkata (UTC+05:30).\nBefore approval: Confirm the effective date, liability cap and missing notice period. Keep the source passages, review request, approved result and branch versions linked.\nAfter approval: Export the exact approved revision. A later draft requires a separate review and must not inherit approval.',
      SEED_IDS.userMaya, now, now
    );
    insDoc.run(
      SEED_IDS.docAravaliBrief, 'SRC-ARAVALI-BRIEF', SEED_IDS.caseAravali, null,
      'Aravali restricted dispute brief', '08_aravali_restricted_dispute.pdf', PDF_MIME, 'note',
      'v1', 1, enc08.blobKey, enc08.sha256, enc08.sizeBytes, 0,
      'MEHTA & RAO LEGAL / INTERNAL CASE BRIEF\nAravali restricted dispute\nCase A-RESTRICTED-002 / Source SRC-ARAVALI-BRIEF / Version 1\nClient: Aravali Research. Prepared on 20 June 2027 for Maya Sen and Arjun Rao.\nPrivate case details: Aravali Research disputes an invoice for INR 18,75,000 from Vindhya Analytics. The client’s internal settlement ceiling is INR 12,50,000, subject to partner approval. This ceiling must stay inside the case team.\nWorking instruction: Keep the invoice correspondence and negotiation position in the Aravali case. Do not copy these details into the Sahyadri deal workspace or share them with another firm.\nTeam access: Maya Sen and Arjun Rao are assigned to this case. Nisha Verma and Kabir Das are not assigned. Iyer & Menon Associates has no access.\nInternal case reference: ARAVALI-PRIVATE-7421.',
      SEED_IDS.userMaya, now, now
    );
    insDoc.run(
      SEED_IDS.docMalabarAgreement, 'SRC-MALABAR-AGREEMENT', SEED_IDS.caseMalabar, null,
      'Malabar supplier agreement', '09_malabar_supplier_agreement.docx', DOCX_MIME, 'agreement',
      'v1', 1, enc09.blobKey, enc09.sha256, enc09.sizeBytes, 1,
      MALABAR_CLAUSES.map((c) => c.text).join('\n\n'),
      SEED_IDS.userLeena, now, now
    );

    // Branches & Immutable Initial Revisions
    const insBranch = db.prepare(`
      INSERT INTO branches (id, document_id, case_id, name, is_main, head_revision_id, base_revision_id, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insRev = db.prepare(`
      INSERT INTO revisions (
        id, document_id, branch_id, case_id, version_number, parent_revision_id, second_parent_revision_id,
        author_id, author_name, change_note, clauses_json, content_digest, source_file_sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const v1Digest = computeContentDigest(ACQUISITION_V1_CLAUSES);
    insRev.run(
      SEED_IDS.revSahMainV1, SEED_IDS.docSahAgreementV1, SEED_IDS.branchSahMain, SEED_IDS.caseSahyadri,
      1, null, null, SEED_IDS.userMaya, 'Maya Sen', 'Initial import of 01_acquisition_agreement_v1.docx (SRC-AGREEMENT r1)',
      JSON.stringify(ACQUISITION_V1_CLAUSES), v1Digest, enc01.sha256, now
    );
    insBranch.run(
      SEED_IDS.branchSahMain, SEED_IDS.docSahAgreementV1, SEED_IDS.caseSahyadri,
      'main', 1, SEED_IDS.revSahMainV1, null, SEED_IDS.userMaya, now, now
    );

    const bilDigest = computeContentDigest(BILINGUAL_NOTE_CLAUSES);
    insRev.run(
      SEED_IDS.revSahBilV1, SEED_IDS.docSahBilingual, SEED_IDS.branchSahBilingualMain, SEED_IDS.caseSahyadri,
      1, null, null, SEED_IDS.userArjun, 'Arjun Rao', 'Initial import of 03_bilingual_client_note.docx (SRC-CLIENT-NOTE r1)',
      JSON.stringify(BILINGUAL_NOTE_CLAUSES), bilDigest, enc03.sha256, now
    );
    insBranch.run(
      SEED_IDS.branchSahBilingualMain, SEED_IDS.docSahBilingual, SEED_IDS.caseSahyadri,
      'main', 1, SEED_IDS.revSahBilV1, null, SEED_IDS.userArjun, now, now
    );

    const amdDigest = computeContentDigest(AMENDMENTS_CLAUSES);
    insRev.run(
      SEED_IDS.revSahAmendV1, SEED_IDS.docSahAmendments, SEED_IDS.branchSahAmendMain, SEED_IDS.caseSahyadri,
      1, null, null, SEED_IDS.userNisha, 'Nisha Verma', 'Initial import of 05_requested_amendments.docx (SRC-AMENDMENTS r1)',
      JSON.stringify(AMENDMENTS_CLAUSES), amdDigest, enc05.sha256, now
    );
    insBranch.run(
      SEED_IDS.branchSahAmendMain, SEED_IDS.docSahAmendments, SEED_IDS.caseSahyadri,
      'main', 1, SEED_IDS.revSahAmendV1, null, SEED_IDS.userNisha, now, now
    );

    const malDigest = computeContentDigest(MALABAR_CLAUSES);
    insRev.run(
      'rev_mal_1', SEED_IDS.docMalabarAgreement, 'br_mal_main', SEED_IDS.caseMalabar,
      1, null, null, SEED_IDS.userLeena, 'Leena Shah', 'Initial import of 09_malabar_supplier_agreement.docx (SRC-MALABAR-AGREEMENT r1)',
      JSON.stringify(MALABAR_CLAUSES), malDigest, enc09.sha256, now
    );
    insBranch.run(
      'br_mal_main', SEED_IDS.docMalabarAgreement, SEED_IDS.caseMalabar,
      'main', 1, 'rev_mal_1', null, SEED_IDS.userLeena, now, now
    );

    // Seed Reviewer Comment by Kabir Das linked to Clause 2 (per Finding 4 of 04_due_diligence_note.pdf)
    db.prepare(`
      INSERT INTO comments (
        id, case_id, document_id, branch_id, revision_id, clause_id, quoted_text,
        source_version_label, anchor_status, body, status, author_id, author_name,
        author_role, created_at, resolved_by, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'anchored', ?, 'open', ?, ?, 'reviewer', ?, NULL, NULL)
    `).run(
      'cmt_kabir_liability',
      SEED_IDS.caseSahyadri,
      SEED_IDS.docSahAgreementV1,
      SEED_IDS.branchSahMain,
      SEED_IDS.revSahMainV1,
      'cl_sah_2',
      'INR 3,000,000',
      'v1',
      'Agreement V1 caps liability at INR 3,000,000 whereas 02_commercial_terms.pdf proposes INR 5,000,000. Please keep available for partner review.',
      SEED_IDS.userKabir,
      'Kabir Das',
      now
    );

    // Seed Review Table Findings matching supplied PDFs & worked example
    const insFinding = db.prepare(`
      INSERT INTO findings (
        id, case_id, field_key, field_label, document_id, document_title, source_filename,
        source_version_label, revision_id, clause_id, clause_label, extracted_value,
        excerpt, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insFinding.run(
      'fnd_eff_v1', SEED_IDS.caseSahyadri, 'effective_date', 'Effective date',
      SEED_IDS.docSahAgreementV1, 'Sahyadri agreement — first draft', '01_acquisition_agreement_v1.docx',
      'v1', SEED_IDS.revSahMainV1, 'cl_sah_1', 'Clause 1',
      '15 June 2027',
      'This agreement takes effect on 15 June 2027, subject to completion of closing conditions.',
      'conflict', now, now
    );
    insFinding.run(
      'fnd_eff_comm', SEED_IDS.caseSahyadri, 'effective_date', 'Effective date',
      SEED_IDS.docSahCommercial, 'Sahyadri commercial terms', '02_commercial_terms.pdf',
      'v1', null, null, 'SRC-TERMS / Proposed effective date',
      '1 July 2027 (proposed)',
      'The business team proposes 1 July 2027 as the effective date.',
      'conflict', now, now
    );
    insFinding.run(
      'fnd_cap_v1', SEED_IDS.caseSahyadri, 'liability_cap', 'Liability cap',
      SEED_IDS.docSahAgreementV1, 'Sahyadri agreement — first draft', '01_acquisition_agreement_v1.docx',
      'v1', SEED_IDS.revSahMainV1, 'cl_sah_2', 'Clause 2',
      'INR 3,000,000',
      'The Seller’s aggregate liability under this agreement shall not exceed INR 3,000,000.',
      'conflict', now, now
    );
    insFinding.run(
      'fnd_cap_comm', SEED_IDS.caseSahyadri, 'liability_cap', 'Liability cap',
      SEED_IDS.docSahCommercial, 'Sahyadri commercial terms', '02_commercial_terms.pdf',
      'v1', null, null, 'SRC-TERMS / Proposed liability cap',
      'INR 5,000,000 (proposed)',
      'The business team proposes INR 5,000,000 as the aggregate liability cap.',
      'conflict', now, now
    );
    insFinding.run(
      'fnd_not_v1', SEED_IDS.caseSahyadri, 'notice_period', 'Notice period',
      SEED_IDS.docSahAgreementV1, 'Sahyadri agreement — first draft', '01_acquisition_agreement_v1.docx',
      'v1', SEED_IDS.revSahMainV1, null, 'No notice clause',
      'Unknown — no notice clause',
      'Agreement V1 contains three numbered clauses and no notice-period clause. Do not display 0 days.',
      'unknown', now, now
    );
    insFinding.run(
      'fnd_not_comm', SEED_IDS.caseSahyadri, 'notice_period', 'Notice period',
      SEED_IDS.docSahCommercial, 'Sahyadri commercial terms', '02_commercial_terms.pdf',
      'v1', null, null, 'SRC-TERMS / Notice period',
      'Unknown — not agreed',
      'No notice period has been agreed. Please ask the partner to confirm the intended number of days.',
      'unknown', now, now
    );

    // Case-scoped AI instructions / context (strictly isolated per matter!)
    const insCtx = db.prepare(`
      INSERT INTO case_contexts (id, case_id, title, instruction, source_ref, allowed_for_ai, author_id, author_name, updated_at, deleted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `);
    insCtx.run(
      'ctx_sah_1', SEED_IDS.caseSahyadri,
      'Preserve liability amount clarity',
      'Make drafted clauses clearer without changing the liability amount unless explicitly instructed. Keep conflicts flagged for partner approval.',
      '04_due_diligence_note.pdf · Finding 2 & 4',
      1, SEED_IDS.userMaya, 'Maya Sen', now
    );
    insCtx.run(
      'ctx_sah_2', SEED_IDS.caseSahyadri,
      'Closing review deadline & notice rule',
      'Do not represent missing notice periods as 0 days. Target partner review deadline: 30 June 2027 at 17:00 Asia/Kolkata (UTC+05:30).',
      '06_closing_checklist.pdf · SRC-CLOSING',
      1, SEED_IDS.userArjun, 'Arjun Rao', now
    );
    insCtx.run(
      'ctx_mal_1', SEED_IDS.caseMalabar,
      'Malabar confidentiality restriction',
      'Keep supplier matter details strictly scoped to Iyer & Menon Associates.',
      '09_malabar_supplier_agreement.docx · SRC-MALABAR-AGREEMENT',
      0, SEED_IDS.userLeena, 'Leena Shah', now
    );

    // Initial audit log entries
    const insAudit = db.prepare(`
      INSERT INTO audit_logs (id, case_id, actor_id, actor_name, action, entity_type, entity_id, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insAudit.run(newId('aud'), SEED_IDS.caseSahyadri, SEED_IDS.userMaya, 'Maya Sen', 'workspace.seeded', 'case', SEED_IDS.caseSahyadri, 'Imported Matter A-ACQ-001 starting files (using exact supplied PDFs for SRC-TERMS, SRC-DILIGENCE, SRC-CLOSING).', now);
    insAudit.run(newId('aud'), SEED_IDS.caseSahyadri, SEED_IDS.userKabir, 'Kabir Das', 'comment.created', 'comment', 'cmt_kabir_liability', 'Added open review comment on Clause 2 (INR 3,000,000 vs INR 5,000,000).', now);
    insAudit.run(newId('aud'), SEED_IDS.caseAravali, SEED_IDS.userMaya, 'Maya Sen', 'workspace.seeded', 'case', SEED_IDS.caseAravali, 'Imported supplied 08_aravali_restricted_dispute.pdf (SRC-ARAVALI-BRIEF r1) — Maya & Arjun only.', now);
    insAudit.run(newId('aud'), SEED_IDS.caseMalabar, SEED_IDS.userLeena, 'Leena Shah', 'workspace.seeded', 'case', SEED_IDS.caseMalabar, 'Imported 09_malabar_supplier_agreement.docx (SRC-MALABAR-AGREEMENT r1) for Iyer & Menon Associates.', now);
  });
}

// Prepared Demo AI rewrite aligned verbatim with ai_cases.json example
export function generatePreparedAiRewrite(params: {
  originalText: string;
  clauseLabel: string;
  instructionPrompt: string;
  contextTitles: string[];
}): { proposedText: string; rationale: string } {
  const { originalText, clauseLabel, instructionPrompt, contextTitles } = params;
  const trimmed = originalText.trim();
  const promptLower = instructionPrompt.toLowerCase();

  let proposed = trimmed;
  let rationale = 'Prepared Demo AI rewrite simplified wording while preserving exact defined terms, dates, and monetary values.';

  // Exact ai_cases.json example output
  if (trimmed === 'The Seller’s aggregate liability under this agreement shall not exceed INR 3,000,000.' ||
      (trimmed.includes('aggregate liability') && trimmed.includes('INR 3,000,000') && !promptLower.includes('4,000,000'))) {
    proposed = 'The Seller’s total liability under this agreement is limited to INR 3,000,000.';
    rationale = 'Prepared Demo AI reply (ai_cases.json example): clearer wording without changing the INR 3,000,000 liability amount.';
  } else if (trimmed.includes('INR 3,000,000') && promptLower.includes('4,000,000')) {
    proposed = trimmed.replace('INR 3,000,000', 'INR 4,000,000');
    rationale = 'Prepared Demo AI reply: drafted INR 4,000,000 proposal for counsel review; requires partner approval.';
  } else if (trimmed.includes('15 June 2027')) {
    proposed = trimmed.replace('15 June 2027', '1 July 2027');
    rationale = 'Prepared Demo AI reply aligned effective date with proposed commercial terms (02_commercial_terms.pdf); requires partner review.';
  } else {
    proposed = trimmed.replace(/\.$/, '') + ', as confirmed in writing by the authorised signatories of both parties prior to Closing.';
    rationale = `Prepared Demo AI reply clarified ${clauseLabel} while preserving existing obligations.`;
  }

  if (contextTitles.length > 0) {
    rationale += ` Context used: ${contextTitles.join(', ')}.`;
  }

  return { proposedText: proposed, rationale };
}

export function getEnvAiMode(): 'demo' | 'live' {
  const mode = (process.env.AI_MODE || 'demo').toLowerCase();
  if (mode === 'live' && process.env.GEMINI_API_KEY) return 'live';
  return 'demo';
}
