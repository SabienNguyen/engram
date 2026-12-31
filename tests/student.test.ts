import { describe, it, expect } from 'vitest';
import { applyEvidence, applyEvidenceOutcome, daysOverdue, decayDaysLeft, effectiveLevel, isKnown } from '../src/student/model.js';
import { DECAY } from '../src/types.js';
import type { PageMastery, StudentState } from '../src/types.js';

const d = (s: string) => new Date(s + 'T00:00:00Z');
const m = (level: PageMastery['level'], last: string): PageMastery => ({
  level, evidence: [], misconceptions: [], last_reinforced: last,
});

describe('effectiveLevel (decay)', () => {
  it('handles unseen and fresh levels', () => {
    expect(effectiveLevel(undefined, d('2026-07-10'))).toBe('unseen');
    expect(effectiveLevel(m('mastered', '2026-07-01'), d('2026-07-10'))).toBe('mastered');
  });
  it('decays mastered after 45 days and practicing after 21', () => {
    expect(effectiveLevel(m('mastered', '2026-05-01'), d('2026-07-10'))).toBe('practicing');
    expect(effectiveLevel(m('practicing', '2026-06-01'), d('2026-07-10'))).toBe('exposed');
    expect(effectiveLevel(m('exposed', '2020-01-01'), d('2026-07-10'))).toBe('exposed');
  });
});

