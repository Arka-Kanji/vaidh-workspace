/**
 * Automated end-to-end verification suite for Vaidh Workspace.
 * Uses exact seed_data.json IDs/emails, supplied PDF contents, and ai_cases.json scenarios.
 * Run against a running server: npm run test:verify
 */
import assert from 'node:assert/strict';
import { importDocxBuffer, generateDocxBuffer } from '../server/docxPdf.ts';
import { BILINGUAL_NOTE_CLAUSES } from '../server/seedData.ts';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const PW = process.env.DEMO_SEED_PASSWORD || 'Demo@2026!';

async function req(
  path: string,
  options: RequestInit & { token?: string } = {}
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers = new Headers(options.headers || {});
  if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
  if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${BASE}${path}`, { ...options, headers });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? ((await res.json()) as Record<string, unknown>) : {};
  return { status: res.status, data };
}

async function login(email: string): Promise<{ token: string; user: { id: string; name: string } }> {
  const r = await req('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password: PW }),
  });
  assert.equal(r.status, 200, `Login failed for ${email}: ${JSON.stringify(r.data)}`);
  return r.data as { token: string; user: { id: string; name: string } };
}

async function run() {
  console.log(`Running Vaidh Workspace verification against ${BASE}...`);

  let maya = await login('maya@mehtarao.example');
  await req('/api/demo/reset', { method: 'POST', token: maya.token });
  maya = await login('maya@mehtarao.example');
  const arjun = await login('arjun@mehtarao.example');
  const nisha = await login('nisha@mehtarao.example');
  const kabir = await login('kabir@reviewer.example');
  const leena = await login('leena@iyermenon.example');

  // --- TASK 01: Firm & Case Isolation + Exact Supplied PDF SHA-256 check ---
  const aravaliPreview = await req('/api/documents/doc_08_aravali_brief/preview', { token: maya.token });
  assert.equal(aravaliPreview.status, 200, 'Maya must read Aravali');
  assert.equal(
    aravaliPreview.data.fileSha256,
    'ffafc19981cac0aadb34e34eb4583aa10adafe0ff05a467e33a5cb3ffdbf9bcb',
    'Stored encrypted Aravali PDF must match exact supplied SHA-256'
  );
  const aravaliSearchMaya = await req('/api/cases/A-RESTRICTED-002/search?q=ARAVALI-PRIVATE-7421', { token: maya.token });
  assert.equal(aravaliSearchMaya.status, 200);
  assert.equal((aravaliSearchMaya.data.results as unknown[]).length, 1, 'Maya search must find ARAVALI-PRIVATE-7421');

  assert.equal((await req('/api/documents/doc_09_malabar_agreement/preview', { token: leena.token })).status, 200, 'Leena must read Malabar');

  for (const [who, tok] of [['Nisha', nisha.token], ['Kabir', kabir.token], ['Leena', leena.token]] as const) {
    assert.equal((await req('/api/documents/doc_08_aravali_brief/preview', { token: tok })).status, 403, `${who} must NOT read Aravali doc`);
    assert.equal((await req('/api/cases/A-RESTRICTED-002/search?q=ARAVALI-PRIVATE-7421', { token: tok })).status, 403, `${who} must NOT search Aravali`);
  }
  for (const [who, tok] of [['Maya', maya.token], ['Arjun', arjun.token], ['Nisha', nisha.token], ['Kabir', kabir.token]] as const) {
    assert.equal((await req('/api/documents/doc_09_malabar_agreement/preview', { token: tok })).status, 403, `${who} must NOT read Malabar doc`);
  }
  assert.equal((await req('/api/documents/doc_01_acquisition_v1/preview', { token: leena.token })).status, 403, 'Leena must NOT read Sahyadri');
  console.log('✓ Task 01: Firm/case isolation & supplied PDF SHA-256 verified.');

  // --- Verify exact supplied PDF hashes for SRC-TERMS, SRC-DILIGENCE, SRC-CLOSING ---
  assert.equal(
    (await req('/api/documents/doc_02_commercial_terms/preview', { token: maya.token })).data.fileSha256,
    'b5b35a14fdecef873f4990ad72d3bc2457392bd977323ebf1c2900b2954ada5f'
  );
  assert.equal(
    (await req('/api/documents/doc_04_due_diligence/preview', { token: maya.token })).data.fileSha256,
    'c7ebdfb604c7aefa4fbc4fd14a0f3c2d7fafee323cd9db69ce4acf00ac7b1cf7'
  );
  assert.equal(
    (await req('/api/documents/doc_06_checklist/preview', { token: maya.token })).data.fileSha256,
    'a383439eb80f9e4632503a7a4794d125a3d8ab97caba41a113c504df525320d2'
  );
  console.log('✓ Source manifest: All 4 supplied PDF hashes match exactly.');

  // --- Single-use invitation link check ---
  const invRes = await req('/api/cases/A-ACQ-001/invitations', {
    method: 'POST',
    token: maya.token,
    body: JSON.stringify({ email: 'guest@verify.example', role: 'reviewer', ttlMinutes: 30 }),
  });
  assert.equal(invRes.status, 201);
  const invToken = String(invRes.data.inviteToken);
  const accept1 = await req('/api/invitations/accept', {
    method: 'POST',
    body: JSON.stringify({ token: invToken, name: 'Guest Counsel', password: 'GuestPassword1!' }),
  });
  assert.equal(accept1.status, 200);
  const accept2 = await req('/api/invitations/accept', {
    method: 'POST',
    body: JSON.stringify({ token: invToken, name: 'Guest Counsel', password: 'GuestPassword1!' }),
  });
  assert.equal(accept2.status, 410);
  console.log('✓ Task 01: Single-use invitation token verified.');

  // --- TASK 02: Bilingual DOCX round-trip + Review Table ---
  const docxOut = await generateDocxBuffer('Bilingual Test', BILINGUAL_NOTE_CLAUSES);
  const docxIn = await importDocxBuffer(docxOut.buffer);
  assert.ok(docxIn.plainText.includes('सह्याद्री कंपोनेंट्स'), 'Hindi Devanagari text must survive DOCX round-trip');
  assert.ok(docxIn.clauses.some((c) => c.type === 'heading1'));
  assert.ok(docxIn.clauses.some((c) => c.type === 'bullet'));
  assert.ok(docxIn.clauses.some((c) => c.type === 'numbered'));

  const ws0 = await req('/api/documents/doc_01_acquisition_v1/workspace', { token: maya.token });
  const findings = ws0.data.findings as Array<{ fieldKey: string; extractedValue: string; status: string }>;
  assert.ok(findings.some((f) => f.fieldKey === 'effective_date' && f.extractedValue.includes('15 June 2027')));
  assert.ok(findings.some((f) => f.fieldKey === 'effective_date' && f.extractedValue.includes('1 July 2027')));
  assert.ok(findings.some((f) => f.fieldKey === 'liability_cap' && f.extractedValue.includes('INR 3,000,000')));
  assert.ok(findings.some((f) => f.fieldKey === 'liability_cap' && f.extractedValue.includes('INR 5,000,000')));
  assert.ok(findings.filter((f) => f.fieldKey === 'notice_period').every((f) => f.status === 'unknown' && !f.extractedValue.includes('0 days')));
  console.log('✓ Task 02: Bilingual DOCX round-trip & review table verified.');

  // --- TASK 03: Offline conflict + lost "Saved" reply idempotency + disjoint auto-merge ---
  const mainBranchId = 'br_sah_v1_main';
  const baseRev = (ws0.data.revisions as Array<{ id: string; clauses: Array<{ clauseId: string; text: string; runs: Array<{ text: string }>; type: string; label: string; orderIndex: number; version: number }> }>)[0];

  const mutId = `verify_drop_${Date.now()}`;
  const clausesDrop = baseRev.clauses.map((c) =>
    c.clauseId === 'cl_sah_3' ? { ...c, text: c.text + ' [Confirmed Bengaluru]' } : c
  );
  const dropped = await req(`/api/branches/${mainBranchId}/save`, {
    method: 'POST',
    token: arjun.token,
    body: JSON.stringify({ clientMutationId: mutId, baseRevisionId: baseRev.id, clauses: clausesDrop, changeNote: 'Drop test', simulateDropReply: true }),
  });
  assert.equal(dropped.status, 502);
  const retry = await req(`/api/branches/${mainBranchId}/save`, {
    method: 'POST',
    token: arjun.token,
    body: JSON.stringify({ clientMutationId: mutId, baseRevisionId: baseRev.id, clauses: clausesDrop, changeNote: 'Drop test' }),
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.idempotentReplay, true);
  const savedAfterDrop = retry.data.revision as { id: string };

  const conflictAttempt = await req(`/api/branches/${mainBranchId}/save`, {
    method: 'POST',
    token: nisha.token,
    body: JSON.stringify({
      clientMutationId: `verify_conflict_${Date.now()}`,
      baseRevisionId: baseRev.id,
      clauses: baseRev.clauses.map((c) => (c.clauseId === 'cl_sah_3' ? { ...c, text: c.text + ' [Nisha offline edit]' } : c)),
      changeNote: 'Offline edit same clause',
    }),
  });
  assert.equal(conflictAttempt.status, 409);

  const disjointAttempt = await req(`/api/branches/${mainBranchId}/save`, {
    method: 'POST',
    token: maya.token,
    body: JSON.stringify({
      clientMutationId: `verify_disjoint_${Date.now()}`,
      baseRevisionId: baseRev.id,
      clauses: baseRev.clauses.map((c) => (c.clauseId === 'cl_sah_1' ? { ...c, text: c.text + ' [Checked]' } : c)),
      changeNote: 'Maya disjoint edit',
    }),
  });
  assert.equal(disjointAttempt.status, 200);
  assert.equal(disjointAttempt.data.autoMerged, true);
  const currentHeadId = (disjointAttempt.data.revision as { id: string }).id;
  console.log('✓ Task 03: Lost-reply idempotency, conflict detection, and disjoint auto-merge verified.');

  // --- TASK 04: Branching, 3-way merge, stale approval block, crash rollback, idempotent merge ---
  const brA = (await req('/api/documents/doc_01_acquisition_v1/branches', {
    method: 'POST',
    token: arjun.token,
    body: JSON.stringify({ name: 'arjun-draft', fromRevisionId: currentHeadId }),
  })).data as { id: string };
  const brN = (await req('/api/documents/doc_01_acquisition_v1/branches', {
    method: 'POST',
    token: nisha.token,
    body: JSON.stringify({ name: 'nisha-draft', fromRevisionId: currentHeadId }),
  })).data as { id: string };

  const curClauses = (disjointAttempt.data.revision as { clauses: typeof baseRev.clauses }).clauses;
  await req(`/api/branches/${brA.id}/save`, {
    method: 'POST',
    token: arjun.token,
    body: JSON.stringify({
      baseRevisionId: currentHeadId,
      clauses: curClauses.map((c) => (c.clauseId === 'cl_sah_2' ? { ...c, text: c.text.replace('INR 3,000,000', 'INR 4,000,000') } : c)),
      changeNote: 'Arjun proposes 4M',
    }),
  });
  const nishaSave = await req(`/api/branches/${brN.id}/save`, {
    method: 'POST',
    token: nisha.token,
    body: JSON.stringify({
      baseRevisionId: currentHeadId,
      clauses: curClauses.map((c) => (c.clauseId === 'cl_sah_2' ? { ...c, text: c.text.replace('INR 3,000,000', 'INR 5,000,000') } : c)),
      changeNote: 'Nisha proposes 5M',
    }),
  });

  const rrRes = await req('/api/documents/doc_01_acquisition_v1/review-requests', {
    method: 'POST',
    token: arjun.token,
    body: JSON.stringify({ sourceBranchId: brA.id, targetBranchId: brN.id, title: 'Resolve cap conflict', submitImmediately: true }),
  });
  const rrId = String((rrRes.data.reviewRequest as { id: string }).id);
  const prev1 = await req(`/api/review-requests/${rrId}/preview`, { method: 'POST', token: maya.token });
  assert.equal((prev1.data.preview as { canMergeCleanly: boolean }).canMergeCleanly, false);

  const resolved = await req(`/api/review-requests/${rrId}/resolve`, {
    method: 'POST',
    token: maya.token,
    body: JSON.stringify({ resolutions: [{ clauseId: 'cl_sah_2', resolution: 'keep_source', reason: 'Agreed compromise INR 4,000,000' }] }),
  });
  const digest1 = String((resolved.data.preview as { previewDigest: string }).previewDigest);

  assert.equal((await req(`/api/review-requests/${rrId}/approve`, { method: 'POST', token: arjun.token, body: JSON.stringify({ expectedDigest: digest1 }) })).status, 403);
  assert.equal((await req(`/api/review-requests/${rrId}/approve`, { method: 'POST', token: maya.token, body: JSON.stringify({ expectedDigest: digest1, idempotencyKey: `apr_${rrId}_1` }) })).status, 200);

  await req(`/api/branches/${brN.id}/save`, {
    method: 'POST',
    token: nisha.token,
    body: JSON.stringify({
      baseRevisionId: (nishaSave.data.revision as { id: string }).id,
      clauses: (nishaSave.data.revision as { clauses: typeof baseRev.clauses }).clauses.map((c) =>
        c.clauseId === 'cl_sah_3' ? { ...c, text: c.text + ' [Updated post-approval]' } : c
      ),
      changeNote: 'Post-approval edit',
    }),
  });
  assert.equal((await req(`/api/review-requests/${rrId}/merge`, { method: 'POST', token: maya.token, body: JSON.stringify({}) })).status, 409);

  await req(`/api/review-requests/${rrId}/preview`, { method: 'POST', token: maya.token });
  const resolved2 = await req(`/api/review-requests/${rrId}/resolve`, {
    method: 'POST',
    token: maya.token,
    body: JSON.stringify({ resolutions: [{ clauseId: 'cl_sah_2', resolution: 'keep_source', reason: 'Re-confirmed INR 4M' }] }),
  });
  const digest2 = String((resolved2.data.preview as { previewDigest: string }).previewDigest);
  await req(`/api/review-requests/${rrId}/approve`, { method: 'POST', token: maya.token, body: JSON.stringify({ expectedDigest: digest2 }) });

  const crashMerge = await req(`/api/review-requests/${rrId}/merge`, { method: 'POST', token: maya.token, body: JSON.stringify({ simulateCrashMidMerge: true }) });
  assert.equal(crashMerge.status, 500);
  assert.equal(crashMerge.data.rolledBack, true);

  const mergeKey = `mrg_verify_${Date.now()}`;
  const m1 = await req(`/api/review-requests/${rrId}/merge`, { method: 'POST', token: maya.token, body: JSON.stringify({ idempotencyKey: mergeKey }) });
  const m2 = await req(`/api/review-requests/${rrId}/merge`, { method: 'POST', token: maya.token, body: JSON.stringify({ idempotencyKey: mergeKey }) });
  assert.equal(m1.status, 200);
  assert.equal(m2.data.idempotentReplay, true);
  console.log('✓ Task 04: 3-way merge, partner-only digest approval, stale block, rollback & idempotency verified.');

  // --- TASK 05: ai_cases.json example + RETRY_OLD_REPLY + DELAYED_RESULT + CANCELLED ---
  const aiNormal = await req('/api/ai/rewrite', {
    method: 'POST',
    token: arjun.token,
    body: JSON.stringify({
      documentId: 'doc_01_acquisition_v1',
      branchId: mainBranchId,
      clauseId: 'cl_sah_2',
      instructionPrompt: 'Make this clause clearer without changing the liability amount.',
      scenario: 'standard',
    }),
  });
  assert.equal(
    (aiNormal.data.aiRequest as { proposedText: string }).proposedText,
    'The Seller’s total liability under this agreement is limited to INR 3,000,000.',
    'Prepared Demo AI reply must match ai_cases.json example verbatim'
  );

  // RETRY_OLD_REPLY: attempt 1 cancelled → retry as attempt 2 → deliver attempt 1 after attempt 2 starts
  const attempt1 = await req('/api/ai/rewrite', {
    method: 'POST',
    token: arjun.token,
    body: JSON.stringify({ documentId: 'doc_01_acquisition_v1', branchId: mainBranchId, clauseId: 'cl_sah_1', scenario: 'delayed' }),
  });
  const a1Id = String((attempt1.data.aiRequest as { id: string }).id);
  await req(`/api/ai/requests/${a1Id}/cancel`, { method: 'POST', token: arjun.token });
  const attempt2 = await req(`/api/ai/requests/${a1Id}/retry`, { method: 'POST', token: arjun.token });
  assert.equal((attempt2.data.aiRequest as { attemptNumber: number }).attemptNumber, 2);
  assert.equal((attempt2.data.aiRequest as { parentAiRequestId: string }).parentAiRequestId, a1Id);
  const lateA1 = await req(`/api/ai/requests/${a1Id}/deliver`, { method: 'POST', token: arjun.token });
  assert.equal(lateA1.data.ignored, true, 'Late reply from attempt 1 must be ignored after retry as attempt 2');

  // Stale accept blocked if branch moves
  await req(`/api/branches/${mainBranchId}/save`, {
    method: 'POST',
    token: arjun.token,
    body: JSON.stringify({
      baseRevisionId: currentHeadId,
      clauses: curClauses.map((c) => (c.clauseId === 'cl_sah_2' ? { ...c, text: c.text + ' [Human edited]' } : c)),
      changeNote: 'Human edit before AI accept',
    }),
  });
  assert.equal((await req(`/api/ai/requests/${String((aiNormal.data.aiRequest as { id: string }).id)}/accept`, { method: 'POST', token: arjun.token })).status, 409);
  console.log('✓ Task 05: ai_cases.json example, RETRY_OLD_REPLY, cancel-race, and stale-reply rejection verified.');

  // --- Revocation check (Task 01 + 03) ---
  await req(`/api/cases/A-ACQ-001/members/${nisha.user.id}`, { method: 'DELETE', token: maya.token });
  assert.equal((await req('/api/documents/doc_01_acquisition_v1/workspace', { token: nisha.token })).status, 403);
  assert.equal(
    (await req(`/api/branches/${brN.id}/save`, {
      method: 'POST',
      token: nisha.token,
      body: JSON.stringify({ baseRevisionId: savedAfterDrop.id, clauses: curClauses, changeNote: 'Should fail' }),
    })).status,
    403
  );
  console.log('✓ Task 01/03: Immediate access revocation verified.');

  // Restore clean seed state
  await req('/api/demo/reset', { method: 'POST', token: maya.token });
  console.log('\nALL VERIFICATION CHECKS PASSED!');
}

run().catch((err) => {
  console.error('\nVERIFICATION FAILED:', err);
  process.exit(1);
});
