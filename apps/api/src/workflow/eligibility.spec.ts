import { DocumentStatus } from '@sherpa/shared';
import { computeEligibility } from './eligibility';

const approved = (over: any = {}) => ({ required: true, status: DocumentStatus.APPROVED, ...over });

describe('computeEligibility', () => {
  it('blocks when security not cleared', () => {
    expect(computeEligibility(false, [approved()]).eligible).toBe(false);
    expect(computeEligibility(false, [approved()]).reason).toBe('security_not_cleared');
  });

  it('is eligible when cleared and all required docs approved & valid', () => {
    const res = computeEligibility(true, [approved({ expiryDate: '2999-01-01' }), approved()]);
    expect(res.eligible).toBe(true);
  });

  it('blocks when a required doc is not approved', () => {
    const res = computeEligibility(true, [approved({ status: DocumentStatus.PENDING })]);
    expect(res).toEqual({ eligible: false, reason: 'required_doc_not_approved' });
  });

  it('blocks when a required doc has expired', () => {
    const res = computeEligibility(true, [approved({ expiryDate: '2000-01-01' })], new Date('2026-06-10'));
    expect(res).toEqual({ eligible: false, reason: 'required_doc_expired' });
  });

  it('does not expire a required doc whose type does not track expiry', () => {
    // e.g. a utility bill (proof of address): a stored/old date must not suspend eligibility
    const res = computeEligibility(true, [approved({ expiryDate: '2000-01-01', tracksExpiry: false })], new Date('2026-06-10'));
    expect(res).toEqual({ eligible: true, reason: 'ok' });
  });

  it('ignores optional docs', () => {
    const res = computeEligibility(true, [
      approved(),
      { required: false, status: DocumentStatus.PENDING, expiryDate: '2000-01-01' },
    ]);
    expect(res.eligible).toBe(true);
  });
});

import { interviewBlocksEligibility } from './eligibility';

describe('interviewBlocksEligibility', () => {
  it('blocks when the interviewer said not eligible', () => {
    expect(interviewBlocksEligibility({ interviewDecision: 'not_eligible', interviewedAt: '2026-12-01' })).toBe(true);
  });
  it('does not block for eligible or pending', () => {
    expect(interviewBlocksEligibility({ interviewDecision: 'eligible' })).toBe(false);
    expect(interviewBlocksEligibility({ interviewDecision: null })).toBe(false);
  });
  it('an admin override after the decision lifts the block', () => {
    expect(interviewBlocksEligibility({ interviewDecision: 'not_eligible', interviewedAt: '2026-12-01', eligibilityOverrideAt: '2026-12-02' })).toBe(false);
  });
  it('a newer interviewer decision supersedes an older override', () => {
    expect(interviewBlocksEligibility({ interviewDecision: 'not_eligible', interviewedAt: '2026-12-03', eligibilityOverrideAt: '2026-12-02' })).toBe(true);
  });
});