describe('applyEvidence', () => {
  it('bumps one level on correct explanation, from the EFFECTIVE level', () => {
    const state: StudentState = { bp: m('exposed', '2026-07-09') };
    const next = applyEvidence(state, 'bp', 'explained-correctly', 'derived it', d('2026-07-10'));
    expect(next.bp.level).toBe('practicing');
    expect(next.bp.last_reinforced).toBe('2026-07-10');
    expect(next.bp.evidence).toHaveLength(1);
    expect(state.bp.evidence).toHaveLength(0); // no mutation
    expect(next.bp.misconceptions).not.toBe(state.bp.misconceptions); // not shared by reference
  });

  // The "from the EFFECTIVE level" half of the case above, kept as its own test now that the two
  // kinds have different ceilings: a stored 'mastered' that has decayed to 'practicing' is bumped
  // from practicing, not from mastered.
  it('bumps from the effective level, not the stored one', () => {
    const state: StudentState = { bp: m('mastered', '2026-05-01') }; // effective: practicing
    const next = applyEvidence(state, 'bp', 'applied-correctly', 'did it', d('2026-07-10'));
    expect(next.bp.level).toBe('mastered'); // practicing + 1
  });

  // THE CEILING. Explaining is evidence of understanding, not of application, and 'mastered' is the
  // one claim here a learner would repeat to someone else — so it is reachable only through work a
  // machine checked. The harness enforces the other half (grading.ts's capApplied: model-graded
  // work cannot emit 'applied-correctly' at all), so together they mean 'mastered' requires a real
  // test suite, numeric equivalence, or an exact expected value.
  describe("only applied work reaches 'mastered'", () => {
    // Each round is on its own day: the one-rung-per-day rule (see 'one positive rung per day'
    // below) would otherwise stop these walks at the first rung, which is not what they test.
    const days = ['2026-07-10', '2026-07-11', '2026-07-12', '2026-07-13', '2026-07-14'];

    it('explaining repeatedly plateaus at practicing', () => {
      let state: StudentState = {};
      for (let i = 0; i < 5; i++) {
        state = applyEvidence(state, 'bp', 'explained-correctly', `round ${i}`, d(days[i]));
      }
      expect(state.bp.level).toBe('practicing');
      // Five entries recorded — the plateau is a ceiling on the LEVEL, not a refusal to log the work.
      expect(state.bp.evidence).toHaveLength(5);
    });

    it('one applied pass on top of that plateau reaches mastered', () => {
      let state = applyEvidence({}, 'bp', 'explained-correctly', 'said it', d(days[0]));
      state = applyEvidence(state, 'bp', 'explained-correctly', 'said it again', d(days[1]));
      expect(state.bp.level).toBe('practicing');
      state = applyEvidence(state, 'bp', 'applied-correctly', 'did it', d(days[2]));
      expect(state.bp.level).toBe('mastered');
    });

    it('does not push anyone DOWN — an explanation while mastered leaves mastered alone', () => {
      // The ceiling is a cap on the bump, not a demotion. A learner who earned 'mastered' by doing
      // the work and then explains it must not be knocked back for having talked about it.
      const state: StudentState = { bp: m('mastered', '2026-07-09') }; // still effectively mastered
      const next = applyEvidence(state, 'bp', 'explained-correctly', 'talked it through', d('2026-07-10'));
      expect(next.bp.level).toBe('mastered');
    });

    it('leaves progression alone: practicing still counts as known', () => {
      const state = applyEvidence({}, 'bp', 'explained-correctly', 'said it', d('2026-07-10'));
      const bumped = applyEvidence(state, 'bp', 'explained-correctly', 'again', d('2026-07-11'));
      // isKnown() gates prereqs, frontier and path progress. The ceiling must not lock a learner
      // out of their own syllabus for studying a subject with no applied exercise available.
      expect(isKnown(effectiveLevel(bumped.bp, d('2026-07-11')))).toBe(true);
    });

    it('the plateau decays on the practicing clock, which is the visible consequence', () => {
      const state = applyEvidence({}, 'bp', 'explained-correctly', 'said it', d('2026-07-10'));
      const capped = applyEvidence(state, 'bp', 'explained-correctly', 'again', d('2026-07-11'));
      // 21 days for practicing vs 45 for mastered: a page held up by explanation alone returns to
      // the review queue roughly twice as often as one backed by an exercise.
      expect(effectiveLevel(capped.bp, d('2026-07-25'))).toBe('practicing'); // 14 days: still holds
      expect(effectiveLevel(capped.bp, d('2026-08-05'))).toBe('exposed');    // 25 days: decayed
    });
  });
  it('creates entries for new pages and floors struggled at exposed', () => {
    const next = applyEvidence({}, 'bp', 'struggled', 'lost', d('2026-07-10'));
    expect(next.bp.level).toBe('exposed');
  });
  it('records misconceptions without level change', () => {
    const next = applyEvidence(
      { bp: m('practicing', '2026-07-01') }, 'bp', 'misconception', 'gradients', d('2026-07-10'),
      'thinks gradients flow forward'
    );
    expect(next.bp.level).toBe('practicing');
    expect(next.bp.misconceptions).toEqual(['thinks gradients flow forward']);
  });
  it('exposed never downgrades', () => {
    const next = applyEvidence({ bp: m('mastered', '2026-07-01') }, 'bp', 'exposed', 're-read', d('2026-07-10'));
    expect(next.bp.level).toBe('mastered');
  });
  it('a bare exposure of a still-mastered page does NOT refresh its decay clock', () => {
    // The page is 9 days into its 45-day mastered window; a re-read (exposed) is an encounter, not
    // a re-confirmation, so it must keep counting down from the original date, not restart at 45.
    // Resetting here would hand a mastered page a fresh window the learner never re-earned — the
    // same trust-inflation the misconception clock rule already forbids.
    const next = applyEvidence({ bp: m('mastered', '2026-07-01') }, 'bp', 'exposed', 're-read', d('2026-07-10'));
    expect(next.bp.level).toBe('mastered');
    expect(next.bp.last_reinforced).toBe('2026-07-01'); // clock preserved, not '2026-07-10'
  });
  it('exposure does NOT resurrect decayed mastery — decay materializes at effective level', () => {
    const next = applyEvidence({ bp: m('mastered', '2026-05-01') }, 'bp', 'exposed', 're-read', d('2026-07-10'));
    expect(next.bp.level).toBe('practicing'); // effective was practicing (decayed); exposure keeps it there
    // and the clock is not refreshed — so effectiveLevel keeps decaying rather than resurrecting.
    expect(next.bp.last_reinforced).toBe('2026-05-01');
    expect(effectiveLevel(next.bp, d('2026-07-10'))).toBe('exposed'); // still slipping, not fresh practicing
  });
  it('unseen -> exposed still stamps the date (a first encounter DOES establish the exposed standing)', () => {
    const next = applyEvidence({}, 'bp', 'exposed', 'first look', d('2026-07-10'));
    expect(next.bp.level).toBe('exposed');
    expect(next.bp.last_reinforced).toBe('2026-07-10');
  });
  it('a demonstrative kind on an already-mastered page DOES restart the clock (re-confirmation)', () => {
    // applied-correctly is capped at mastered, so the level is unchanged — but the learner did the
    // work, so unlike a bare exposure this re-confirms the standing and refreshes the window.
    const next = applyEvidence({ bp: m('mastered', '2026-07-01') }, 'bp', 'applied-correctly', 're-proved', d('2026-07-10'));
    expect(next.bp.level).toBe('mastered');
    expect(next.bp.last_reinforced).toBe('2026-07-10');
  });
  it('misconception evidence does NOT resurrect decayed mastery — decay materializes at effective level', () => {
    const next = applyEvidence(
      { bp: m('mastered', '2026-05-01') }, 'bp', 'misconception', 'still confused', d('2026-07-10'),
      'thinks gradients flow forward'
    );
    expect(next.bp.level).toBe('practicing'); // effective was practicing (decayed); misconception keeps it there, not mastered
  });
});

