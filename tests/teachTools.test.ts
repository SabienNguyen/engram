import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Ctx } from '../src/server/context.js';
import { registerGraphTools } from '../src/server/graphTools.js';
import { registerTeachTools } from '../src/server/teachTools.js';
import { FakeProvider } from '../src/embeddings/provider.js';

let client: Client;
let root: string;

async function call(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { type: string; text: string }[])[0].text;
  return { data: res.isError ? undefined : JSON.parse(text), text, isError: !!res.isError };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'lw-teach-'));
  mkdirSync(join(root, 'pages'), { recursive: true });
  mkdirSync(join(root, 'raw'), { recursive: true });
  mkdirSync(join(root, 'students'), { recursive: true });
  writeFileSync(join(root, 'pages', 'derivatives.md'), '---\ntitle: Derivatives\ndifficulty: 1\n---\nrates of change');
  writeFileSync(join(root, 'pages', 'chain-rule.md'), '---\ntitle: Chain Rule\nprereqs: [derivatives]\ndifficulty: 2\n---\ncomposed derivatives');
  writeFileSync(join(root, 'raw', 'lecture.md'), 'Today we cover the chain rule and gradients.');
  const server = new McpServer({ name: 'engram-test', version: '0.0.0' });
  const ctx = new Ctx(root, new FakeProvider());
  registerGraphTools(server, ctx);
  registerTeachTools(server, ctx);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([client.connect(ct), server.connect(st)]);
});

/** One rung per UTC day means a test cannot walk a page unseen -> practicing in one sitting, so tests
 *  that need a KNOWN page seed the standing a learner would carry in from an earlier day. */
function seedExposed(slug: string): void {
  writeFileSync(join(root, 'students', 'sabien.json'), JSON.stringify({
    [slug]: { level: 'exposed', evidence: [], misconceptions: [], last_reinforced: '2026-01-01' },
  }));
}

