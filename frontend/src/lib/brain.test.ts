import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ calls: [] as [string, Record<string, unknown>][], reply: (_c: string, _a: Record<string, unknown>): unknown => undefined }));
vi.mock('@tauri-apps/api/core', () => ({
  Channel: class { onmessage = (_: unknown) => {}; },
  invoke: async (c: string, a: Record<string, unknown>) => (native.calls.push([c, a]), native.reply(c, a)),
}));

import { answer, copyPcKeys, forgetPaidPcKeys, gemmaArgs, keyOwner, pcKeys, routes, sseText, tryKey, warmGemma, why, type Route } from './brain';
import { loadLink } from './phone';

const NV = `nvapi-${'a'.repeat(40)}`;
const OR = `sk-or-v1-${'b'.repeat(40)}`;
const GO = `AQ.${'c'.repeat(40)}`;
const CL = `sk-ant-api03-${'e'.repeat(40)}`;
const OA = `sk-proj-${'f'.repeat(40)}`;
const link = { ...loadLink(), cloudKey: '' };
const ask = [
  { role: 'system', content: 'rules' },
  { role: 'user', content: 'What is this?' },
];
const names = (r: Route[]) => r.map((x) => x.name);
type Out = { onData: { onmessage: (m: unknown) => void } };
const sse = (t: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}`;
const all = async (r: Route, s = new AbortController().signal) => {
  let out = '';
  for await (const t of answer(r, ask, null, s)) out += t;
  return out;
};

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  native.calls = [];
  native.reply = () => undefined;
});
afterEach(() => vi.unstubAllGlobals());

describe('which brain answers', () => {
  it('ignores legacy PC and phone provider keys', () => {
    const r = routes({ ...link, nvidia: NV }, { nvidia: 'pc-nv', openrouter: 'pc-or' }, ask, null, false);
    expect(names(r)).toEqual([]);
  });
  it('uses only local Gemma when it is installed', () => {
    expect(names(routes({ ...link, nvidia: NV }, {}, ask, null, true))).toEqual(['Gemma']);
    expect(names(routes({ ...link, nvidia: NV, gemmaFirst: true }, {}, ask, null, true))).toEqual(['Gemma']);
    expect(names(routes(link, {}, ask, null, true))).toEqual(['Gemma']);
    expect(routes(link, {}, ask, null, false)).toEqual([]);
  });
  it('does not add a hosted route for pictures', () => {
    expect(routes(link, { openrouter: OR }, ask, 'data:image/jpeg;base64,x', false)).toEqual([]);
  });
});

it.each([[NV, 'nvidia'], [` ${OR}\n`, 'openrouter'], [GO, 'google'], [`AIza${'d'.repeat(35)}`, 'google'], [CL, 'claude'], [OA, 'openai'], [`sk-ant-admin01-${'e'.repeat(40)}`, null], ['sk-proj-123', null], ['hello', null], ['', null]])('knows whose key it is: %s', (k, want) =>
  expect(keyOwner(k)).toBe(want),
);

describe('the PC’s keys', () => {
  it('does not request or copy provider keys from a linked PC', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    expect(await copyPcKeys('https://pc.tail1.ts.net', 'pair')).toBe(false);
    expect(f).not.toHaveBeenCalled();
    expect(pcKeys()).toEqual({});
  });

});

describe('answers', () => {
  const nvidia = (): Route => ({ name: 'NVIDIA', url: 'https://integrate.api.nvidia.com/v1/chat/completions', key: NV, body: {} });
  it('refuses legacy hosted routes without making a request', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    await expect(all(nvidia())).rejects.toThrow('External provider requests are disabled');
    expect(f).not.toHaveBeenCalled();
  });
});

it('Gemma gets the rules, the last lines of the talk, and the picture', () => {
  const talk = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i}` }));
  const a = gemmaArgs([ask[0], ...talk, ask[1]], 'data:image/jpeg;base64,QUJD');
  expect(a).toMatchObject({ system: 'rules', ask: 'What is this?', image: 'QUJD' });
  expect(a.turns.map((t) => t.text)).toEqual(['12', '13', '14', '15', '16', '17', '18', '19']);
});

it('does not create a Google route, even when a legacy key is present', () => {
  const [r] = routes({ ...link, google: GO }, {}, ask, 'data:image/jpeg;base64,x', false, { max_tokens: 300 });
  expect(r).toBeUndefined();
});

it('legacy provider keys never create hosted phone routes', () => {
  const other = { base: 'https://api.deepseek.com/v1', key: 'ds', model: 'x' };
  const all = { ...link, claude: CL, openai: OA, nvidia: NV, cloudKey: 'mine' };
  const got = (more: object) => [...new Set(names(routes({ ...all, ...more }, { claude: CL, openai: OA, openrouter: OR, other }, ask, null, true)))];
  expect(got({})).toEqual(['Gemma']);
  expect(got({ paid: 'claude' })).toEqual(['Gemma']);
  expect(got({ paid: 'other' })).toEqual(['Gemma']);
  expect(got({ off: ['nvidia'] })).toEqual(['Gemma']);
  expect(why('Gemma', new Error('offline'))).toMatch(/Link your PC for Codex/);
});

it('does not create paid provider routes', () => {
  const extra = { temperature: 0.6, max_tokens: 300 };
  const other = { base: 'https://api.anthropic.com/v1', key: CL, model: 'claude-haiku-5-5' };
  for (const paid of ['claude', 'openai', 'other'] as const)
    expect(routes({ ...link, claude: CL, openai: OA, nvidia: NV, paid }, { other }, ask, null, false, extra)).toEqual([]);
});

it('loads Gemma early only when it will be the one to answer', async () => {
  let g = { state: 'ready', done: 1, lowMemory: false };
  native.reply = (c) => (c.endsWith('|gemmastatus') ? g : undefined);
  const warmed = async (l: typeof link) => {
    native.calls = [];
    await warmGemma(l);
    return native.calls.some(([c]) => c.endsWith('|gemmawarm'));
  };
  vi.stubGlobal('navigator', { onLine: true });
  expect(await warmed(link)).toBe(true); // no key
  expect(await warmed({ ...link, nvidia: NV })).toBe(true);
  expect(await warmed({ ...link, nvidia: NV, gemmaFirst: true })).toBe(true);
  vi.stubGlobal('navigator', { onLine: false });
  expect(await warmed({ ...link, nvidia: NV })).toBe(true);
  g = { ...g, lowMemory: true };
  expect(await warmed(link)).toBe(false);
});

it('says what to do when it fails', async () => {
  expect(why('Gemma', new Error('offline'))).toMatch(/Link your PC for Codex/);
  expect(() => sseText('data: {"error":{"message":"overloaded"}}')).toThrow('overloaded');
  expect(await tryKey(link, 'nvidia', NV)).toMatch(/disabled on the phone/);
});