// Per-item memory strength (FSRS-style): a page's decay window is its base window stretched by how
// many times, SPACED OUT, the learner has re-confirmed it — and reset by any lapse. All histories
// here are built through applyEvidence with real dates, so the level, the evidence log and the
// last_reinforced date are exactly what a real sitting would produce; the ONLY variable across the
// contrasts is the spacing.
describe('FSRS per-item stability', () => {
  const drill = (dates: string[], kind: any = 'applied-correctly'): PageMastery => {
    let s: StudentState = {};
    for (const day of dates) s = applyEvidence(s, 'p', kind, '', d(day));
    return s.p;
  };

  it('spaced re-confirmation stretches the window; the same page reached once decays on the base clock', () => {
    // Four applied passes a month apart -> a spaced streak of 4 -> the 4x stability ceiling, so the
    // 45-day mastered window stretches toward 180. Same current level, same last_reinforced, same
    // evidence KIND as a crammed page — only the spacing differs.
    const spaced = drill(['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01']);
    // Cramming is now blocked from RAISING the level on its own, so build the crammed page at the
    // same standing by seeding an earlier-day mastered page and piling four proofs onto day one. The
    // window rule is what this test pins; the level rule has its own tests below.
    let crammedState: StudentState = { p: m('mastered', '2026-03-31') };
    for (let i = 0; i < 4; i++) crammedState = applyEvidence(crammedState, 'p', 'applied-correctly', '', d('2026-04-01'));
    const crammed = crammedState.p;
    expect(spaced.level).toBe('mastered');
    expect(crammed.level).toBe('mastered');
    expect(spaced.last_reinforced).toBe('2026-04-01');
    expect(crammed.last_reinforced).toBe('2026-04-01');

    const now = d('2026-05-21'); // 50 days on: past the 45-day base window, well inside the stretched one
    expect(crammed.level && effectiveLevel(crammed, now)).toBe('practicing'); // slipped — cramming bought nothing
    expect(effectiveLevel(spaced, now)).toBe('mastered');                      // held — the reps were spaced
    expect(decayDaysLeft(spaced, now)!).toBeGreaterThan(DECAY.masteredDays);   // more runway than any base window
    expect(decayDaysLeft(crammed, now)).toBeNull();                            // already gone
  });

  it('the stretch is bounded — however many spaced reps, the window never exceeds maxFactor x base', () => {
    // Eight monthly passes would be 1.6^7 ~ 27x unbounded; the cap holds it to 4x (180 days).
    const many = drill([
      '2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01',
      '2026-05-01', '2026-06-01', '2026-07-01', '2026-08-01',
    ]);
    // 179 days after the last pass is still inside 4x45=180; 181 is not.
    expect(effectiveLevel(many, d('2027-01-27'))).toBe('mastered');  // ~179 days
    expect(effectiveLevel(many, d('2027-01-30'))).toBe('practicing'); // ~182 days -> slipped
  });

  it('a lapse wipes accumulated stability back to the base window', () => {
    // Three spaced applied passes build a streak of 3 (window well past base). A struggle resets it;
    // a prompt recovery climbs back to mastered — but on a fresh streak, so the page rides the plain
    // 45-day window again, none of the stretch the pre-lapse reps had earned.
    const relapsed = drill(['2026-01-01', '2026-02-01', '2026-03-01']); // mastered, streak 3
    let s: StudentState = { p: relapsed };
    s = applyEvidence(s, 'p', 'struggled', '', d('2026-03-11'));         // demoted to practicing, reset
    s = applyEvidence(s, 'p', 'applied-correctly', '', d('2026-03-21')); // back to mastered, no bonus
    expect(s.p.level).toBe('mastered');
    // 50 days past recovery: a page still riding the old streak-3 window (~115d) would hold; this slips.
    expect(effectiveLevel(s.p, d('2026-05-10'))).toBe('practicing');
    expect(decayDaysLeft(s.p, d('2026-04-09'))!).toBeLessThanOrEqual(DECAY.masteredDays);
  });

  it('the review queue puts a barely-reached page ahead of a well-drilled one at equal staleness', () => {
    // Both mastered, both last touched on the same day; daysOverdue must rank the fragile page (base
    // window) as more overdue than the durable one (stretched window), so nextLessons reviews it first.
    const drilled = drill(['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01']);
    const fragile = drill(['2026-04-01', '2026-04-01', '2026-04-01', '2026-04-01']);
    const now = d('2026-06-01'); // 61 days after 2026-04-01
    expect(daysOverdue(fragile, now)).toBeGreaterThan(daysOverdue(drilled, now));
  });

  // Day N counting from 2026-01-01, so the arithmetic below reads as plain day numbers.
  const on = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000);

  it('earning mastered never pulls the next review forward — the rung is a floor, not a penalty', () => {
    // Six explanations ten days apart: spaced against the 21-day practicing base (minGap 8.4), so the
    // page rides the 4x ceiling, 84 days out from its day-50 confirmation — due day 134. The applied
    // pass on day 60 earns 'mastered', whose 45-day base makes a ten-day gap cramming (minGap 18);
    // re-judging the log there collapsed the streak to 1 and moved the review in to day 105.
    let s: StudentState = {};
    for (const n of [0, 10, 20, 30, 40, 50]) s = applyEvidence(s, 'p', 'explained-correctly', '', on(n));
    expect(s.p.level).toBe('practicing');
    const dueBefore = 50 + decayDaysLeft(s.p, on(50))!;
    expect(dueBefore).toBe(134);

    s = applyEvidence(s, 'p', 'applied-correctly', '', on(60));
    expect(s.p.level).toBe('mastered');
    const dueAfter = 60 + decayDaysLeft(s.p, on(60))!;
    expect(dueAfter).toBeGreaterThanOrEqual(dueBefore);
    expect(dueAfter).toBe(144); // 60 + 21x4: the mastered base cannot undercut what practicing earned
  });

  it('upgrading the evidence under a rubric-held page keeps its runway too', () => {
    // The same trap one rung lower: six rubric passes six days apart are spaced against the 14-day
    // rubric base (minGap 5.6) and ride the 4x ceiling to day 86. The explanation on day 36 raises
    // nothing but moves the page onto the ordinary 21-day base, where six days is cramming — which
    // pulled the review in to day 57 for producing BETTER evidence.
    let s: StudentState = {};
    for (const n of [0, 6, 12, 18, 24, 30]) s = applyEvidence(s, 'p', 'rubric-passed', '', on(n));
    expect(s.p.level).toBe('practicing');
    const dueBefore = 30 + decayDaysLeft(s.p, on(30))!;
    expect(dueBefore).toBe(86);

    s = applyEvidence(s, 'p', 'explained-correctly', '', on(36));
    const dueAfter = 36 + decayDaysLeft(s.p, on(36))!;
    expect(dueAfter).toBeGreaterThanOrEqual(dueBefore);
    expect(dueAfter).toBe(92); // 36 + 14x4: exactly the runway a seventh rubric pass would have given
  });
});