describe('teach tools', () => {
  it('compile_source returns source + contract, errors on missing file', async () => {
    const { data } = await call('compile_source', { file: 'lecture.md' });
    expect(data.source).toContain('chain rule');
    expect(data.instructions).toContain('write_page');
    expect(data.existingPages.map((p: any) => p.slug)).toContain('chain-rule');
    expect((await call('compile_source', { file: 'nope.md' })).isError).toBe(true);
  });

  it('paths: create validates page existence, then read/list', async () => {
    const bad = await call('create_path', { slug: 'p', title: 'P', pages: ['nope'], narrative: 'x' });
    expect(bad.isError).toBe(true);
    await call('create_path', { slug: 'calc', title: 'Calc Trail', pages: ['derivatives', 'chain-rule'], narrative: 'From zero to chain rule.' });
    expect((await call('list_paths', {})).data).toHaveLength(1);
    expect((await call('read_path', { slug: 'calc' })).data.pages).toEqual(['derivatives', 'chain-rule']);
  });

  it('record_evidence updates state; get_student_state reflects it', async () => {
    const rec = await call('record_evidence', {
      student: 'sabien', slug: 'derivatives', kind: 'explained-correctly', note: 'nailed limits framing',
    });
    expect(rec.data.level).toBe('exposed'); // unseen -> one above = exposed
    const state = await call('get_student_state', { student: 'sabien' });
    expect(state.data.derivatives.evidenceCount).toBe(1);
    expect((await call('record_evidence', { student: 's', slug: 'nope', kind: 'exposed', note: 'x' })).isError).toBe(true);
  });

  it('get_student_state returns per-page detail with evidence notes when a slug is given', async () => {
    await call('record_evidence', {
      student: 'sabien', slug: 'derivatives', kind: 'explained-correctly', note: 'nailed limits framing',
    });
    const state = await call('get_student_state', { student: 'sabien', slug: 'derivatives' });
    expect(state.data.detail.evidence.map((e: any) => e.note)).toContain('nailed limits framing');
    expect(state.data.detail.level).toBeDefined();
    const unknown = await call('get_student_state', { student: 'sabien', slug: 'nope' });
    expect(unknown.data.detail).toBeNull();
  });

  // The detail object must be self-contained: a consumer asking for one slug's detail (the page
  // reader) gets the same decay countdown the top-level map carries, so it never re-derives the
  // window from level + last_reinforced.
  it('per-slug detail carries the decay countdown (days_left, slipped) matching the top-level map', async () => {
    await call('record_evidence', {
      student: 'sabien', slug: 'derivatives', kind: 'applied-correctly', note: 'ran it',
    });
    const state = await call('get_student_state', { student: 'sabien', slug: 'derivatives' });
    expect(state.data.detail).toHaveProperty('days_left');
    expect(state.data.detail).toHaveProperty('slipped');
    expect(state.data.detail.days_left).toBe(state.data.derivatives.days_left);
    expect(state.data.detail.slipped).toBe(state.data.derivatives.slipped);
  });

  it('record_evidence says plainly when a promotion was deferred, and the level stays put', async () => {
    const first = await call('record_evidence', { student: 'sabien', slug: 'derivatives', kind: 'applied-correctly', note: 'a' });
    expect(first.data.level).toBe('exposed'); // unseen -> exposed
    expect(first.data.note).toBeUndefined();
    expect(first.data.promotionDeferred).toBeUndefined();
    const second = await call('record_evidence', { student: 'sabien', slug: 'derivatives', kind: 'applied-correctly', note: 'b' });
    expect(second.data.level).toBe('exposed');
    expect(second.data.promotionDeferred).toBe(true);
    expect(second.data.note).toBe('recorded; level unchanged, already promoted today');
    // Recorded all the same.
    const detail = await call('get_student_state', { student: 'sabien', slug: 'derivatives' });
    expect(detail.data.detail.evidence).toHaveLength(2);
  });

  it('a student file written before last_promoted existed still takes evidence', async () => {
    seedExposed('derivatives'); // no last_promoted key
    const r = await call('record_evidence', { student: 'sabien', slug: 'derivatives', kind: 'explained-correctly', note: 'a' });
    expect(r.data.level).toBe('practicing');
    expect(r.data.promotionDeferred).toBeUndefined();
  });

  it('next_lessons suggests frontier work for a fresh student', async () => {
    seedExposed('derivatives');
    await call('record_evidence', { student: 'sabien', slug: 'derivatives', kind: 'explained-correctly', note: 'a' });
    // derivatives now practicing => chain-rule unlocked
    const { data } = await call('next_lessons', { student: 'sabien' });
    expect(data.lessons.map((s: any) => s.slug)).toContain('chain-rule');
    expect(data.note).toBeUndefined();
  });

  it('next_lessons resolves a goal named in natural form, not only as an exact slug', async () => {
    // The tutor calls this at session start with a goal that often carries the learner's own
    // phrasing. "Chain Rule" must reach the page "chain-rule" (whose unmet prereq is derivatives),
    // the same slugify every other page-referencing tool applies — a 404 here silently drops the
    // whole goal-directed prereq walk.
    const titled = await call('next_lessons', { student: 'sabien', goal: 'Chain Rule' });
    expect(titled.isError).toBe(false);
    expect(titled.data.lessons.map((s: any) => s.slug)).toContain('derivatives');
    // A goal that genuinely names no page still errors, now against the slugified form.
    expect((await call('next_lessons', { student: 'sabien', goal: 'no such topic' })).isError).toBe(true);
  });

  it('working_set answers over the wire: evidence seeds first, then tagged 1-hop neighbors', async () => {
    await call('record_evidence', { student: 'sabien', slug: 'derivatives', kind: 'explained-correctly', note: 'a' });
    const { data } = await call('working_set', { student: 'sabien' });
    expect(data.generatedAt).toBeDefined();
    // chain-rule reaches derivatives via its prereq edge — the INBOUND direction from the seed.
    expect(data.members.map((m: any) => [m.slug, m.why])).toEqual([
      ['derivatives', 'recent-evidence'],
      ['chain-rule', 'neighbor:derivatives'],
    ]);
    expect((await call('working_set', { student: 'nobody' })).data.members).toEqual([]);
  });

  it('find_analogies returns known neighbors', async () => {
    seedExposed('derivatives');
    await call('record_evidence', { student: 'sabien', slug: 'derivatives', kind: 'explained-correctly', note: 'a' });
    const { data } = await call('find_analogies', { student: 'sabien', slug: 'chain-rule' });
    expect(data.analogies.map((a: any) => a.slug)).toEqual(['derivatives']);
  });

  // A corrupt student file (bad JSON, or a hand-edited traversal name that slipped past an older
  // client) must fail the same way every other bad-input case in this file does: an error result
  // reaches the caller, not an unhandled rejection at the protocol level.
  it('get_student_state on a corrupt student file returns an error result, not a thrown rejection', async () => {
    writeFileSync(join(root, 'students', 'broken.json'), '{ this is not valid json');
    const res = await call('get_student_state', { student: 'broken' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('broken');
  });

  it('record_evidence rejects a whitespace-only misconception instead of storing it raw', async () => {
    const res = await call('record_evidence', {
      student: 'sabien', slug: 'derivatives', kind: 'misconception', note: 'said something confused', misconception: '   ',
    });
    expect(res.isError).toBe(true);
  });
});
