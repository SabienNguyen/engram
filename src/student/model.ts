import {
  DECAY, LEVELS, STABILITY,
} from '../types.js';
import type {
  EvidenceKind, MasteryLevel, PageMastery, StudentState,
} from '../types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function idx(l: MasteryLevel): number {
  return LEVELS.indexOf(l);
}

function daysSince(iso: string, now: Date): number {
  return (now.getTime() - new Date(iso + 'T00:00:00Z').getTime()) / DAY_MS;
}

/** Sameness for misconception text: equality after trim + lowercase + internal-whitespace
 *  collapse. Two voicings of the same confusion — different case, stray spaces — are the same
 *  entry; one confusion that happens to contain another's words as a substring is NOT (was: any
 *  containment either way counted as "same", which merged 'off by one' with 'off by one in the
 *  loop bound' and dropped 'sign error when integrating by parts' as an already-known 'sign
 *  error'). Empty/whitespace-only normalises to '', which the caller must reject before this ever
 *  matches — see the `resolves` guard below. */
function normalize(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Does this page's current standing rest on a rubric verdict? True when the most recent
 *  level-raising evidence is 'rubric-passed' — i.e. nothing mechanical or explanatory has
 *  reconfirmed the page since a model's rubric judgment last held it up. */
function restsOnRubric(m: PageMastery): boolean {
  for (let i = m.evidence.length - 1; i >= 0; i--) {
    const k = m.evidence[i].kind;
    if (k === 'applied-correctly' || k === 'explained-correctly') return false;
    if (k === 'rubric-passed') return true;
  }
  return false;
}

/** The BASE decay window for a page's stored level, before per-item stability. mastered gets the
 *  long window; practicing splits on whether it rests on a rubric verdict (shorter). unseen/exposed
 *  have no standing to lose, so null. The single place the level→window mapping lives; everything
 *  else derives from here so the three exported functions can never drift apart. */
function baseWindow(m: PageMastery): number | null {
  if (m.level === 'mastered') return DECAY.masteredDays;
  if (m.level === 'practicing') return restsOnRubric(m) ? DECAY.rubricDays : DECAY.practicingDays;
  return null;
}

/** FSRS-style memory strength as a multiplier on `base`. Walks the evidence oldest→newest
 *  counting SPACED successful reinforcements: a success (applied/explained/rubric) grows the streak
 *  only when it landed at least `minSpacingFraction` of `base` after the previous
 *  reinforcement — recalling after a real gap is what consolidates memory, so same-day cramming is
 *  logged but earns no extra window. A lapse (a 'struggled' demotion or a fresh 'misconception')
 *  resets the streak to zero: stability the learner has stopped demonstrating is not kept on the
 *  books. A bare 'exposed' encounter is neutral — neither a success nor a lapse nor an anchor.
 *  Returns 1 (base window) for a page with zero or one spaced success; grows by `growth` per spaced
 *  success beyond the first, capped at `maxFactor`. */
function stabilityFactor(m: PageMastery, base: number): number {
  const minGap = STABILITY.minSpacingFraction * base;
  let streak = 0;
  let lastAnchorMs: number | null = null; // last reinforcement we measure spacing from
  for (const e of m.evidence) {
    const t = new Date(e.date + 'T00:00:00Z').getTime();
    if (e.kind === 'applied-correctly' || e.kind === 'explained-correctly' || e.kind === 'rubric-passed') {
      const gap = lastAnchorMs === null ? Infinity : (t - lastAnchorMs) / DAY_MS;
      if (gap >= minGap) streak++; // a spaced recall strengthens; a crammed repeat does not
      lastAnchorMs = t; // either way it is the new reference point for the NEXT one
    } else if (e.kind === 'struggled' || e.kind === 'misconception') {
      streak = 0; // a lapse wipes accumulated stability back to the base window
      if (e.kind === 'struggled') lastAnchorMs = t; // struggled re-anchors (it restarts the clock);
      // a misconception does not re-anchor — it changes no standing and keeps the existing clock.
    }
    // 'exposed': neutral, skipped entirely.
  }
  return Math.min(STABILITY.growth ** Math.max(0, streak - 1), STABILITY.maxFactor);
}

/** Every base window a standing can rest on, i.e. every non-null value `baseWindow` returns.
 *  stabilityWindow ratchets across these; baseWindow stays the only thing that picks one.
 *
 *  Derived from DECAY rather than hand-listed: a new key left out of a hand-written list empties
 *  stabilityWindow's filter, Math.max() of nothing is -Infinity, and every page silently reports
 *  no window left and decays a rung on every read. A wrong number here is not a wrong number, it
 *  is the whole vault quietly rotting. */
const BASE_WINDOWS = Object.values(DECAY).filter((d): d is number => typeof d === 'number');

/** This page's ACTUAL decay window: its base window stretched by per-item stability. The one helper
 *  effectiveLevel/decayDaysLeft/daysOverdue all read, so a well-reinforced page and a barely-reached
 *  one are treated consistently everywhere. null when there is no standing to decay.
 *
 *  Monotone in the base window on purpose: we take the best window any base up to this page's own
 *  earns, not only its own. stabilityFactor re-judges the WHOLE history against
 *  `minSpacingFraction * base`, so WIDENING the base retroactively reclassifies past gaps as
 *  cramming. Six explanations ten days apart hold a practicing page at the 4x ceiling, due on day
 *  134; the applied pass on day 60 that earns 'mastered' re-based the same log against an 18-day
 *  gap, collapsed the streak from 7 to 1 and pulled the next review in to day 105 — the reward for
 *  reaching the top of the scale was being asked to review it 29 days sooner. Same wipe one rung
 *  lower, where an explanation moves a rubric-held page off the 14-day base onto the 21-day one
 *  (day 86 -> day 57). A narrower base's window is a floor, never a ceiling: WIDENING the base can
 *  only lengthen the result.
 *
 *  Not a claim that standing never decays faster — `rubric-passed` deliberately narrows the base
 *  from 21 to 14 (see applyEvidence), and that still pulls the next review in. What this fixes is
 *  the case where the base got WIDER and the window shrank anyway. */
function stabilityWindow(m: PageMastery): number | null {
  const base = baseWindow(m);
  if (base === null) return null;
  return Math.max(...BASE_WINDOWS.filter((b) => b <= base).map((b) => b * stabilityFactor(m, b)));
}

export function effectiveLevel(m: PageMastery | undefined, now: Date): MasteryLevel {
  if (!m) return 'unseen';
  const window = stabilityWindow(m);
  if (window === null || daysSince(m.last_reinforced, now) <= window) return m.level;
  // One rung down: mastered→practicing, practicing→exposed (the same single-step decay as before,
  // now on the stability-adjusted window). exposed/unseen returned null above, so this is exhaustive.
  return m.level === 'mastered' ? 'practicing' : 'exposed';
}

export function isKnown(level: MasteryLevel): boolean {
  return level === 'practicing' || level === 'mastered';
}

/**
 * Days until this page's standing decays a rung, using the SAME stability-adjusted window
 * effectiveLevel applies — the memory layer reporting its own expiry, so no consumer re-derives
 * the window and silently promises 21 days to a page that rots in 14 (or 33 to one a learner has
 * re-earned).
 *
 * null when nothing is decaying: unseen/exposed pages have no standing to lose, and a page that
 * has ALREADY slipped (level > effective) has no countdown left — `slipped` is the caller's
 * signal there, computable from the two levels it already has.
 */
export function decayDaysLeft(m: PageMastery | undefined, now: Date): number | null {
  if (!m) return null;
  const window = stabilityWindow(m);
  if (window === null) return null;
  const left = Math.ceil(window - daysSince(m.last_reinforced, now));
  return left > 0 ? left : null;
}

/**
 * How many days a page has sat PAST its decay window — the review-queue urgency signal. Uses the
 * same stability-adjusted window as effectiveLevel/decayDaysLeft, so a page held up by explanation
 * (short window) reads as more overdue than a mastered page (long window) at the same staleness,
 * and a well-drilled page reads as LESS overdue than a barely-reached one — exactly the priority the
 * queue should reflect. Negative or ~0 for a page that has not slipped yet (those aren't in the
 * queue); 0 for unseen/exposed, which have no window.
 */
export function daysOverdue(m: PageMastery | undefined, now: Date): number {
  if (!m) return 0;
  return daysSince(m.last_reinforced, now) - (stabilityWindow(m) ?? 0);
}

export interface EvidenceOutcome {
  state: StudentState;
  /** True when positive evidence WOULD have raised the level but the page had already climbed a rung
   *  today, so it was recorded and the level held. Callers that talk to a tutor must surface this:
   *  a tutor told only the resulting level can still announce a promotion it never got. */
  promotionDeferred: boolean;
}

export function applyEvidence(
  state: StudentState,
  slug: string,
  kind: EvidenceKind,
  note: string,
  now: Date,
  misconception?: string,
  resolves?: string
): StudentState {
  return applyEvidenceOutcome(state, slug, kind, note, now, misconception, resolves).state;
}

/** applyEvidence plus what happened to the level (see EvidenceOutcome). Same transition, same rules. */
export function applyEvidenceOutcome(
  state: StudentState,
  slug: string,
  kind: EvidenceKind,
  note: string,
  now: Date,
  misconception?: string,
  resolves?: string
): EvidenceOutcome {
  const today = now.toISOString().slice(0, 10);
  const prev: PageMastery = state[slug] ?? {
    level: 'unseen', evidence: [], misconceptions: [], last_reinforced: today,
  };
  // Resolving a misconception: the learner DEMONSTRATED the confusion no longer holds, and the
  // tutor names which one. Matched by substring (case-insensitive) because the tutor is quoting a
  // note it may not have verbatim; removing only the first match keeps a second, similar
  // misconception alive rather than clearing both on one demonstration. Without this, a recorded
  // misconception outlives its own repair and returns in every future session plan.
  //
  // Guarded on a non-empty trimmed needle: `''.includes('')` is true, so an unguarded whitespace
  // `resolves` matched misconceptions[0] on ANY call and deleted it while logging a false repair
  // — evidence that named no misconception silently erased whichever one happened to be first.
  let misconceptions = [...prev.misconceptions];
  let resolvedText: string | undefined;
  // The entry NAMED wins over one that merely contains the words: record keeps 'sign error' and
  // 'sign error when integrating by parts' as two beliefs, so a first-substring match here deleted
  // whichever happened to come first and logged a repair of the wrong one. Containment stays as
  // the fallback, because a tutor resolving a long misconception usually quotes part of it.
  const resolveNeedle = resolves === undefined ? '' : normalize(resolves);
  if (resolveNeedle) {
    const exact = misconceptions.findIndex((m) => normalize(m) === resolveNeedle);
    const i = exact >= 0 ? exact : misconceptions.findIndex((m) => {
      const have = normalize(m);
      return have.includes(resolveNeedle) || resolveNeedle.includes(have);
    });
    if (i >= 0) [resolvedText] = misconceptions.splice(i, 1);
  }
  // Sameness here is exact equality after trim/lowercase/whitespace-collapse (see `normalize`),
  // NOT substring containment — containment previously conflated "the same confusion, reworded"
  // with "one confusion's words happen to appear inside another's", which silently dropped
  // 'sign error when integrating by parts' as an already-known 'sign error'. A learner who voices
  // one wrong belief across several sittings still must not collect identical ⚠ entries — seen
  // live, four copies of one sentence — which the graph marker, the page panel and the repair
  // queue all read, scheduling the same repair again and again. The EVIDENCE log still gets a row
  // per voicing; only the standing list is deduped.
  if (misconception) {
    const needle = normalize(misconception);
    const already = misconceptions.some((m) => normalize(m) === needle);
    if (!already) misconceptions = [...misconceptions, misconception];
  }
  // Heal what the dedupe above was added too late to prevent, using the SAME exact-match sameness
  // rule — a healing pass that fell back to substring containment would collapse a legitimately
  // distinct pair like 'off by one' / 'off by one in the loop bound' the moment either landed
  // through the add path above. Dedupe on WRITE leaves a vault that already collected duplicates
  // carrying them forever — a live vault still holds the same sentence twice — and every surface
  // that reads this list (the graph marker, the page panel, the repair queue) shows the confusion
  // twice and schedules its repair twice. Collapsing the whole list on any write means a page
  // self-heals the next time it earns evidence, with no migration.
  misconceptions = misconceptions.filter((m, i) => !misconceptions.some(
    (other, j) => j < i && normalize(other) === normalize(m),
  ));
  const from = effectiveLevel(state[slug], now);

  let level: MasteryLevel = from;
  let promotionDeferred = false;
  let promotedToday = false;
  let clearPromotion = false;
  if (kind === 'exposed') level = LEVELS[Math.max(idx(from), idx('exposed'))];
  else if (kind === 'explained-correctly' || kind === 'applied-correctly' || kind === 'rubric-passed') {
    // Both step exactly one rung — anti-inflation, unchanged.
    //
    // The CEILING is the new part: explaining alone stops at 'practicing'. 'mastered' is the only
    // claim this model makes that a learner would quote to someone else, and it should mean a
    // machine confirmed the work, not that a model was satisfied by a description of it. The
    // harness enforces the other half of the same rule (src/server/grading.ts's capApplied: only
    // mechanically-verified grading may emit 'applied-correctly' at all), so the two together mean
    // 'mastered' is reachable only through a real test suite, numeric equivalence, or an exact
    // expected value.
    //
    // Deliberately NOT a change to progression. isKnown() is true at 'practicing', so prereq
    // gating, frontier selection, nextLessons and path progress all behave exactly as before — a
    // learner can still work through an entire syllabus on explanation alone. What changes is that
    // the top of the scale is no longer available for it.
    //
    // The visible consequence, which is the point: 'practicing' decays after
    // DECAY.practicingDays (21) rather than DECAY.masteredDays (45), so a page held up by
    // explanation alone returns to the review queue about twice as often as one backed by an
    // exercise. That is the signal — you can describe this, you have never done it — and it costs
    // no new machinery.
    //
    // Known limitation, accepted rather than hidden: subjects with no applied block available
    // (nothing mechanical can currently check history, law, or literature) can never reach
    // 'mastered'. The honest fix is to say so in the UI, not to quietly exempt them — a per-subject
    // exemption registry would be the same hand-authoring bottleneck it is meant to relieve.
    // The ceiling caps the BUMP; it must never pull anyone down. Without the outer max(), a learner
    // who reached 'mastered' by doing the work and then explained it was demoted to 'practicing' —
    // punished for having talked about something they had already proved. (Caught by the
    // "does not push anyone DOWN" case in tests/student.test.ts, which failed against the obvious
    // one-line version of this.)
    // 'rubric-passed' shares the explanation ceiling: a rubric is a model judging produced work,
    // which is MORE than explaining and still not a machine's confirmation — so it advances a
    // learner the same one rung, stops at 'practicing', and (see effectiveLevel) decays faster.
    const ceiling = kind === 'applied-correctly' ? idx('mastered') : idx('practicing');
    level = LEVELS[Math.max(idx(from), Math.min(idx(from) + 1, ceiling))];
    // ONE POSITIVE RUNG PER PAGE PER UTC DAY, for every writer. Without it three applied-correctly
    // in one sitting took a page unseen -> mastered, and two explained-correctly took it unseen ->
    // practicing (known, so dependents unlock): the cost of 'mastered' was three calls, not three
    // days of retention. The evidence is still LOGGED and still counts for stability and
    // last_reinforced (stabilityFactor already refuses to credit crammed repeats), it just cannot
    // lift the level a second time today. Only a level-raising positive sets the mark, so a ceiling
    // no-op (explained on a practicing page) never burns the day's one rung.
    //
    // Detected with an explicit `last_promoted` date, NOT re-derived from the evidence log: the log
    // cannot tell "this entry raised the level" from "this entry was capped" without replaying
    // every rule and every decay window, and a replay that drifts from the live rules would
    // silently allow or deny promotions. The field is optional, so a legacy file (no field) simply
    // reads as "never promoted today"; the first day after upgrade can still climb once per
    // writer-sequence, after which the field is stamped. `exposed` neither sets nor is gated by it
    // (presenting a concept, then grading the learner on it, is one honest sitting).
    if (idx(level) > idx(from)) {
      if (prev.last_promoted === today) {
        level = from;
        promotionDeferred = true;
      } else promotedToday = true;
    }
  } else if (kind === 'struggled') {
    level = LEVELS[Math.max(idx(from) - 1, idx('exposed'))];
    // A demotion that actually lowers the page gives the day's rung back: promote, struggle,
    // recover is net zero for the day, and refusing the recovery would punish a learner for
    // failing a harder check right after passing an easier one. A struggled that cannot lower
    // anything (already at the exposed floor) clears nothing, or `applied, struggled, applied`
    // would walk unseen -> practicing in one sitting.
    if (idx(level) < idx(from)) clearPromotion = true;
  }
  // 'misconception': level unchanged

  // last_reinforced is the date the CURRENT standing was established, and it drives decay. A kind
  // that RE-CONFIRMS the standing restarts it — the demonstrative kinds (applied/explained/rubric,
  // and 'struggled' whose demoted level starts its clock at the demotion) do, even when the level
  // is capped or unchanged, because the learner did gradable work. Two kinds do NOT re-confirm and
  // so keep the existing clock:
  //   - 'misconception' changes no level and demonstrates the OPPOSITE of standing — resetting the
  //     clock for it meant recording a learner's confusion extended the system's trust in their
  //     mastery by a whole fresh decay window (caught by a live session-plan audit: a practicing
  //     page a day from review would have earned 21 more days of credit from a misconception note).
  //   - a bare 'exposed' that does NOT raise the level (the page was already ≥ exposed) is an
  //     ENCOUNTER, not a confirmation: a re-read, a partial pronounce, watched-only code rungs. It
  //     changes no standing, so — by the very same principle above — it must not refresh the decay
  //     window and hand a mastered page 45 more days the learner never re-earned. (Only unseen ->
  //     exposed raises the level, and 'exposed' has no decay clock of its own anyway, so this bites
  //     exactly the practicing/mastered case where it should.)
  const reconfirmsStanding = !(kind === 'misconception' || (kind === 'exposed' && idx(level) === idx(from)));
  const reinforced = reconfirmsStanding ? today : prev.last_reinforced;

  // Carry the mark forward untouched unless this call set or cleared it. Omitted (not undefined)
  // when absent so a legacy page serialises exactly as before.
  const last_promoted = promotedToday ? today : clearPromotion ? undefined : prev.last_promoted;

  return {
    state: {
      ...state,
      [slug]: {
        level,
        evidence: [...prev.evidence, { date: today, kind, note, ...(resolvedText ? { resolved: resolvedText } : {}) }],
        misconceptions,
        last_reinforced: reinforced,
        ...(last_promoted !== undefined ? { last_promoted } : {}),
      },
    },
    promotionDeferred,
  };
}