describe('isKnown', () => {
  it('is true for practicing and mastered only', () => {
    expect(isKnown('practicing')).toBe(true);
    expect(isKnown('mastered')).toBe(true);
    expect(isKnown('exposed')).toBe(false);
    expect(isKnown('unseen')).toBe(false);
  });
});

describe('rubric-passed — the third positive kind, never laundered upward', () => {
  const day = (d: string) => new Date(`${d}T12:00:00Z`);

  it('steps one rung and caps at practicing, like explanation', () => {
    let s = applyEvidence({}, 'essays', 'rubric-passed', 'thesis rubric', day('2026-07-01'));
    expect(s.essays.level).toBe('exposed');
    s = applyEvidence(s, 'essays', 'rubric-passed', 'again', day('2026-07-02'));
    expect(s.essays.level).toBe('practicing');
    s = applyEvidence(s, 'essays', 'rubric-passed', 'and again', day('2026-07-03'));
    // However many rubric passes accumulate, mastered stays a machine's word.
    expect(s.essays.level).toBe('practicing');
  });

  it('does not push a mastered learner DOWN — same outer-max property as explaining', () => {
    let s = {};
    for (const d of ['01', '02', '03']) s = applyEvidence(s, 'p', 'applied-correctly', 'suite', day(`2026-07-${d}`));
    expect((s as any).p.level).toBe('mastered');
    s = applyEvidence(s, 'p', 'rubric-passed', 'rubric later', day('2026-07-04'));
    expect((s as any).p.level).toBe('mastered');
  });

  it('decays on its own shorter window when the standing rests on a rubric', () => {
    let rubricHeld = {};
    for (const d of ['01', '02']) rubricHeld = applyEvidence(rubricHeld, 'p', 'rubric-passed', 'r', day(`2026-07-${d}`));
    let explainHeld = {};
    for (const d of ['01', '02']) explainHeld = applyEvidence(explainHeld, 'p', 'explained-correctly', 'e', day(`2026-07-${d}`));
    // Both sit at practicing on July 2. Fifteen days later only the rubric-held one has rotted:
    // 15 > rubricDays (14) but 15 < practicingDays (21).
    const later = day('2026-07-17');
    expect(effectiveLevel((rubricHeld as any).p, later)).toBe('exposed');
    expect(effectiveLevel((explainHeld as any).p, later)).toBe('practicing');
  });

  it('a later explanation moves the page back onto the ordinary window', () => {
    let s = {};
    for (const d of ['01', '02']) s = applyEvidence(s, 'p', 'rubric-passed', 'r', day(`2026-07-${d}`));
    s = applyEvidence(s, 'p', 'explained-correctly', 'now explained too', day('2026-07-03'));
    // Most recent level-raising evidence is the explanation, so 18 stale days survive.
    expect(effectiveLevel((s as any).p, day('2026-07-21'))).toBe('practicing');
  });
});

