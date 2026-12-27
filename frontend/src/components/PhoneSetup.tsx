import { useEffect, useState } from 'react';
import { ArrowLeft, Check, KeyRound, Monitor, Smartphone, X } from 'lucide-react';
import { errorText, gemmaDelete, gemmaGet, gemmaState } from '../lib/brain';
import type { PhoneLink } from '../lib/phone';

export type SetupStep = 'start' | 'gemma';
/** Gemma's download, looked at every second. */
export function useGemma(): GemmaState | null {
  const [gemma, setGemma] = useState<GemmaState | null>(null);
  useEffect(() => {
    const look = () => void gemmaState().then(setGemma);
    look();
    const id = setInterval(look, 1000);
    return () => clearInterval(id);
  }, []);
  return gemma;
}

/** First run on the phone: three ways, none needs the others. Later the same steps are pages in Settings. */
export function PhoneSetup(p: { link: PhoneLink; step: SetupStep; onStep: (s: SetupStep) => void; onSave: (l: PhoneLink) => void; onScan: () => void; onClose: () => void }) {
  const { link, step, onStep: setStep } = p;
  const gemma = useGemma();
  const ready = (!!link.address && !!link.key) || gemma?.state === 'ready';
  return (
    <div className="pu" role="dialog" aria-modal="true" aria-label="Set up Ultron">
      <header>
        {step === 'start' ? <span /> : <button className="ph-ico" onClick={() => setStep('start')} aria-label="Back"><ArrowLeft size={24} /></button>}
        <button className="ph-ico" onClick={p.onClose} aria-label="Close setup"><X size={24} /></button>
      </header>
      {step === 'start' && (
        <>
          <h2>How should I think?</h2>
          <p>Use the Codex session on your PC, or keep the AI on this phone with Gemma.</p>
          <button className="pu-way" onClick={p.onScan}>
            <Monitor size={26} aria-hidden />
            <span><b>Link my PC</b><small>Your messages use Ultron's Codex brain on the PC. Provider keys stay there.</small></span>
          </button>
          <button className="pu-way" onClick={() => setStep('gemma')}>
            {gemma?.state === 'ready' ? <Check size={26} aria-hidden /> : <Smartphone size={26} aria-hidden />}
            <span><b>On this phone</b><small>{gemma?.state === 'ready' ? 'Ready: Google Gemma' : 'Google Gemma. Runs locally and works offline. 2.5 GB.'}</small></span>
          </button>
          <button className={ready ? 'jv-reset jv-go' : 'jv-reset'} onClick={p.onClose}>{ready ? 'Done' : 'Later'}</button>
        </>
      )}
      {step === 'gemma' && (
        <>
          <h2>Gemma on this phone</h2>
          <GemmaStep link={link} gemma={gemma} onSave={p.onSave} onDone={() => setStep('start')} />
        </>
      )}
      <style>{SETUP_CSS}</style>
    </div>
  );
}

export function GemmaStep({ link, gemma, onSave, onDone }: { link: PhoneLink; gemma: GemmaState | null; onSave: (l: PhoneLink) => void; onDone?: () => void }) {
  const [note, setNote] = useState('');
  const s = gemma?.state ?? 'none';
  const pct = Math.min(100, Math.round((gemma?.done ?? 0) * 100));
  const get = () => (setNote(''), void gemmaGet().catch((e) => setNote(errorText(e))));
  return (
    <>
      <p>Google’s Gemma model runs inside your phone. It answers and sees pictures without internet, and nothing you say leaves the phone.</p>
      {gemma?.lowMemory && s !== 'ready' && <p className="pu-warn">This phone has less than 6 GB of memory, so Gemma may be very slow or close by itself. Link your PC to use Codex instead.</p>}
      {(s === 'none' || s === 'failed') && (
        <>
          {s === 'failed' && !note && <p role="status">The download didn’t finish. Try again.</p>}
          <button className="jv-reset jv-go" onClick={get}>Download (2.5 GB, on Wi‑Fi)</button>
        </>
      )}
      {(s === 'loading' || s === 'waiting' || s === 'checking') && (
        <>
          <progress max={100} value={s === 'checking' ? 100 : pct} aria-label="Gemma download" />
          <p role="status">
            {s === 'checking' ? 'Checking the download…' : s === 'waiting' ? `Waiting for Wi‑Fi (${pct}%)` : `${pct}%. You can leave Ultron, it goes on.`}
          </p>
        </>
      )}
      {s === 'ready' && (
        <>
          <label className="pu-check">
            <input type="checkbox" checked={link.gemmaFirst} onChange={(e) => onSave({ ...link, gemmaFirst: e.target.checked })} />
            <span><b>Always use Gemma first</b><small>Use Gemma on this phone instead of sending requests to your linked PC.</small></span>
          </label>
          {onDone && <button className="jv-reset jv-go" onClick={onDone}>Done</button>}
        </>
      )}
      {s !== 'none' && s !== 'checking' && (
        <button className="jv-reset" onClick={() => void gemmaDelete()}>{s === 'ready' ? 'Remove it (frees 2.5 GB)' : 'Cancel'}</button>
      )}
      <p role="alert">{note}</p>
    </>
  );
}

