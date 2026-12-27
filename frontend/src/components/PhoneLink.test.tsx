import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
  Channel: class {
    onmessage = (_: unknown) => {};
  },
  invoke: async () => ({ state: 'none', done: 0, lowMemory: false }),
}));
vi.mock('./PhoneVision', () => ({ CAM_CSS: '', openCam: vi.fn() }));

import { loadLink } from '../lib/phone';
import { PhoneLinkSettings, validateManualLink } from './PhoneLink';
import { PhoneSetup } from './PhoneSetup';

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => kept.set(k, v),
    removeItem: (k: string) => kept.delete(k),
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('Phone security UI', () => {
  it('rejects insecure or non-tailnet manually typed PC addresses like QR scanning does', () => {
    expect(validateManualLink('http://my-pc.tail1.ts.net', 'pair-key-1234')).toEqual({
      error: 'Use the https://…ts.net address shown on your PC.',
    });
    expect(validateManualLink('https://evil.example.com', 'pair-key-1234')).toEqual({
      error: 'Use the https://…ts.net address shown on your PC.',
    });
    expect(validateManualLink('https://my-pc.tail1.ts.net/', '  ')).toEqual({
      error: 'Enter the pairing key shown on your PC.',
    });
    expect(validateManualLink('HTTPS://MY-PC.TAIL1.TS.NET/', ' pair-key-1234 ')).toEqual({
      address: 'https://my-pc.tail1.ts.net',
      key: 'pair-key-1234',
    });
  });

  it('keeps provider keys off the phone even when legacy keys are stored', () => {
    const base = { ...loadLink(), nvidia: 'nvapi-' + 'a'.repeat(40) };
    localStorage.setItem('ultron.phone.pckeys', JSON.stringify({ paid_available: ['claude'] }));
    const withoutCopied = renderToStaticMarkup(
      <PhoneLinkSettings link={base} linked={false} onChange={vi.fn()} onSave={vi.fn()} onScan={vi.fn()} onForget={vi.fn()} />,
    );
    expect(withoutCopied).toContain('Ultron will not copy or use provider API keys on this phone.');
    expect(withoutCopied).not.toContain('Without the PC: NVIDIA');

    localStorage.setItem('ultron.phone.pckeys', JSON.stringify({ nvidia: 'pc-nv', paid_available: ['claude'] }));
    const withCopied = renderToStaticMarkup(
      <PhoneLinkSettings link={base} linked={false} onChange={vi.fn()} onSave={vi.fn()} onScan={vi.fn()} onForget={vi.fn()} />,
    );
    expect(withCopied).toContain('Ultron will not copy or use provider API keys on this phone.');
    expect(withCopied).not.toContain('NVIDIA');
  });

  it('does not offer external provider keys in phone setup', () => {
    localStorage.setItem('ultron.phone.pckeys', JSON.stringify({ paid_available: ['claude'] }));
    const html = renderToStaticMarkup(
      <PhoneSetup link={loadLink()} step="start" onStep={vi.fn()} onSave={vi.fn()} onScan={vi.fn()} onClose={vi.fn()} />,
    );
    expect(html).toContain('Provider keys stay there.');
    expect(html).not.toContain('AI key');
    expect(html).not.toContain('NVIDIA');
  });
});