describe('decayDaysLeft', () => {
  const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
  const now = new Date();
  const mastery = (level: 'practicing' | 'mastered', daysAgo: number, kinds: string[] = ['applied-correctly']) => ({
    level,
    last_reinforced: day(daysAgo),
    misconceptions: [],
    evidence: kinds.map((kind) => ({ date: day(daysAgo), kind, note: '' })),
  } as any);

  it('counts down the mastered window', () => {
    const left = decayDaysLeft(mastery('mastered', 40), now);
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(DECAY.masteredDays - 40 + 1);
  });

  it('uses the shorter rubric window when the standing rests on a rubric', () => {
    const rubricHeld = decayDaysLeft(mastery('practicing', 10, ['rubric-passed']), now);
    const applied = decayDaysLeft(mastery('practicing', 10, ['applied-correctly']), now);
    expect(rubricHeld).toBeLessThan(applied!);
  });

  it('null once slipped, null when nothing decays', () => {
    expect(decayDaysLeft(mastery('practicing', 30), now)).toBeNull(); // past the 21d window
    expect(decayDaysLeft(undefined, now)).toBeNull();
    expect(decayDaysLeft({ level: 'exposed', last_reinforced: day(100), misconceptions: [], evidence: [] } as any, now)).toBeNull();
  });
});

describe('misconception resolution', () => {
  const now = new Date();
  const withMisconceptions = (list: string[]): StudentState => ({
    'the-page': {
      level: 'practicing',
      evidence: [{ date: '2026-07-01', kind: 'applied-correctly', note: 'x' }],
      misconceptions: list,
      last_reinforced: now.toISOString().slice(0, 10),
    },
  });

  it('resolves removes the matched misconception, substring and case tolerant', () => {
    const state = withMisconceptions(['Thinks C1V1=C2V2 applies when mixing two stocks', 'confuses molarity with molality']);
    const next = applyEvidence(state, 'the-page', 'applied-correctly', 'redid it right', now, undefined, 'c1v1=c2v2 applies when mixing');
    expect(next['the-page'].misconceptions).toEqual(['confuses molarity with molality']);
  });

  it('a resolution carries the cleared text on its own evidence entry — the repair is history, not amnesia', () => {
    const state = withMisconceptions(['Thinks C1V1=C2V2 applies when mixing two stocks']);
    const next = applyEvidence(state, 'the-page', 'applied-correctly', 'redid it right', now, undefined, 'c1v1=c2v2 applies when mixing');
    const entry = next['the-page'].evidence.at(-1)!;
    expect(entry.resolved).toBe('Thinks C1V1=C2V2 applies when mixing two stocks');
    // And a non-resolving entry carries nothing — the field exists only where a repair happened.
    const plain = applyEvidence(next, 'the-page', 'exposed', 'read it', now);
    expect(plain['the-page'].evidence.at(-1)!.resolved).toBeUndefined();
  });

  // Normalized equality made 'sign error' and 'sign error when integrating by parts' coexist for
  // the first time — and resolve, still first-substring-match, then deleted whichever came first.
  it('resolves prefers the exactly named misconception over one that merely contains it', () => {
    const state = withMisconceptions(['sign error when integrating by parts', 'sign error']);
    const next = applyEvidence(state, 'the-page', 'applied-correctly', 'fixed', now, undefined, 'Sign error');
    expect(next['the-page'].misconceptions).toEqual(['sign error when integrating by parts']);
    expect(next['the-page'].evidence.at(-1)!.resolved).toBe('sign error');
  });

  it('resolves matches through the same whitespace collapse that record dedupes by', () => {
    const state = withMisconceptions(['sign error when integrating by parts']);
    const next = applyEvidence(state, 'the-page', 'applied-correctly', 'fixed', now, undefined, 'sign  error   when integrating by parts');
    expect(next['the-page'].misconceptions).toEqual([]);
  });

  it('resolving one of two similar misconceptions removes only the first match', () => {
    const state = withMisconceptions(['confuses A with B', 'confuses A with B in edge cases']);
    const next = applyEvidence(state, 'the-page', 'explained-correctly', 'clear now', now, undefined, 'confuses A with B');
    expect(next['the-page'].misconceptions).toHaveLength(1);
  });

  it('an unmatched resolves leaves the list intact — no silent false repair', () => {
    const state = withMisconceptions(['confuses A with B']);
    const next = applyEvidence(state, 'the-page', 'applied-correctly', 'good', now, undefined, 'something else entirely');
    expect(next['the-page'].misconceptions).toEqual(['confuses A with B']);
  });

  it('resolve and record in one call: the old one goes, the new one arrives', () => {
    const state = withMisconceptions(['old confusion']);
    const next = applyEvidence(state, 'the-page', 'struggled', 'new trouble', now, 'new confusion', 'old confusion');
    expect(next['the-page'].misconceptions).toEqual(['new confusion']);
  });

  // A whitespace-only `resolves` used to match index 0 via `''.includes('')`/`includes('')`,
  // deleting an arbitrary misconception and logging a false repair on evidence that named nothing.
  it('a whitespace-only resolves matches nothing — it does not delete an arbitrary entry', () => {
    const state = withMisconceptions(['confuses A with B', 'confuses C with D']);
    const next = applyEvidence(state, 'the-page', 'applied-correctly', 'good', now, undefined, '   ');
    expect(next['the-page'].misconceptions).toEqual(['confuses A with B', 'confuses C with D']);
    expect(next['the-page'].evidence.at(-1)!.resolved).toBeUndefined();
  });

  it('an empty-string resolves matches nothing', () => {
    const state = withMisconceptions(['confuses A with B']);
    const next = applyEvidence(state, 'the-page', 'applied-correctly', 'good', now, undefined, '');
    expect(next['the-page'].misconceptions).toEqual(['confuses A with B']);
  });
});