export const SETUP_CSS = `
.pu{position:absolute;inset:0;z-index:11;display:flex;flex-direction:column;gap:16px;overflow-y:auto;padding:max(env(safe-area-inset-top),36px) 20px max(env(safe-area-inset-bottom),28px);background:#0d0404;color:var(--text);font:400 16px/1.45 "Geist Variable",sans-serif}
.pu>header{display:flex;justify-content:space-between;flex:none}
.pu h2{margin:0 0 -4px;font-size:32px;font-weight:300;line-height:1.15;letter-spacing:-.02em}
.pu p{margin:0;color:var(--muted)}.pu p:empty{display:none}.pu .pu-warn{color:#ffb4a0}
.pu-way{display:flex;align-items:center;gap:18px;flex:none;min-height:96px;padding:18px 20px;border:1px solid var(--edge);border-radius:28px;background:#1d0b0b;color:var(--text);text-align:left;font:inherit}
.pu-way:active{background:#2c1010}.pu-way svg{flex:none;color:var(--acc)}
.pu b{font-weight:500}.pu-way b{font-size:18px}.pu small{display:block;margin-top:2px;font-size:15px;line-height:1.4;color:var(--muted)}
.pu .jv-reset{flex:none;width:100%;min-height:52px;border:1px solid var(--edge);border-radius:26px;background:none;color:var(--text);font:500 16px "Geist Variable",sans-serif}
.pu .jv-go{border-color:var(--acc);background:color-mix(in srgb,var(--acc) 22%,transparent)}.pu .jv-reset:disabled{opacity:.5}
.pu-ai{flex:none;display:flex;flex-direction:column;gap:16px;padding:6px 20px;border:1px solid var(--edge);border-radius:28px;background:#1d0b0b}
.pu-ai>div:first-child{display:flex;align-items:center;gap:16px}.pu-ai>div:first-child>button{flex:1;min-height:60px;padding:0;border:0;background:none;color:var(--text);text-align:left;font:inherit}
.pu-ai>:last-child:not(:first-child){margin-bottom:14px}.pu-cost{display:flex;flex-direction:column;gap:12px}.pu-cost p{color:#ffb4a0}
.pu ol{margin:0;padding:0;list-style:none;counter-reset:s;display:flex;flex-direction:column;gap:18px}
.pu li{position:relative;padding-left:42px;counter-increment:s}
.pu li::before{content:counter(s);position:absolute;left:0;top:-3px;width:28px;height:28px;border-radius:50%;background:rgba(255,255,255,.1);text-align:center;font-size:15px;line-height:28px}
.pu li .jv-reset{margin-top:12px}
.pu form{display:flex;gap:10px}.pu form .jv-reset{width:auto;padding:0 22px}
.pu input[type=password]{flex:1;min-width:0;height:52px;padding:0 18px;border:1px solid var(--edge);border-radius:26px;background:#1d0b0b;color:var(--text);font:inherit}
.pu progress{width:100%;height:8px;accent-color:var(--acc)}
.pu-check{display:flex;gap:16px;align-items:center;min-height:56px}.pu-check input{flex:none;width:24px;height:24px;accent-color:var(--acc)}
`;