// last_reinforced drives decay, and every kind used to reset it — including 'misconception',
// which changes no level and demonstrates the OPPOSITE of standing. A live session-plan audit
// caught the consequence: a practicing page one day from review would earn a whole fresh decay
// window from a misconception note. Confusion must never extend the system's trust.
describe('last_reinforced semantics per evidence kind', () => {
  const m = (level: any, last: string) => ({
    level, evidence: [], misconceptions: [], last_reinforced: last,
  });
  const d = (s: string) => new Date(`${s}T12:00:00Z`);

  it('a misconception leaves the decay clock alone', () => {
    const next = applyEvidence(
      { bp: m('practicing', '2026-07-01') }, 'bp', 'misconception', 'thinks gradients flow forward', d('2026-07-20'),
      'thinks gradients flow forward',
    );
    expect(next.bp.last_reinforced).toBe('2026-07-01');
    // The evidence entry itself still carries the day it was recorded.
    expect(next.bp.evidence.at(-1)!.date).toBe('2026-07-20');
  });

  it('struggled restarts the clock — the demoted level is established now', () => {
    const next = applyEvidence(
      { bp: m('practicing', '2026-07-01') }, 'bp', 'struggled', 'failed the probe', d('2026-07-20'),
    );
    expect(next.bp.level).toBe('exposed');
    expect(next.bp.last_reinforced).toBe('2026-07-20');
  });
});

/**
 * A learner who keeps voicing the same wrong belief must not accumulate identical warnings.
 * Observed live: a PyTorch tutee said "retain_graph makes training faster by caching gradients"
 * across a few sittings and the page ended up with FOUR byte-identical entries. That array feeds
 * the graph's ⚠ marker, the page panel, and the session plan's repair queue, so the duplicates
 * are visible noise AND schedule the same repair over and over. The resolve path already matches
 * case-insensitively by substring; the add path did no matching at all.
 */
describe('misconceptions do not duplicate', () => {
  const say = (state: StudentState, text: string) =>
    applyEvidence(state, 'bp', 'misconception', text, d('2026-07-10'), text);

  it('records the same misconception once, however often it is voiced', () => {
    let state: StudentState = {};
    state = say(state, 'retain_graph makes training faster');
    state = say(state, 'retain_graph makes training faster');
    state = say(state, 'RETAIN_GRAPH MAKES TRAINING FASTER');
    expect(state.bp.misconceptions).toEqual(['retain_graph makes training faster']);
    // Every voicing is still EVIDENCE — the record of how often they stumbled is untouched.
    expect(state.bp.evidence).toHaveLength(3);
  });

  it('still records a genuinely different misconception', () => {
    let state: StudentState = {};
    state = say(state, 'retain_graph makes training faster');
    state = say(state, 'zero_grad is called after backward');
    expect(state.bp.misconceptions).toHaveLength(2);
  });

  it('resolving still removes it, and it can be recorded again afterwards', () => {
    let state: StudentState = {};
    state = say(state, 'retain_graph makes training faster');
    state = applyEvidence(state, 'bp', 'explained-correctly', 'got it', d('2026-07-11'), undefined, 'retain_graph makes training faster');
    expect(state.bp.misconceptions).toEqual([]);
    state = say(state, 'retain_graph makes training faster');
    expect(state.bp.misconceptions).toHaveLength(1);
  });

  // Sameness is exact equality after trim + lowercase + whitespace collapse — NOT substring
  // containment. Substring matching conflated "the same confusion, differently worded" with "one
  // confusion contains another's words as a fragment", which silently dropped genuinely distinct
  // misconceptions the moment one was a textual substring of the other.
  it('does not treat one misconception as a duplicate merely because it contains another as a substring', () => {
    let state: StudentState = {};
    state = say(state, 'off by one');
    state = say(state, 'off by one in the loop bound');
    expect(state.bp.misconceptions).toEqual(['off by one', 'off by one in the loop bound']);
  });

  it('records a more specific misconception even when a shorter one is already on file', () => {
    let state: StudentState = {};
    state = say(state, 'sign error');
    state = say(state, 'sign error when integrating by parts');
    expect(state.bp.misconceptions).toEqual(['sign error', 'sign error when integrating by parts']);
  });

  it('still catches exact duplicates that differ only in case or surrounding/internal whitespace', () => {
    let state: StudentState = {};
    state = say(state, 'off by one');
    state = say(state, '  OFF   by  ONE  ');
    expect(state.bp.misconceptions).toEqual(['off by one']);
  });
});

/**
 * Dedupe on write arrived after vaults had already collected duplicates, and those carried
 * forever — a live vault still held "retain_graph makes training faster by caching gradients"
 * twice. Every surface reading this list shows the confusion twice and schedules its repair twice,
 * so any write collapses the whole list rather than only checking the incoming one.
 */
describe('a page with legacy duplicate misconceptions heals itself', () => {
  it('collapses duplicates already on the record when new evidence lands', () => {
    const dup = 'retain_graph makes training faster by caching gradients';
    const state: any = {
      p: {
        level: 'exposed', evidence: [], last_reinforced: '2026-01-01',
        misconceptions: [dup, dup, 'a genuinely different confusion'],
      },
    };
    const out = applyEvidence(state, 'p', 'exposed', 'a later encounter', new Date('2026-08-01'));
    expect(out.p.misconceptions).toEqual([dup, 'a genuinely different confusion']);
  });

  it('keeps distinct confusions distinct', () => {
    const state: any = {
      p: { level: 'exposed', evidence: [], last_reinforced: '2026-01-01', misconceptions: ['alpha', 'beta'] },
    };
    const out = applyEvidence(state, 'p', 'exposed', 'x', new Date('2026-08-01'));
    expect(out.p.misconceptions).toEqual(['alpha', 'beta']);
  });

  // The healing pass must apply the SAME exact-match sameness rule as the add path — otherwise a
  // page could add 'sign error when integrating by parts' next to 'sign error' (no false dup on
  // add) only to have the healing filter collapse them back down as "substrings" on the very next
  // write.
  it('does not collapse a legacy list whose entries merely share a substring', () => {
    const state: any = {
      p: {
        level: 'exposed', evidence: [], last_reinforced: '2026-01-01',
        misconceptions: ['off by one', 'off by one in the loop bound'],
      },
    };
    const out = applyEvidence(state, 'p', 'exposed', 'a later encounter', new Date('2026-08-01'));
    expect(out.p.misconceptions).toEqual(['off by one', 'off by one in the loop bound']);
  });
});

// ONE POSITIVE RUNG PER PAGE PER UTC DAY. Before this, the cost of 'mastered' was three
// applied-correctly calls — in one turn, from any writer — not three days of retention.
describe('one positive rung per page per day', () => {
  const day = (n: number) => d(`2026-07-${String(10 + n).padStart(2, '0')}`);

  it('three applied-correctly in one day reach exposed only, not mastered', () => {
    let state: StudentState = {};
    for (let i = 0; i < 3; i++) state = applyEvidence(state, 'bp', 'applied-correctly', `try ${i}`, day(0));
    expect(state.bp.level).toBe('exposed');
    // All three are in the log: the rule limits the LEVEL, not the record.
    expect(state.bp.evidence).toHaveLength(3);
    expect(state.bp.last_promoted).toBe('2026-07-10');
  });

  it('two explained-correctly in one day no longer make a page known', () => {
    let state: StudentState = {};
    state = applyEvidence(state, 'bp', 'explained-correctly', 'a', day(0));
    state = applyEvidence(state, 'bp', 'explained-correctly', 'b', day(0));
    expect(state.bp.level).toBe('exposed');
    expect(isKnown(effectiveLevel(state.bp, day(0)))).toBe(false);
  });

  it('across three days the same proofs reach mastered', () => {
    let state: StudentState = {};
    for (let i = 0; i < 3; i++) state = applyEvidence(state, 'bp', 'applied-correctly', `try ${i}`, day(i));
    expect(state.bp.level).toBe('mastered');
    expect(state.bp.last_promoted).toBe('2026-07-12');
  });

  it('a deferred promotion still counts for last_reinforced', () => {
    let state: StudentState = { bp: m('practicing', '2026-07-01') };
    state = applyEvidence(state, 'bp', 'applied-correctly', 'first', day(0)); // -> mastered
    state = applyEvidence(state, 'bp', 'rubric-passed', 'second', day(0));
    expect(state.bp.level).toBe('mastered');
    expect(state.bp.last_reinforced).toBe('2026-07-10');
  });

  it('reports a deferral through applyEvidenceOutcome, and only a real one', () => {
    const first = applyEvidenceOutcome({}, 'bp', 'explained-correctly', 'a', day(0));
    expect(first.promotionDeferred).toBe(false);
    const second = applyEvidenceOutcome(first.state, 'bp', 'explained-correctly', 'b', day(0));
    expect(second.promotionDeferred).toBe(true);
    expect(second.state.bp.level).toBe('exposed');
    // Explained on a page already AT its ceiling is a no-op, not a deferral: nothing was withheld.
    const atCeiling = applyEvidenceOutcome({ bp: m('practicing', '2026-07-09') }, 'bp', 'explained-correctly', 'c', day(0));
    expect(atCeiling.promotionDeferred).toBe(false);
    // And a capped no-op does not burn the day's rung: applied can still climb to mastered.
    const then = applyEvidenceOutcome(atCeiling.state, 'bp', 'applied-correctly', 'd', day(0));
    expect(then.state.bp.level).toBe('mastered');
  });

  it('the explained-correctly ceiling at practicing still holds across days', () => {
    let state: StudentState = {};
    for (let i = 0; i < 5; i++) state = applyEvidence(state, 'bp', 'explained-correctly', `r${i}`, day(i));
    expect(state.bp.level).toBe('practicing');
  });

  it('a legacy page with no last_promoted field climbs normally and gets the field stamped', () => {
    const legacy: StudentState = { bp: m('exposed', '2026-07-01') };
    expect('last_promoted' in legacy.bp).toBe(false);
    const next = applyEvidence(legacy, 'bp', 'explained-correctly', 'ok', day(0));
    expect(next.bp.level).toBe('practicing');
    expect(next.bp.last_promoted).toBe('2026-07-10');
    // A page that never climbs does not grow the field: legacy files serialise as before.
    const noClimb = applyEvidence(legacy, 'bp', 'misconception', 'x', day(0), 'x');
    expect('last_promoted' in noClimb.bp).toBe(false);
  });

  it('exposed neither spends nor is blocked by the rung: present, then grade, in one sitting', () => {
    let state = applyEvidence({}, 'bp', 'exposed', 'presented', day(0));
    expect(state.bp.last_promoted).toBeUndefined();
    state = applyEvidence(state, 'bp', 'explained-correctly', 'answered the check', day(0));
    expect(state.bp.level).toBe('practicing');
    state = applyEvidence(state, 'bp', 'exposed', 're-read', day(0));
    expect(state.bp.level).toBe('practicing'); // exposed behaves as before
  });

  describe('struggled interplay', () => {
    it('a demotion that lowers the page gives the rung back: promote, fail, recover is net zero', () => {
      let state: StudentState = { bp: m('exposed', '2026-07-01') };
      state = applyEvidence(state, 'bp', 'explained-correctly', 'easy check', day(0));
      expect(state.bp.level).toBe('practicing');
      state = applyEvidence(state, 'bp', 'struggled', 'hard check', day(0));
      expect(state.bp.level).toBe('exposed');
      expect(state.bp.last_promoted).toBeUndefined();
      state = applyEvidence(state, 'bp', 'explained-correctly', 'second try', day(0));
      expect(state.bp.level).toBe('practicing'); // recovered, still only one rung above the morning
      state = applyEvidence(state, 'bp', 'explained-correctly', 'third', day(0));
      expect(state.bp.level).toBe('practicing');
    });

    it('a struggled that cannot lower anything (exposed floor) does not reopen the day', () => {
      let state: StudentState = {};
      state = applyEvidence(state, 'bp', 'applied-correctly', 'a', day(0)); // unseen -> exposed
      state = applyEvidence(state, 'bp', 'struggled', 'b', day(0)); // floor: no-op
      state = applyEvidence(state, 'bp', 'applied-correctly', 'c', day(0));
      expect(state.bp.level).toBe('exposed');
      expect(state.bp.last_promoted).toBe('2026-07-10');
    });

    it('struggled never sets the mark, and a promotion can happen on the next day regardless', () => {
      let state = applyEvidence({}, 'bp', 'struggled', 'lost', day(0)); // unseen -> exposed
      expect(state.bp.last_promoted).toBeUndefined();
      state = applyEvidence(state, 'bp', 'explained-correctly', 'got it', day(1));
      expect(state.bp.level).toBe('practicing');
    });
  });
});
