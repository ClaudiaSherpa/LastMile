import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type ReactNode } from 'react';
import * as XLSX from 'xlsx';
import { api, auth } from './lib/api';
import { I18nCtx, Lang, useI18n } from './lib/i18n';
import { useEvent, useRoom } from './lib/socket';
import { parseKmlOrKmz } from './lib/kml';
import { Config } from './Config';

// ── shared bits ─────────────────────────────────────────────────
function LangToggle() {
  const { lang, setLang } = useI18n();
  return (
    <div style={{ display: 'flex', gap: 2, padding: 3, borderRadius: 8, background: 'var(--surface-2)', border: '1px solid var(--line)' }}>
      {(['es', 'en'] as Lang[]).map((l) => (
        <button key={l} onClick={() => setLang(l)} className="mono"
          style={{ border: 'none', borderRadius: 6, padding: '3px 9px', fontSize: 11, fontWeight: 600,
            background: lang === l ? 'var(--ink-900)' : 'transparent', color: lang === l ? '#fff' : 'var(--ink-500)' }}>
          {l.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

const tierBadge: Record<string, string> = {
  elite: 'badge-brand', preferente: 'badge-blue', estandar: 'badge-gray', nuevo: 'badge-amber',
};
const statusBadge: Record<string, string> = {
  enroute: 'badge-blue', delivering: 'badge-brand', idle: 'badge-gray', offduty: 'badge-gray',
};

// ── login ───────────────────────────────────────────────────────
function Login({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const forgot = async () => {
    const id = email.trim() || window.prompt(t('Ingresa tu número o correo:', 'Enter your number or email:')) || '';
    if (!id.trim()) return;
    setNote(''); setErr('');
    try { await api.forgotPassword(id.trim()); setNote(t('Si la cuenta existe, enviamos un enlace de restablecimiento por WhatsApp.', 'If the account exists, we sent a reset link via WhatsApp.')); }
    catch (e: any) { setErr(e.message); }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr('');
    try {
      const r = await api.login(email, password);
      auth.set(r);
      onDone();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: 'var(--ink-900)' }}>
      <div style={{ position: 'fixed', inset: 0, opacity: 0.5, pointerEvents: 'none',
        background: 'radial-gradient(80% 60% at 70% -10%, oklch(0.45 0.11 168 / .55), transparent 60%)' }} />
      <form onSubmit={submit} className="card" style={{ width: 380, padding: 28, position: 'relative', zIndex: 1 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 20 }}>
          <div style={{ width: 34, height: 34, borderRadius: 9, background: 'var(--brand)' }} />
          <span className="display" style={{ fontSize: 18, fontWeight: 600 }}>PasarEx<span style={{ color: 'var(--brand-600)' }}>LM</span> · Ops</span>
        </div>
        <label className="field-label">{t('Correo', 'Email')}</label>
        <input className="input" value={email} onChange={(e) => setEmail(e.target.value)} style={{ marginBottom: 12 }} />
        <label className="field-label">{t('Contraseña', 'Password')}</label>
        <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} style={{ marginBottom: 16 }} />
        {err && <div className="badge badge-red" style={{ marginBottom: 12 }}>{err}</div>}
        {note && <div className="badge badge-brand" style={{ marginBottom: 12, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{note}</div>}
        <button className="btn btn-primary btn-block btn-lg" disabled={busy}>
          {busy ? '…' : t('Ingresar', 'Sign in')}
        </button>
        <button type="button" onClick={forgot} style={{ display: 'block', margin: '12px auto 0', background: 'none', border: 'none', color: 'var(--ink-500)', fontSize: 12.5, cursor: 'pointer' }}>
          {t('¿Olvidaste tu contraseña?', 'Forgot your password?')}
        </button>
      </form>
    </div>
  );
}

// ── ops shell ───────────────────────────────────────────────────
const TABS = [
  ['dashboard', 'Panel', 'Dashboard'],
  ['map', 'Mapa en vivo', 'Live map'],
  ['approvals', 'Aprobaciones', 'Approvals'],
  ['reviews', 'Revisión docs', 'Doc reviews'],
  ['compliance', 'Cumplimiento', 'Compliance'],
  ['plans', 'Planes', 'Delivery plans'],
  ['masstenders', 'Convocatorias', 'Open calls'],
  ['drivers', 'Conductores', 'Drivers'],
  ['messages', 'Mensajes', 'Messages'],
  ['users', 'Usuarios', 'Users'],
  ['ratecards', 'Tarifas', 'Rate cards'],
  ['legal', 'Legal', 'Legal'],
  ['config', 'Configuración', 'Config'],
] as const;

// tabs only some roles may open (others are visible to all staff)
const TAB_ROLES: Record<string, string[]> = {
  config: ['admin'],
  legal: ['admin', 'dispatcher', 'security_officer'],
  users: ['admin'],
  ratecards: ['admin', 'dispatcher'],
  messages: ['admin', 'dispatcher'],
  plans: ['admin', 'dispatcher'],
  masstenders: ['admin', 'dispatcher'],
  reviews: ['admin', 'security_officer'],
};

// Barbados bounding box -> 0..100% map space
const BARBADOS = { minLng: -59.66, maxLng: -59.42, minLat: 13.04, maxLat: 13.34 };
const toXY = (lng: number, lat: number) => ({
  x: Math.max(0, Math.min(100, ((lng - BARBADOS.minLng) / (BARBADOS.maxLng - BARBADOS.minLng)) * 100)),
  y: Math.max(0, Math.min(100, (1 - (lat - BARBADOS.minLat) / (BARBADOS.maxLat - BARBADOS.minLat)) * 100)),
});
// true width:height of the bounding box (longitude compressed by latitude), so
// the map surface renders Barbados in proportion instead of stretched.
const MAP_ASPECT =
  ((BARBADOS.maxLng - BARBADOS.minLng) * Math.cos(((BARBADOS.minLat + BARBADOS.maxLat) / 2) * Math.PI / 180)) /
  (BARBADOS.maxLat - BARBADOS.minLat);
const tierColor: Record<string, string> = { elite: 'var(--brand)', preferente: 'var(--blue)', estandar: 'var(--ink-500)', nuevo: 'var(--amber)' };

const waStatusBadge: Record<string, string> = { sent: 'badge-brand', delivered: 'badge-brand', read: 'badge-brand', received: 'badge-blue', failed: 'badge-red', skipped: 'badge-amber' };

const STAFF_ROLES: [string, string, string][] = [
  ['dispatcher', 'Despachador', 'Dispatcher'],
  ['security_officer', 'Oficial de seguridad', 'Security officer'],
  ['admin', 'Administrador', 'Administrator'],
];

// numeric fields on a rate card, with labels
const RC_NUM: [string, string, string][] = [
  ['minPackages', 'Mín. paquetes/día', 'Min packages/day'],
  ['fixedRate', 'Tarifa fija/día ($)', 'Fixed rate/day ($)'],
  ['ratePerPackage', 'Tarifa/paquete ($)', 'Rate/package ($)'],
  ['ratePerKg', 'Tarifa/kg ($)', 'Rate/kg ($)'],
  ['ratePerKm', 'Tarifa/km ($)', 'Rate/km ($)'],
  ['lowVolumeThreshold', 'Umbral bajo volumen (paq)', 'Low-volume threshold (pkgs)'],
  ['lowVolumeRatePerPackage', 'Tarifa fija/paq bajo vol. ($)', 'Flat rate/pkg low-vol ($)'],
  ['bonusThreshold', 'Umbral de bono (paq)', 'Bonus threshold (pkgs)'],
  ['bonusAmount', 'Bono por paquete ($)', 'Bonus per package ($)'],
  ['avgWeightKg', 'Peso prom./paquete (kg)', 'Avg weight/package (kg)'],
  ['avgDistanceKm', 'Distancia prom. (km)', 'Avg distance (km)'],
];

function RateCards({ role }: { role?: string }) {
  const { t } = useI18n();
  const canEdit = role === 'admin';
  const [rows, setRows] = useState<any[] | null>(null);
  const [editing, setEditing] = useState<any | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const load = () => api.rateCards().then(setRows).catch(() => setRows([]));
  useEffect(() => { load(); }, []);

  const blank = () => ({ name: '', currency: 'BBD', active: true, isDefault: false, validFrom: '', validTo: '', minPackages: 0, fixedRate: 0, ratePerPackage: 0, ratePerKg: 0, ratePerKm: 0, lowVolumeThreshold: 0, lowVolumeRatePerPackage: 0, bonusThreshold: 0, bonusAmount: 0, avgWeightKg: 0, avgDistanceKm: 0 });
  const cur = (c: any) => c?.currency || 'BBD';
  const money = (n: number, c: any) => `${cur(c)} ${n}`;
  const startNew = () => setEditing(blank());
  const startEdit = (c: any) => setEditing({ ...c, validFrom: c.validFrom || '', validTo: c.validTo || '' });
  const setF = (k: string, v: any) => setEditing((e: any) => ({ ...e, [k]: v }));

  const save = async () => {
    if (!editing.name.trim()) { setNote(t('Nombre requerido', 'Name required')); return; }
    setBusy(true); setNote('');
    const body = { ...editing };
    for (const [k] of RC_NUM) body[k] = Number(body[k]) || 0;
    if (!body.validFrom) body.validFrom = null;
    if (!body.validTo) body.validTo = null;
    try { if (editing.id) await api.updateRateCard(editing.id, body); else await api.createRateCard(body); setEditing(null); await load(); }
    catch (e: any) { setNote(e.message); } finally { setBusy(false); }
  };
  const del = async (c: any) => { if (!window.confirm(t(`¿Eliminar la tarifa "${c.name}"?`, `Delete rate card "${c.name}"?`))) return; await api.deleteRateCard(c.id); await load(); };

  // live estimate preview for a sample tender
  const [sample, setSample] = useState(80);
  const est = (c: any) => {
    const bonus = c.bonusThreshold > 0 && sample >= c.bonusThreshold ? sample * c.bonusAmount : 0;
    if (c.lowVolumeThreshold > 0 && sample < c.lowVolumeThreshold) {
      const pkg = sample * c.lowVolumeRatePerPackage;
      return { lowVol: true, met: false, fixed: 0, pkg, wt: 0, km: 0, bonus, total: Math.round((pkg + bonus) * 100) / 100 };
    }
    const met = sample >= (c.minPackages || 0);
    const fixed = met ? c.fixedRate : c.fixedRate / 2;
    const pkg = sample * c.ratePerPackage;
    const wt = sample * c.avgWeightKg * c.ratePerKg;
    const km = c.avgDistanceKm * c.ratePerKm;
    return { lowVol: false, met, fixed, pkg, wt, km, bonus, total: Math.round((fixed + pkg + wt + km + bonus) * 100) / 100 };
  };

  return (
    <div style={{ display: 'flex', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <div style={{ flex: 1, minWidth: 320, display: 'grid', gap: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="eyebrow">{t('Tarifas (pago a conductores)', 'Rate cards (driver pay)')}</span>
          <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)', marginLeft: 'auto' }}>{t('Estimar con', 'Estimate for')}</span>
          <input className="input mono" type="number" style={{ width: 70 }} value={sample} onChange={(e) => setSample(Number(e.target.value) || 0)} />
          <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{t('paquetes', 'pkgs')}</span>
          {canEdit && !editing && <button className="btn btn-primary" style={{ padding: '6px 12px' }} onClick={startNew}>+ {t('Tarifa', 'Rate card')}</button>}
        </div>
        {!rows && <div style={{ color: 'var(--ink-500)' }}>…</div>}
        {rows && !rows.length && <div className="card" style={{ padding: 20, color: 'var(--ink-500)' }}>{t('Aún no hay tarifas.', 'No rate cards yet.')}</div>}
        {rows && rows.map((c) => {
          const e = est(c);
          return (
            <div key={c.id} className="card" style={{ padding: 16 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 700, fontSize: 15 }}>{c.name}</span>
                {c.isDefault && <span className="badge badge-brand">{t('Predeterminada', 'Default')}</span>}
                <span className={`badge ${c.active ? 'badge-blue' : 'badge-gray'}`}>{c.active ? t('activa', 'active') : t('inactiva', 'inactive')}</span>
                {(c.validFrom || c.validTo) && <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{c.validFrom || '…'} → {c.validTo || '…'}</span>}
                {canEdit && <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                  <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => startEdit(c)}>{t('Editar', 'Edit')}</button>
                  <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12, color: 'var(--red-ink, #d9342b)' }} onClick={() => del(c)}>✕</button>
                </span>}
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8, fontSize: 12.5, color: 'var(--ink-600)' }}>
                <span>{t('Fija', 'Fixed')} {money(c.fixedRate, c)}/{t('día', 'day')} ({t('mín', 'min')} {c.minPackages}, {t('si no', 'else')} {money(c.fixedRate / 2, c)})</span>
                <span>· {money(c.ratePerPackage, c)}/{t('paq', 'pkg')}</span>
                <span>· {money(c.ratePerKg, c)}/kg</span>
                <span>· {money(c.ratePerKm, c)}/km</span>
                {c.lowVolumeThreshold > 0 && <span style={{ color: 'var(--brand-ink)' }}>· {t('bajo vol.', 'low-vol')} &lt;{c.lowVolumeThreshold} {t('paq', 'pkg')}: {money(c.lowVolumeRatePerPackage, c)}/{t('paq', 'pkg')} {t('plano', 'flat')}</span>}
                {c.bonusThreshold > 0 && <span style={{ color: 'var(--brand-ink)' }}>· {t('bono', 'bonus')} ≥{c.bonusThreshold} {t('paq', 'pkg')}: +{money(c.bonusAmount, c)}/{t('paq', 'pkg')} ({t('todos', 'all')})</span>}
                <span className="mono" style={{ color: 'var(--ink-400)' }}>· ~{c.avgWeightKg}kg/{t('paq', 'pkg')}, {c.avgDistanceKm}km</span>
              </div>
              <div style={{ marginTop: 8, padding: '8px 10px', background: 'var(--surface-2)', borderRadius: 9, fontSize: 12.5 }}>
                {t('Estimado', 'Estimate')} @ {sample} {t('paq', 'pkgs')}: <b>{money(e.total, c)}</b>
                {e.lowVol
                  ? <span className="mono" style={{ color: 'var(--brand-ink)' }}> = {money(Math.round(e.pkg * 100) / 100, c)} ({t('bajo volumen: tarifa plana/paq', 'low volume: flat rate/pkg')})</span>
                  : <span className="mono" style={{ color: 'var(--ink-500)' }}> = {money(e.fixed, c)} {e.met ? t('(fija)', '(full)') : t('(media)', '(half)')} + {money(Math.round(e.pkg * 100) / 100, c)} + {money(Math.round(e.wt * 100) / 100, c)} + {money(Math.round(e.km * 100) / 100, c)}{e.bonus ? ` + ${money(e.bonus, c)} ${t('bono', 'bonus')}` : ''}</span>}
              </div>
            </div>
          );
        })}
      </div>

      {editing && (
        <div className="card" style={{ width: 340, maxWidth: '100%', flexShrink: 0, padding: 18, position: 'sticky', top: 0 }}>
          <div className="eyebrow" style={{ marginBottom: 10 }}>{editing.id ? t('Editar tarifa', 'Edit rate card') : t('Nueva tarifa', 'New rate card')}</div>
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 10 }}>
            <div><label className="field-label">{t('Nombre', 'Name')}</label><input className="input" value={editing.name} onChange={(e) => setF('name', e.target.value)} /></div>
            <div><label className="field-label">{t('Moneda', 'Currency')}</label>
              <select className="input mono" value={editing.currency || 'BBD'} onChange={(e) => setF('currency', e.target.value)}>
                {['BBD', 'USD', 'XCD', 'TTD', 'JMD', 'EUR', 'GBP'].map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 6 }}>
            <div><label className="field-label">{t('Válida desde', 'Valid from')}</label><input className="input mono" type="date" value={editing.validFrom} onChange={(e) => setF('validFrom', e.target.value)} /></div>
            <div><label className="field-label">{t('Válida hasta', 'Valid to')}</label><input className="input mono" type="date" value={editing.validTo} onChange={(e) => setF('validTo', e.target.value)} /></div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 6 }}>
            {RC_NUM.map(([k, es, en]) => (
              <div key={k}><label className="field-label">{t(es, en)}</label><input className="input mono" type="number" value={editing[k]} onChange={(e) => setF(k, e.target.value)} /></div>
            ))}
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, marginTop: 12 }}>
            <input type="checkbox" checked={!!editing.active} onChange={(e) => setF('active', e.target.checked)} /> {t('Activa', 'Active')}
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, marginTop: 6 }}>
            <input type="checkbox" checked={!!editing.isDefault} onChange={(e) => setF('isDefault', e.target.checked)} /> {t('Predeterminada (aplica sin asignación)', 'Default (applies when unassigned)')}
          </label>
          {note && <div className="badge badge-red" style={{ marginTop: 10, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{note}</div>}
          <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
            <button className="btn btn-ghost" style={{ flex: 1 }} onClick={() => setEditing(null)}>{t('Cancelar', 'Cancel')}</button>
            <button className="btn btn-primary" style={{ flex: 1 }} disabled={busy} onClick={save}>{busy ? '…' : t('Guardar', 'Save')}</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── legal documents (terms / privacy / requirements) — versioned & auditable ──
const LEGAL_TYPES: [string, string, string][] = [
  ['terms', 'Términos de servicio', 'Terms of service'],
  ['privacy', 'Política de privacidad', 'Privacy notice'],
  ['requirements', 'Requisitos', 'Requirements'],
];

function Legal({ role }: { role?: string }) {
  const { t, lang } = useI18n();
  const canEdit = role === 'admin';
  const [type, setType] = useState<string>('terms');
  const [current, setCurrent] = useState<Record<string, any>>({});
  const [sections, setSections] = useState<any[]>([]);
  const [history, setHistory] = useState<any[] | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const loadList = () =>
    api.legalList().then((rows) => {
      const map: Record<string, any> = {};
      for (const r of rows) map[r.type] = r;
      setCurrent(map);
      return map;
    }).catch(() => ({} as Record<string, any>));

  // load current sections for the selected type
  useEffect(() => {
    let alive = true;
    setNote(''); setDirty(false); setShowHistory(false); setHistory(null);
    loadList().then((map) => {
      if (!alive) return;
      const doc = map[type];
      setSections((doc?.sections ?? []).map((s: any) => ({ titleEs: s.titleEs || '', titleEn: s.titleEn || '', bodyEs: s.bodyEs || '', bodyEn: s.bodyEn || '' })));
    });
    return () => { alive = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type]);

  const setSec = (i: number, k: string, v: string) => { setSections((ss) => ss.map((s, j) => (j === i ? { ...s, [k]: v } : s))); setDirty(true); };
  const addSec = () => { setSections((ss) => [...ss, { titleEs: '', titleEn: '', bodyEs: '', bodyEn: '' }]); setDirty(true); };
  const delSec = (i: number) => { setSections((ss) => ss.filter((_, j) => j !== i)); setDirty(true); };
  const move = (i: number, dir: -1 | 1) => {
    setSections((ss) => { const j = i + dir; if (j < 0 || j >= ss.length) return ss; const c = [...ss]; [c[i], c[j]] = [c[j], c[i]]; return c; });
    setDirty(true);
  };

  const openHistory = async () => {
    setShowHistory(true);
    setHistory(null);
    try { setHistory(await api.legalVersions(type)); } catch { setHistory([]); }
  };

  const publish = async () => {
    const clean = sections
      .map((s) => ({ titleEs: s.titleEs.trim(), titleEn: s.titleEn.trim(), bodyEs: s.bodyEs.trim(), bodyEn: s.bodyEn.trim() }))
      .filter((s) => s.titleEs || s.titleEn || s.bodyEs || s.bodyEn);
    if (!clean.length) { setNote(t('Se requiere al menos una sección.', 'At least one section is required.')); return; }
    if (!window.confirm(t('Publicar una nueva versión? La versión anterior se conserva en el historial.', 'Publish a new version? The previous version is kept in history.'))) return;
    setBusy(true); setNote('');
    try {
      await api.legalPublish(type, clean);
      await loadList();
      setDirty(false);
      setNote(t('Publicado ✓', 'Published ✓'));
      setTimeout(() => setNote(''), 3000);
      if (showHistory) openHistory();
    } catch (e: any) { setNote(e.message); } finally { setBusy(false); }
  };

  const restore = (v: any) => {
    setSections((v.sections ?? []).map((s: any) => ({ titleEs: s.titleEs || '', titleEn: s.titleEn || '', bodyEs: s.bodyEs || '', bodyEn: s.bodyEn || '' })));
    setDirty(true);
    setShowHistory(false);
    setNote(t(`Cargada la versión ${v.version} en el editor — publícala para hacerla vigente.`, `Loaded version ${v.version} into the editor — publish it to make it current.`));
  };

  const fmtDate = (d?: string | null) => (d ? new Date(d).toLocaleString(lang === 'es' ? 'es' : 'en-GB', { timeZone: 'America/Barbados', dateStyle: 'medium', timeStyle: 'short' }) : '—');
  const cur = current[type];

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {/* type selector */}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {LEGAL_TYPES.map(([id, es, en]) => (
          <button key={id} onClick={() => setType(id)} className="btn"
            style={{ padding: '7px 14px', fontWeight: 600, fontSize: 13.5,
              background: type === id ? 'var(--brand)' : 'var(--surface-2)', color: type === id ? '#063' : 'var(--ink-600)', border: '1px solid var(--line)' }}>
            {t(es, en)}{current[id] ? <span className="mono" style={{ marginLeft: 6, fontSize: 11, opacity: 0.7 }}>v{current[id].version}</span> : null}
          </button>
        ))}
        <button className="btn btn-ghost" style={{ marginLeft: 'auto', padding: '6px 12px', fontSize: 12.5 }} onClick={openHistory}>{t('Historial / auditoría', 'History / audit')}</button>
      </div>

      {cur && (
        <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-500)' }}>
          {t('Versión vigente', 'Current version')} v{cur.version ?? '—'} · {t('publicada', 'published')} {fmtDate(cur.publishedAt)}{cur.publishedBy ? ` · ${cur.publishedBy}` : ''}
        </div>
      )}

      {/* editor */}
      <div style={{ display: 'grid', gap: 12 }}>
        {sections.map((s, i) => (
          <div key={i} className="card" style={{ padding: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <span className="mono" style={{ fontSize: 11, color: 'var(--ink-400)' }}>#{i + 1}</span>
              {canEdit && <span style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
                <button className="btn btn-ghost" style={{ padding: '2px 8px', fontSize: 12 }} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                <button className="btn btn-ghost" style={{ padding: '2px 8px', fontSize: 12 }} disabled={i === sections.length - 1} onClick={() => move(i, 1)}>↓</button>
                <button className="btn btn-ghost" style={{ padding: '2px 8px', fontSize: 12, color: 'var(--red-ink, #d9342b)' }} onClick={() => delSec(i)}>✕</button>
              </span>}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div>
                <label className="field-label">{t('Título (ES)', 'Title (ES)')}</label>
                <input className="input" value={s.titleEs} disabled={!canEdit} onChange={(e) => setSec(i, 'titleEs', e.target.value)} />
              </div>
              <div>
                <label className="field-label">{t('Título (EN)', 'Title (EN)')}</label>
                <input className="input" value={s.titleEn} disabled={!canEdit} onChange={(e) => setSec(i, 'titleEn', e.target.value)} />
              </div>
              <div>
                <label className="field-label">{t('Texto (ES)', 'Body (ES)')}</label>
                <textarea className="input" rows={3} value={s.bodyEs} disabled={!canEdit} onChange={(e) => setSec(i, 'bodyEs', e.target.value)} style={{ resize: 'vertical', lineHeight: 1.45 }} />
              </div>
              <div>
                <label className="field-label">{t('Texto (EN)', 'Body (EN)')}</label>
                <textarea className="input" rows={3} value={s.bodyEn} disabled={!canEdit} onChange={(e) => setSec(i, 'bodyEn', e.target.value)} style={{ resize: 'vertical', lineHeight: 1.45 }} />
              </div>
            </div>
          </div>
        ))}
        {!sections.length && <div className="card" style={{ padding: 20, color: 'var(--ink-500)' }}>{t('Sin secciones.', 'No sections.')}</div>}
      </div>

      {canEdit && (
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-ghost" onClick={addSec}>+ {t('Sección', 'Section')}</button>
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 10, alignItems: 'center' }}>
            {note && <span className={note.includes('✓') ? 'badge badge-blue' : 'badge badge-red'} style={{ whiteSpace: 'normal', height: 'auto', padding: '6px 10px' }}>{note}</span>}
            {dirty && <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{t('cambios sin publicar', 'unpublished changes')}</span>}
            <button className="btn btn-primary" disabled={busy || !dirty} onClick={publish}>{busy ? '…' : t('Publicar nueva versión', 'Publish new version')}</button>
          </span>
        </div>
      )}
      {!canEdit && <div className="mono" style={{ fontSize: 12, color: 'var(--ink-500)' }}>{t('Solo lectura — un administrador puede editar.', 'Read-only — an admin can edit.')}</div>}

      {/* version history / audit */}
      {showHistory && (
        <div className="card" style={{ padding: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', marginBottom: 10 }}>
            <span className="eyebrow">{t('Historial de versiones', 'Version history')}</span>
            <button className="btn btn-ghost" style={{ marginLeft: 'auto', padding: '4px 10px', fontSize: 12 }} onClick={() => setShowHistory(false)}>✕</button>
          </div>
          {!history && <div style={{ color: 'var(--ink-500)' }}>…</div>}
          {history && !history.length && <div style={{ color: 'var(--ink-500)' }}>{t('Sin historial.', 'No history.')}</div>}
          {history && history.map((v) => (
            <div key={v.version} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderTop: '1px solid var(--line)' }}>
              <span className="mono" style={{ fontWeight: 700 }}>v{v.version}</span>
              {v.current && <span className="badge badge-brand">{t('vigente', 'current')}</span>}
              <span style={{ fontSize: 12.5, color: 'var(--ink-600)' }}>{fmtDate(v.publishedAt)}</span>
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-500)' }}>{v.publishedBy || '—'}</span>
              <span className="mono" style={{ fontSize: 11, color: 'var(--ink-400)' }}>{v.sections?.length ?? 0} {t('secc.', 'sec.')}</span>
              {canEdit && !v.current && <button className="btn btn-ghost" style={{ marginLeft: 'auto', padding: '3px 10px', fontSize: 12 }} onClick={() => restore(v)}>{t('Cargar en editor', 'Load into editor')}</button>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function UsersManager() {
  const { t } = useI18n();
  const [rows, setRows] = useState<any[] | null>(null);
  const [phone, setPhone] = useState('');
  const [role, setRole] = useState('dispatcher');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [created, setCreated] = useState<any>(null);
  const [pwUser, setPwUser] = useState<any>(null);
  const [pwValue, setPwValue] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwErr, setPwErr] = useState('');
  const [meId, setMeId] = useState('');
  const load = () => api.listUsers().then(setRows).catch(() => setRows([]));
  useEffect(() => { load(); api.me().then((m) => setMeId(m.sub)).catch(() => {}); }, []);
  const disable = async (u: any) => {
    const reason = window.prompt(t(`Deshabilitar el acceso de ${u.name || u.phone}. Motivo (opcional):`, `Disable access for ${u.name || u.phone}. Reason (optional):`), '');
    if (reason === null) return;
    try { await api.disableUser(u.id, reason.trim() || undefined); await load(); } catch (e: any) { setNote(e.message); }
  };
  const enable = async (u: any) => {
    if (!window.confirm(t(`¿Restablecer el acceso de ${u.name || u.phone}?`, `Restore access for ${u.name || u.phone}?`))) return;
    try { await api.enableUser(u.id); await load(); } catch (e: any) { setNote(e.message); }
  };
  const roleLabel = (r: string) => { const m = STAFF_ROLES.find((x) => x[0] === r); return m ? t(m[1], m[2]) : r; };
  const copy = (txt: string) => { navigator.clipboard?.writeText(txt).then(() => { setNote(t('Enlace copiado', 'Link copied')); setTimeout(() => setNote(''), 1800); }).catch(() => {}); };

  const invite = async () => {
    if (!phone.trim()) return;
    setBusy(true); setNote(''); setCreated(null);
    try {
      const r = await api.inviteUser(phone.trim(), role);
      setCreated(r); setPhone(''); await load();
    } catch (e: any) { setNote(e.message); } finally { setBusy(false); }
  };
  const revoke = async (u: any) => { if (!window.confirm(t(`¿Revocar la invitación de ${u.phone}?`, `Revoke the invite for ${u.phone}?`))) return; await api.revokeUser(u.id); await load(); };
  const resetPw = async (u: any) => {
    if (!window.confirm(t(`¿Enviar un enlace de restablecimiento por WhatsApp a ${u.phone}?`, `Send a password reset link via WhatsApp to ${u.phone}?`))) return;
    setNote('');
    try { const r = await api.resetUserPassword(u.id); setNote(r.sent ? t('Enlace de restablecimiento enviado por WhatsApp ✓', 'Reset link sent via WhatsApp ✓') : t('Enlace generado (WhatsApp no enviado — revisa la configuración)', 'Link generated (WhatsApp not sent — check config)')); setTimeout(() => setNote(''), 4000); }
    catch (e: any) { setNote(e.message); }
  };
  const openSetPw = (u: any) => { setPwUser(u); setPwValue(''); setPwErr(''); };
  const submitSetPw = async () => {
    if (pwValue.trim().length < 6) { setPwErr(t('Mínimo 6 caracteres.', 'At least 6 characters.')); return; }
    setPwBusy(true); setPwErr('');
    try { await api.setUserPassword(pwUser.id, pwValue.trim()); setPwUser(null); setNote(t('Contraseña actualizada ✓', 'Password updated ✓')); setTimeout(() => setNote(''), 3000); }
    catch (e: any) { setPwErr(e.message); } finally { setPwBusy(false); }
  };

  return (
    <div style={{ display: 'flex', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <div className="card" style={{ width: 340, maxWidth: '100%', flexShrink: 0, padding: 18 }}>
        <div className="eyebrow" style={{ marginBottom: 10 }}>{t('Invitar usuario', 'Invite user')}</div>
        <label className="field-label">{t('Número de teléfono', 'Phone number')}</label>
        <input className="input mono" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+1 246 555 0100" style={{ marginBottom: 10 }} />
        <label className="field-label">{t('Rol', 'Role')}</label>
        <select className="input" value={role} onChange={(e) => setRole(e.target.value)} style={{ marginBottom: 12 }}>
          {STAFF_ROLES.map(([id, es, en]) => <option key={id} value={id}>{t(es, en)}</option>)}
        </select>
        {note && <div className="badge badge-amber" style={{ marginBottom: 10, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{note}</div>}
        <button className="btn btn-primary btn-block" disabled={busy || !phone.trim()} onClick={invite}>{busy ? '…' : t('Crear invitación', 'Create invite')}</button>
        {created && (
          <div style={{ marginTop: 14, padding: 12, background: 'var(--surface-2)', borderRadius: 10 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}>{t('Invitación creada ✓', 'Invite created ✓')}</div>
            <div style={{ fontSize: 11.5, color: 'var(--ink-500)', marginBottom: 4 }}>{t('Envía este enlace al usuario:', 'Send this link to the user:')}</div>
            <div className="mono" style={{ fontSize: 11, wordBreak: 'break-all', background: 'var(--surface)', padding: 8, borderRadius: 8 }}>{created.inviteUrl}</div>
            <button className="btn btn-ghost btn-block" style={{ marginTop: 8, fontSize: 12.5 }} onClick={() => copy(created.inviteUrl)}>{t('Copiar enlace de invitación', 'Copy invite link')}</button>
            <div style={{ fontSize: 11.5, color: 'var(--ink-500)', margin: '10px 0 4px' }}>{t('Enlace de Operaciones (para iniciar sesión):', 'Ops link (to sign in):')}</div>
            <div className="mono" style={{ fontSize: 11, wordBreak: 'break-all', background: 'var(--surface)', padding: 8, borderRadius: 8 }}>{created.opsUrl}</div>
          </div>
        )}
      </div>

      <div className="card" style={{ flex: 1, minWidth: 300, overflow: 'hidden' }}>
        <div className="eyebrow" style={{ padding: '14px 16px 4px' }}>{t('Equipo', 'Team')}</div>
        {!rows && <div style={{ padding: 16, color: 'var(--ink-500)' }}>…</div>}
        {rows && (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13.5 }}>
            <thead>
              <tr style={{ textAlign: 'left', color: 'var(--ink-500)', background: 'var(--surface-2)' }}>
                <th style={{ padding: '10px 16px' }}>{t('Usuario', 'User')}</th>
                <th style={{ padding: '10px 16px' }}>{t('Rol', 'Role')}</th>
                <th style={{ padding: '10px 16px' }}>{t('Estado', 'Status')}</th>
                <th style={{ padding: '10px 16px' }}></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((u) => (
                <tr key={u.id} style={{ borderTop: '1px solid var(--line)' }}>
                  <td style={{ padding: '12px 16px' }}>
                    <div style={{ fontWeight: 600 }}>{u.status === 'pending' ? t('(pendiente)', '(pending)') : u.name}</div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{u.phone}{u.email ? ` · ${u.email}` : ''}</div>
                  </td>
                  <td style={{ padding: '12px 16px' }}>{roleLabel(u.role)}</td>
                  <td style={{ padding: '12px 16px' }}>
                    <span className={`badge ${u.status === 'active' ? 'badge-brand' : u.status === 'disabled' ? 'badge-red' : 'badge-amber'}`}>{u.status === 'active' ? t('activo', 'active') : u.status === 'disabled' ? t('deshabilitado', 'disabled') : t('pendiente', 'pending')}</span>
                    {u.status === 'disabled' && u.disabledReason && <div style={{ fontSize: 11, color: 'var(--ink-500)', marginTop: 3, maxWidth: 220 }}>{u.disabledReason}</div>}
                  </td>
                  <td style={{ padding: '12px 16px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {u.status === 'pending' && u.inviteUrl && (
                      <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => copy(u.inviteUrl)}>{t('Copiar enlace', 'Copy link')}</button>
                    )}
                    {u.status === 'active' && (<>
                      <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => openSetPw(u)}>{t('Cambiar contraseña', 'Set password')}</button>
                      <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => resetPw(u)}>{t('Enviar enlace', 'Send link')}</button>
                      {u.id !== meId && <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12, color: 'var(--red-ink, #d9342b)' }} onClick={() => disable(u)}>{t('Deshabilitar', 'Disable')}</button>}
                    </>)}
                    {u.status === 'disabled' && (
                      <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => enable(u)}>{t('Habilitar', 'Enable')}</button>
                    )}
                    {u.status === 'pending' && (
                      <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12, color: 'var(--red-ink, #d9342b)' }} onClick={() => revoke(u)}>✕</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {pwUser && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'rgba(0,0,0,.4)', display: 'grid', placeItems: 'center', padding: 16 }} onClick={() => !pwBusy && setPwUser(null)}>
          <div className="card" style={{ width: 340, maxWidth: '100%', padding: 20 }} onClick={(e) => e.stopPropagation()}>
            <div className="eyebrow" style={{ marginBottom: 6 }}>{t('Cambiar contraseña', 'Set password')}</div>
            <div style={{ fontSize: 13, marginBottom: 12 }}>{pwUser.name || pwUser.phone} <span className="mono" style={{ color: 'var(--ink-500)', fontSize: 11 }}>· {pwUser.phone}</span></div>
            <label className="field-label">{t('Nueva contraseña', 'New password')}</label>
            <input className="input" type="text" autoComplete="off" value={pwValue} onChange={(e) => setPwValue(e.target.value)} placeholder={t('Mín. 6 caracteres', 'Min. 6 characters')} />
            <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-400)', marginTop: 6 }}>{t('Compártela con el usuario de forma segura.', 'Share it with the user securely.')}</div>
            {pwErr && <div className="badge badge-red" style={{ marginTop: 10, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{pwErr}</div>}
            <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
              <button className="btn btn-ghost" style={{ flex: 1 }} disabled={pwBusy} onClick={() => setPwUser(null)}>{t('Cancelar', 'Cancel')}</button>
              <button className="btn btn-primary" style={{ flex: 1 }} disabled={pwBusy || pwValue.trim().length < 6} onClick={submitSetPw}>{pwBusy ? '…' : t('Guardar', 'Save')}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Driver activity segments (computed server-side in GET /drivers):
// active = delivered in the last 30 days · lapsed = delivered, but over 30 days ago · never = signed up, no deliveries yet.
type DriverActivity = 'all' | 'active' | 'lapsed' | 'never';
const activityBadge: Record<string, string> = { active: 'badge-brand', lapsed: 'badge-amber', never: 'badge-gray' };
function activityLabel(t: (es: string, en: string) => string, a: string) {
  return a === 'active' ? t('Activos (entregas ≤30 días)', 'Active (delivered ≤30 days)')
    : a === 'lapsed' ? t('Inactivos (sin entregas +30 días)', 'Inactive (no deliveries 30+ days)')
    : a === 'never' ? t('Registrados sin entregas', 'Signed up, never delivered')
    : t('Todos', 'All');
}
function activityShort(t: (es: string, en: string) => string, a: string) {
  return a === 'active' ? t('Activo', 'Active') : a === 'lapsed' ? t('Inactivo +30d', 'Inactive 30d+') : t('Sin entregas', 'Never delivered');
}
const byActivity = (rows: any[], a: DriverActivity) => (a === 'all' ? rows : rows.filter((d) => d.activity === a));
function ActivitySelect({ value, onChange, rows, style }: { value: DriverActivity; onChange: (a: DriverActivity) => void; rows: any[]; style?: CSSProperties }) {
  const { t } = useI18n();
  return (
    <select className="input" value={value} onChange={(e) => onChange(e.target.value as DriverActivity)} style={style} title={t('Actividad del conductor', 'Driver activity')}>
      {(['all', 'active', 'lapsed', 'never'] as DriverActivity[]).map((a) => (
        <option key={a} value={a}>{activityLabel(t, a)} ({byActivity(rows, a).length})</option>
      ))}
    </select>
  );
}

function GroupsManager({ groups, onChanged }: { groups: any[]; onChanged: () => void }) {
  const { t } = useI18n();
  const [drivers, setDrivers] = useState<any[]>([]);
  const [editing, setEditing] = useState<any | null>(null);
  const [name, setName] = useState('');
  const [members, setMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState<DriverActivity>('all');
  useEffect(() => { api.drivers().then(setDrivers).catch(() => {}); }, []);
  const visible = byActivity(drivers, activity);
  const addAllVisible = () => setMembers((m) => Array.from(new Set([...m, ...visible.map((d) => d.id)])));

  const startNew = () => { setEditing({}); setName(''); setMembers([]); };
  const startEdit = (g: any) => { setEditing(g); setName(g.name); setMembers(g.driverIds || []); };
  const toggle = (id: string) => setMembers((m) => (m.includes(id) ? m.filter((x) => x !== id) : [...m, id]));
  const save = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      if (editing.id) await api.updateGroup(editing.id, { name: name.trim(), driverIds: members });
      else await api.createGroup({ name: name.trim(), driverIds: members });
      setEditing(null); onChanged();
    } finally { setBusy(false); }
  };
  const del = async (g: any) => { if (!window.confirm(t(`¿Eliminar el grupo "${g.name}"?`, `Delete group "${g.name}"?`))) return; await api.deleteGroup(g.id); onChanged(); };

  return (
    <div className="card" style={{ padding: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <span className="eyebrow">{t('Grupos de conductores', 'Driver groups')}</span>
        {!editing && <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={startNew}>+ {t('Grupo', 'Group')}</button>}
      </div>
      {!editing && (groups.length ? (
        <div style={{ display: 'grid', gap: 6 }}>
          {groups.map((g) => (
            <div key={g.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.name}</span>
              <span className="badge badge-gray">{g.count}</span>
              <button className="btn btn-ghost" style={{ padding: '3px 8px', fontSize: 11 }} onClick={() => startEdit(g)}>{t('Editar', 'Edit')}</button>
              <button className="btn btn-ghost" style={{ padding: '3px 8px', fontSize: 11, color: 'var(--red-ink, #d9342b)' }} onClick={() => del(g)}>✕</button>
            </div>
          ))}
        </div>
      ) : <div style={{ fontSize: 12.5, color: 'var(--ink-500)' }}>{t('Aún no hay grupos.', 'No groups yet.')}</div>)}
      {editing && (<>
        <input className="input" placeholder={t('Nombre del grupo', 'Group name')} value={name} onChange={(e) => setName(e.target.value)} style={{ marginBottom: 8 }} />
        <ActivitySelect value={activity} onChange={setActivity} rows={drivers} style={{ marginBottom: 6, fontSize: 12.5 }} />
        <div style={{ display: 'flex', alignItems: 'center', fontSize: 11, color: 'var(--ink-500)', marginBottom: 4 }}>
          <span>{members.length} {t('seleccionados', 'selected')}</span>
          <button className="btn btn-ghost" style={{ marginLeft: 'auto', padding: '2px 8px', fontSize: 11 }} disabled={!visible.length} onClick={addAllVisible}>+ {t('Agregar los mostrados', 'Add all shown')} ({visible.length})</button>
        </div>
        <div style={{ maxHeight: 220, overflowY: 'auto', display: 'grid', gap: 4, marginBottom: 10, border: '1px solid var(--line)', borderRadius: 8, padding: 8 }}>
          {visible.map((d) => (
            <label key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <input type="checkbox" checked={members.includes(d.id)} onChange={() => toggle(d.id)} />
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name}</span>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-500)' }}>{d.vehicle}</span>
            </label>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-ghost" style={{ flex: 1 }} onClick={() => setEditing(null)}>{t('Cancelar', 'Cancel')}</button>
          <button className="btn btn-primary" style={{ flex: 1 }} disabled={busy || !name.trim()} onClick={save}>{busy ? '…' : t('Guardar', 'Save')}</button>
        </div>
      </>)}
    </div>
  );
}

function Messages() {
  const { t } = useI18n();
  const [rows, setRows] = useState<any[]>([]);
  const [mode, setMode] = useState<'direct' | 'broadcast'>('broadcast');
  const [text, setText] = useState('');
  const [target, setTarget] = useState('all'); // 'all' | groupId
  const [groups, setGroups] = useState<any[]>([]);
  const [drivers, setDrivers] = useState<any[]>([]);
  const [picked, setPicked] = useState<any[]>([]); // {kind:'driver'|'group'|'number', id?, name, value?, count?}
  const [manual, setManual] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [activity, setActivity] = useState<DriverActivity>('all');
  const { connected } = useRoom('ops');
  const reachable = drivers.filter((d) => d.phone);
  const pickable = byActivity(reachable, activity);

  const loadGroups = useCallback(() => { api.driverGroups().then(setGroups).catch(() => {}); }, []);
  useEffect(() => { api.whatsappMessages().then(setRows).catch(() => {}); loadGroups(); api.drivers().then(setDrivers).catch(() => {}); }, [loadGroups]);

  const addPick = (p: any) => setPicked((cur) => (cur.some((x) => x.kind === p.kind && (x.id === p.id) && (x.value === p.value)) ? cur : [...cur, p]));
  const removePick = (i: number) => setPicked((cur) => cur.filter((_, idx) => idx !== i));
  useEvent('whatsapp.message', useCallback((m: any) => {
    setRows((prev) => (prev.some((x) => x.id === m.id) ? prev : [m, ...prev]));
  }, []));

  const send = async () => {
    if (!picked.length || !text.trim()) return;
    const body = {
      text: text.trim(),
      driverIds: picked.filter((p) => p.kind === 'driver').map((p) => p.id),
      groupIds: picked.filter((p) => p.kind === 'group').map((p) => p.id),
      numbers: picked.filter((p) => p.kind === 'number').map((p) => p.value),
    };
    setBusy(true); setNote('');
    try {
      const r = await api.sendMessage(body);
      setText(''); setPicked([]);
      setNote(t(`Enviado: ${r.sent} ok, ${r.skipped} omitidos, ${r.failed} fallidos (de ${r.total}).`, `Sent: ${r.sent} ok, ${r.skipped} skipped, ${r.failed} failed (of ${r.total}).`));
      api.whatsappMessages().then(setRows).catch(() => {});
    } catch (e: any) { setNote(e.message); }
    finally { setBusy(false); }
  };

  const broadcast = async () => {
    if (!text.trim()) return;
    const grp = groups.find((g) => g.id === target);
    const seg = target.startsWith('act:') ? (target.slice(4) as DriverActivity) : null;
    const segIds = seg ? byActivity(reachable, seg).map((d) => d.id) : [];
    if (seg && !segIds.length) { setNote(t('No hay conductores con celular en ese segmento.', 'No drivers with a phone in that segment.')); return; }
    const label = target === 'all' ? t('todos los conductores', 'all drivers') : seg ? `${activityLabel(t, seg)} — ${segIds.length}` : grp?.name;
    if (!window.confirm(t(`¿Enviar este mensaje a ${label}?`, `Send this message to ${label}?`))) return;
    setBusy(true); setNote('');
    if (seg) {
      try {
        const r = await api.sendMessage({ text: text.trim(), driverIds: segIds, groupIds: [], numbers: [] });
        setText('');
        setNote(t(`Difundido: ${r.sent} enviados, ${r.skipped} omitidos, ${r.failed} fallidos (de ${r.total}).`, `Broadcast: ${r.sent} sent, ${r.skipped} skipped, ${r.failed} failed (of ${r.total}).`));
        api.whatsappMessages().then(setRows).catch(() => {});
      } catch (e: any) { setNote(e.message); } finally { setBusy(false); }
      return;
    }
    try {
      const r = await api.broadcast(text.trim(), target === 'all' ? undefined : target);
      setText('');
      setNote(t(`Difundido: ${r.sent} enviados, ${r.skipped} omitidos, ${r.failed} fallidos (de ${r.total}).`, `Broadcast: ${r.sent} sent, ${r.skipped} skipped, ${r.failed} failed (of ${r.total}).`));
      api.whatsappMessages().then(setRows).catch(() => {});
    } catch (e: any) { setNote(e.message); } finally { setBusy(false); }
  };

  const tabBtn = (m: 'direct' | 'broadcast', label: string) => (
    <button onClick={() => { setMode(m); setNote(''); }} style={{ flex: 1, padding: '7px 0', fontSize: 13, fontWeight: 600, border: 'none', borderRadius: 8, background: mode === m ? 'var(--brand)' : 'var(--surface-2)', color: mode === m ? '#063' : 'var(--ink-600)' }}>{label}</button>
  );

  return (
    <div style={{ display: 'flex', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      {/* composer + groups */}
      <div style={{ width: 340, maxWidth: '100%', flexShrink: 0, display: 'grid', gap: 16 }}>
      <div className="card" style={{ padding: 18 }}>
        <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
          {tabBtn('broadcast', t('Difundir', 'Broadcast'))}
          {tabBtn('direct', t('Directo', 'Direct'))}
        </div>
        {mode === 'direct' ? (<>
          <label className="field-label">{t('Agregar conductor', 'Add driver')}</label>
          <ActivitySelect value={activity} onChange={setActivity} rows={reachable} style={{ marginBottom: 6 }} />
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <select className="input" value="" style={{ flex: 1, minWidth: 0 }} onChange={(e) => { const d = drivers.find((x) => x.id === e.target.value); if (d) addPick({ kind: 'driver', id: d.id, name: d.name }); }}>
              <option value="">{t('— elegir conductor —', '— choose driver —')}</option>
              {pickable.map((d) => <option key={d.id} value={d.id}>{d.name}{d.phone ? ` · ${d.phone}` : ''}</option>)}
            </select>
            {activity !== 'all' && (
              <button className="btn btn-ghost" style={{ padding: '0 10px', fontSize: 12, whiteSpace: 'nowrap' }} disabled={!pickable.length}
                title={t('Agregar todos los mostrados', 'Add all shown')}
                onClick={() => pickable.forEach((d) => addPick({ kind: 'driver', id: d.id, name: d.name }))}>+ {t('Todos', 'All')} ({pickable.length})</button>
            )}
          </div>
          <label className="field-label">{t('Agregar grupo', 'Add group')}</label>
          <select className="input" value="" onChange={(e) => { const g = groups.find((x) => x.id === e.target.value); if (g) addPick({ kind: 'group', id: g.id, name: g.name, count: g.count }); }} style={{ marginBottom: 8 }}>
            <option value="">{t('— elegir grupo —', '— choose group —')}</option>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.count})</option>)}
          </select>
          <label className="field-label">{t('Número manual', 'Manual number')}</label>
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <input className="input mono" value={manual} onChange={(e) => setManual(e.target.value)} placeholder="+1 246 555 0100" style={{ flex: 1 }}
              onKeyDown={(e) => { if (e.key === 'Enter' && manual.trim()) { addPick({ kind: 'number', value: manual.trim(), name: manual.trim() }); setManual(''); } }} />
            <button className="btn btn-ghost" style={{ padding: '0 12px' }} onClick={() => { if (manual.trim()) { addPick({ kind: 'number', value: manual.trim(), name: manual.trim() }); setManual(''); } }}>+</button>
          </div>
          {picked.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
              {picked.map((p, i) => (
                <span key={i} className={`badge ${p.kind === 'group' ? 'badge-blue' : p.kind === 'number' ? 'badge-gray' : 'badge-brand'}`} style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                  {p.kind === 'group' ? `👥 ${p.name} (${p.count})` : p.kind === 'number' ? `# ${p.name}` : p.name}
                  <button onClick={() => removePick(i)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'inherit', padding: 0, fontSize: 11 }}>✕</button>
                </span>
              ))}
            </div>
          )}
          <label className="field-label">{t('Mensaje', 'Message')}</label>
          <textarea className="textarea" rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('Escribe un mensaje…', 'Type a message…')} style={{ marginBottom: 10 }} />
          {note && <div className="badge badge-amber" style={{ marginBottom: 10, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{note}</div>}
          <button className="btn btn-primary btn-block" disabled={busy || !picked.length || !text.trim()} onClick={send}>{busy ? '…' : t('Enviar', 'Send')}</button>
        </>) : (<>
          <label className="field-label">{t('Destinatarios', 'Recipients')}</label>
          <select className="input" value={target} onChange={(e) => setTarget(e.target.value)} style={{ marginBottom: 10 }}>
            <option value="all">{t('Todos los conductores', 'All drivers')}</option>
            <optgroup label={t('Por actividad', 'By activity')}>
              {(['active', 'lapsed', 'never'] as DriverActivity[]).map((a) => (
                <option key={a} value={`act:${a}`}>{activityLabel(t, a)} ({byActivity(reachable, a).length})</option>
              ))}
            </optgroup>
            {groups.length > 0 && (
              <optgroup label={t('Grupos', 'Groups')}>
                {groups.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.count})</option>)}
              </optgroup>
            )}
          </select>
          <label className="field-label">{t('Mensaje', 'Message')}</label>
          <textarea className="textarea" rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('Mensaje de difusión…', 'Broadcast message…')} style={{ marginBottom: 10 }} />
          {note && <div className="badge badge-amber" style={{ marginBottom: 10, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{note}</div>}
          <button className="btn btn-primary btn-block" disabled={busy || !text.trim()} onClick={broadcast}>{busy ? '…' : t('Difundir por WhatsApp', 'Broadcast via WhatsApp')}</button>
        </>)}
        <p style={{ fontSize: 11.5, color: 'var(--ink-500)', marginTop: 12, lineHeight: 1.45 }}>
          {t('Requiere EVOLUTION_API_KEY y una instancia conectada.', 'Requires EVOLUTION_API_KEY and a connected instance.')}
        </p>
      </div>
      <GroupsManager groups={groups} onChanged={loadGroups} />
      </div>

      {/* log */}
      <div style={{ flex: 1, minWidth: 260, display: 'grid', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="eyebrow">{t('Conversaciones', 'Message log')}</span>
          <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
            <span style={{ width: 7, height: 7, borderRadius: 99, background: connected ? 'var(--brand)' : 'var(--ink-400)' }} className={connected ? 'live-dot' : ''} />
            <span className="mono" style={{ color: 'var(--ink-500)' }}>{connected ? 'WS' : '—'}</span>
          </span>
        </div>
        {!rows.length && <div className="card" style={{ padding: 16, color: 'var(--ink-500)', fontSize: 13 }}>{t('Sin mensajes todavía.', 'No messages yet.')}</div>}
        {rows.map((m) => {
          const out = m.direction === 'out';
          return (
            <div key={m.id} className="card" style={{ padding: 12, borderLeft: `3px solid ${out ? 'var(--brand)' : 'var(--blue)'}` }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <span className="badge badge-gray">{out ? t('Enviado', 'Outbound') : t('Recibido', 'Inbound')}</span>
                <span className="mono" style={{ fontSize: 12, color: 'var(--ink-600)' }}>{m.contact}</span>
                <span className={`badge ${waStatusBadge[m.status] || 'badge-gray'}`} style={{ marginLeft: 'auto' }}>{m.status}</span>
              </div>
              <div style={{ fontSize: 13.5, whiteSpace: 'pre-wrap' }}>{m.body}</div>
              <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-400)', marginTop: 4 }}>{m.at ? new Date(m.at).toLocaleString() : ''}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const CAP_TYPES: Array<[string, string]> = [['van', 'Van'], ['carro', 'Car'], ['moto', 'Moto'], ['camioneta', 'Pickup'], ['bici', 'Bike']];
const planLineBadge: Record<string, string> = { pending: 'badge-gray', broadcasting: 'badge-blue', filled: 'badge-brand', cancelled: 'badge-red', unfeasible: 'badge-red' };

function DeliveryPlans() {
  const { t, lang } = useI18n();
  const [zones, setZones] = useState<any[]>([]);
  const [elig, setElig] = useState<any[]>([]);
  const [rows, setRows] = useState<any[]>([{ parish: '', packages: 100, preassigned: [] }]);
  const [caps, setCaps] = useState<Record<string, number>>({ van: 120, carro: 80, moto: 50, camioneta: 150, bici: 20 });
  const [name, setName] = useState('');
  const [opDate, setOpDate] = useState<string>(() => new Date(Date.now() + 86400000).toISOString().slice(0, 10)); // default tomorrow
  const [plans, setPlans] = useState<any[]>([]);
  const [sel, setSel] = useState<any>(null);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const [openLine, setOpenLine] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const { connected } = useRoom('ops');

  const loadPlans = () => api.plans().then(setPlans).catch(() => {});
  useEffect(() => { api.zones().then(setZones).catch(() => {}); api.eligibleDrivers().then(setElig).catch(() => {}); loadPlans(); }, []);
  const openPlan = (id: string) => api.plan(id).then(setSel).catch(() => {});

  // live refresh the monitored plan
  const refresh = useCallback(() => { if (sel?.id) openPlan(sel.id); loadPlans(); }, [sel?.id]);
  useEvent('plan.tender.accepted', refresh);
  useEvent('plan.broadcast', refresh);

  const zoneSlug = (raw: string) => {
    const v = String(raw).toLowerCase().trim();
    const z = zones.find((z) => z.slug === v || (z.nameEn || '').toLowerCase() === v || (z.nameEs || '').toLowerCase() === v);
    return z?.slug || v;
  };

  // download an Excel template listing active drivers, for the dispatcher to fill
  // a Parish (dropdown) + Packages + planned hub Arrival per driver, then
  // re-upload to build a pre-assigned plan.
  const downloadTemplate = async () => {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Plan');
    ws.columns = [
      { header: 'ID', key: 'id', width: 38 },
      { header: 'Driver', key: 'driver', width: 22 },
      { header: 'Parish', key: 'parish', width: 20 },
      { header: 'Packages', key: 'packages', width: 12 },
      { header: 'Arrival (HH:MM)', key: 'arrival', width: 16 },
    ];
    ws.getRow(1).font = { bold: true };
    const drivers = elig.length ? elig : [];
    drivers.forEach((d) => ws.addRow({ id: d.id, driver: d.name, parish: '', packages: '', arrival: '' }));

    const names = zones.map((z) => (lang === 'es' ? z.nameEs : z.nameEn));
    const lastRow = Math.max(drivers.length + 1, 200);
    // parish dropdown (inline list ≤255 chars) on the Parish column (C)
    for (let r = 2; r <= lastRow; r++) {
      ws.getCell(`C${r}`).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${names.join(',')}"`] };
      ws.getCell(`E${r}`).numFmt = '@'; // arrival kept as text HH:MM
    }
    const wp = wb.addWorksheet('Parishes');
    wp.columns = [{ header: 'Parish', key: 'name', width: 20 }, { header: 'Slug', key: 'slug', width: 16 }];
    zones.forEach((z) => wp.addRow({ name: lang === 'es' ? z.nameEs : z.nameEn, slug: z.slug }));

    const buf = await wb.xlsx.writeBuffer();
    const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `PasarEx-plan-template-${opDate || new Date().toISOString().slice(0, 10)}.xlsx`;
    a.click(); URL.revokeObjectURL(url);
  };

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file) return;
    try {
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      // prefer the "Plan" sheet (from our template), else the first sheet
      const sheetName = wb.SheetNames.find((n) => n.toLowerCase() === 'plan') || wb.SheetNames[0];
      const json: any[] = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: '' });
      const get = (r: any, keys: string[]) => { const k = Object.keys(r).find((kk) => keys.includes(kk.toLowerCase().trim())); return k ? r[k] : ''; };
      const keys = Object.keys(json[0] || {}).map((k) => k.toLowerCase().trim());
      const isDriverTemplate = keys.some((k) => ['id', 'driverid', 'driver', 'conductor'].includes(k)) && keys.includes('parish');

      if (isDriverTemplate) {
        // per-driver rows -> group by parish, pre-assign each driver with their quantity + arrival
        const map: Record<string, { packages: number; preassigned: string[]; preassignedPackages: Record<string, number>; preassignedArrival: Record<string, string> }> = {};
        let assigned = 0;
        const normTime = (v: any) => { const s = String(v ?? '').trim(); const m = s.match(/^(\d{1,2}):(\d{2})/); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : ''; };
        for (const r of json) {
          const parish = zoneSlug(get(r, ['parish', 'zone', 'zona']));
          const pkg = parseInt(String(get(r, ['packages', 'quantity', 'qty', 'paquetes'])), 10) || 0;
          const ident = String(get(r, ['id', 'driverid']) || get(r, ['phone', 'celular']) || '').trim();
          const arrival = normTime(get(r, ['arrival (hh:mm)', 'arrival', 'llegada', 'hora']));
          if (!parish || pkg <= 0 || !ident) continue;
          const m = map[parish] || (map[parish] = { packages: 0, preassigned: [], preassignedPackages: {}, preassignedArrival: {} });
          m.packages += pkg;
          if (!m.preassigned.includes(ident)) m.preassigned.push(ident);
          m.preassignedPackages[ident] = (m.preassignedPackages[ident] || 0) + pkg;
          if (arrival) m.preassignedArrival[ident] = arrival;
          assigned++;
        }
        const parsed = Object.entries(map).map(([parish, m]) => ({ parish, packages: m.packages, preassigned: m.preassigned, preassignedPackages: m.preassignedPackages, preassignedArrival: m.preassignedArrival }));
        if (!parsed.length) { setNote(t('Ningún conductor con parroquia y paquetes. Llena Parish y Packages.', 'No driver rows with a parish + packages. Fill Parish and Packages.')); return; }
        setRows(parsed);
        setNote(t(`${assigned} conductores pre-asignados en ${parsed.length} parroquias.`, `${assigned} drivers pre-assigned across ${parsed.length} parishes.`));
        return;
      }

      // legacy parish/packages/preassigned rows
      const parsed = json.map((r) => ({
        parish: zoneSlug(get(r, ['parish', 'zone', 'zona'])),
        packages: parseInt(String(get(r, ['packages', 'quantity', 'qty', 'paquetes'])), 10) || 0,
        preassigned: String(get(r, ['preassigned', 'drivers', 'conductores']) || '').split(/[;,]/).map((s) => s.trim()).filter(Boolean),
      })).filter((l) => l.packages > 0);
      if (!parsed.length) { setNote(t('No se encontraron filas válidas (columnas: parish, packages, preassigned).', 'No valid rows found (columns: parish, packages, preassigned).')); return; }
      setRows(parsed); setNote(t(`${parsed.length} filas cargadas del archivo.`, `${parsed.length} rows loaded from file.`));
    } catch (err: any) { setNote(t('Error al leer el archivo: ', 'Failed to read file: ') + err.message); }
  };

  const setRow = (i: number, patch: any) => setRows((rs) => rs.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  const addRow = () => setRows((rs) => [...rs, { parish: '', packages: 100, preassigned: [] }]);
  const delRow = (i: number) => setRows((rs) => rs.filter((_, idx) => idx !== i));

  const create = async () => {
    const lines = rows.filter((r) => r.parish && r.packages > 0).map((r) => ({
      parish: r.parish, packages: Number(r.packages),
      preassigned: Array.isArray(r.preassigned) ? r.preassigned : String(r.preassigned || '').split(/[;,]/).map((s: string) => s.trim()).filter(Boolean),
      ...(r.preassignedPackages ? { preassignedPackages: r.preassignedPackages } : {}),
      ...(r.preassignedArrival ? { preassignedArrival: r.preassignedArrival } : {}),
    }));
    if (!lines.length) { setNote(t('Agrega al menos una parroquia con paquetes.', 'Add at least one parish with packages.')); return; }
    setBusy('create'); setNote('');
    try {
      const p = await api.createPlan({ name: name || undefined, operationalDate: opDate || undefined, lines, vehicleCapacities: caps });
      await loadPlans(); setSel(p);
      setNote(t(`Plan ${p.reference} creado (borrador). Ahora difúndelo.`, `Plan ${p.reference} created (draft). Now broadcast it.`));
    } catch (e: any) { setNote(e.message); } finally { setBusy(''); }
  };
  const broadcast = async (id: string) => { setBusy(id); try { setSel(await api.broadcastPlan(id)); await loadPlans(); } catch (e: any) { setNote(e.message); } finally { setBusy(''); } };
  const rebroadcast = async (id: string) => { setBusy(id); setNote(''); try { const p = await api.rebroadcastPlan(id); setSel(p); await loadPlans(); const offered = p.lines.reduce((s: number, l: any) => s + (l.tenders?.offered || 0), 0); setNote(t(`Re-difundido. ${offered} ofertas abiertas.`, `Re-broadcast. ${offered} open offers.`)); } catch (e: any) { setNote(e.message); } finally { setBusy(''); } };

  const pctOf = (l: any) => Math.min(100, Math.round((l.acceptedPackages / Math.max(1, l.requiredPackages)) * 100));

  return (
    <div style={{ display: 'flex', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      {/* builder */}
      <div style={{ flex: 1, minWidth: 300, display: 'grid', gap: 14 }}>
        <div className="card" style={{ padding: 18 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <span className="eyebrow">{t('Nuevo plan de entrega', 'New delivery plan')} · {t('Recogida', 'Pickup')}: PasarEx Hub</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input ref={fileRef} type="file" accept=".csv,.xlsx,.xls" style={{ display: 'none' }} onChange={onFile} />
              <button className="btn btn-ghost" style={{ padding: '6px 12px' }} onClick={downloadTemplate} title={t('Plantilla Excel con conductores activos', 'Excel template with active drivers')}>⬇ {t('Plantilla', 'Template')}</button>
              <button className="btn btn-ghost" style={{ padding: '6px 12px' }} onClick={() => fileRef.current?.click()}>{t('Subir CSV/Excel', 'Upload CSV/Excel')}</button>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 10, marginBottom: 12 }}>
            <input className="input" placeholder={t('Nombre del plan (opcional)', 'Plan name (optional)')} value={name} onChange={(e) => setName(e.target.value)} style={{ flex: 1 }} />
            <label style={{ fontSize: 11, color: 'var(--ink-500)' }}>{t('Fecha operativa', 'Operational date')}<br />
              <input className="input mono" type="date" value={opDate} onChange={(e) => setOpDate(e.target.value)} />
            </label>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead><tr style={{ textAlign: 'left', color: 'var(--ink-500)' }}>
                <th style={{ padding: '4px 6px' }}>{t('Parroquia', 'Parish')}</th>
                <th style={{ padding: '4px 6px', width: 90 }}>{t('Paquetes', 'Packages')}</th>
                <th style={{ padding: '4px 6px' }}>{t('Pre-asignar conductores', 'Pre-assign drivers')}</th>
                <th></th>
              </tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    <td style={{ padding: '3px 6px' }}>
                      <select className="select" value={r.parish} onChange={(e) => setRow(i, { parish: e.target.value })}>
                        <option value="">—</option>
                        {zones.map((z) => <option key={z.slug} value={z.slug}>{lang === 'es' ? z.nameEs : z.nameEn}</option>)}
                      </select>
                    </td>
                    <td style={{ padding: '3px 6px' }}><input className="input mono" type="number" value={r.packages} onChange={(e) => setRow(i, { packages: e.target.value })} /></td>
                    <td style={{ padding: '3px 6px', minWidth: 190 }}>
                      <select className="select" value="" onChange={(e) => { const id = e.target.value; if (id && !(r.preassigned || []).includes(id)) setRow(i, { preassigned: [...(r.preassigned || []), id] }); }}>
                        <option value="">{elig.length ? t('+ conductor elegible', '+ eligible driver') : t('(sin conductores elegibles)', '(no eligible drivers)')}</option>
                        {elig.filter((d) => !(r.preassigned || []).includes(d.id)).map((d) => (
                          <option key={d.id} value={d.id}>{d.name}{d.vehicle ? ` · ${d.vehicle}` : ''}</option>
                        ))}
                      </select>
                      {(r.preassigned || []).length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                          {(r.preassigned || []).map((id: string) => {
                            const d = elig.find((x) => x.id === id);
                            return (
                              <span key={id} className="badge badge-amber" style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                                {d ? d.name : id}
                                <button onClick={() => setRow(i, { preassigned: (r.preassigned || []).filter((x: string) => x !== id) })}
                                  style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'inherit', padding: 0, fontSize: 11 }}>✕</button>
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </td>
                    <td style={{ padding: '3px 6px' }}><button className="btn btn-ghost" style={{ padding: '4px 9px' }} onClick={() => delRow(i)}>✕</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button className="btn btn-ghost" style={{ marginTop: 8, padding: '6px 12px' }} onClick={addRow}>+ {t('Parroquia', 'Parish')}</button>

          <div style={{ marginTop: 14 }}>
            <div className="eyebrow" style={{ marginBottom: 8 }}>{t('Paquetes por vehículo (perfil de flete)', 'Packages per vehicle (freight profile)')}</div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              {CAP_TYPES.map(([k, label]) => (
                <label key={k} style={{ fontSize: 12, color: 'var(--ink-600)' }}>{t(label, label)}<br />
                  <input className="input mono" style={{ width: 70 }} type="number" value={caps[k]} onChange={(e) => setCaps({ ...caps, [k]: Number(e.target.value) })} />
                </label>
              ))}
            </div>
          </div>

          {note && <div className="badge badge-amber" style={{ marginTop: 12, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{note}</div>}
          <button className="btn btn-dark btn-block" style={{ marginTop: 12 }} disabled={busy === 'create'} onClick={create}>{busy === 'create' ? '…' : t('Crear plan', 'Create plan')}</button>
        </div>

        {/* plan list */}
        <div className="card" style={{ overflow: 'hidden' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
            <thead><tr style={{ textAlign: 'left', color: 'var(--ink-500)', background: 'var(--surface-2)' }}>
              <th style={{ padding: '10px 16px' }}>{t('Plan', 'Plan')}</th><th style={{ padding: '10px 16px' }}>{t('Estado', 'Status')}</th><th></th>
            </tr></thead>
            <tbody>
              {plans.map((p) => (
                <tr key={p.id} onClick={() => openPlan(p.id)} style={{ borderTop: '1px solid var(--line)', cursor: 'pointer', background: sel?.id === p.id ? 'var(--brand-tint)' : undefined }}>
                  <td style={{ padding: '10px 16px', fontWeight: 600 }}>{p.reference}<div className="mono" style={{ fontSize: 11, color: 'var(--ink-500)', fontWeight: 400 }}>{p.name || '—'}</div></td>
                  <td style={{ padding: '10px 16px' }}><span className={`badge ${p.status === 'completed' ? 'badge-brand' : p.status === 'broadcasting' ? 'badge-blue' : 'badge-gray'}`}>{p.status}</span></td>
                  <td style={{ padding: '10px 16px' }}>{p.status === 'draft' && <button className="btn btn-primary" style={{ padding: '5px 11px' }} disabled={busy === p.id} onClick={(e) => { e.stopPropagation(); broadcast(p.id); }}>{t('Difundir', 'Broadcast')}</button>}</td>
                </tr>
              ))}
              {!plans.length && <tr><td colSpan={3} style={{ padding: 16, color: 'var(--ink-500)' }}>{t('Sin planes todavía.', 'No plans yet.')}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {/* monitor */}
      {sel && (
        <div className="card" style={{ width: 380, maxWidth: '100%', flexShrink: 0, padding: 18, position: 'sticky', top: 0 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="eyebrow">{sel.reference}</span>
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span className={`badge ${sel.status === 'completed' ? 'badge-brand' : sel.status === 'broadcasting' ? 'badge-blue' : sel.status === 'unfeasible' || sel.status === 'cancelled' ? 'badge-red' : 'badge-gray'}`}>{sel.status === 'unfeasible' ? t('no viable', 'unfeasible') : sel.status}</span>
              <span style={{ width: 7, height: 7, borderRadius: 99, background: connected ? 'var(--brand)' : 'var(--ink-400)' }} className={connected ? 'live-dot' : ''} />
            </span>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--ink-500)', margin: '4px 0 14px' }}>{sel.operationalDate ? `${sel.operationalDate} · ` : ''}{t('Recogida', 'Pickup')}: {sel.hubName} · {t('por escasez de conductores', 'by driver scarcity')}</div>
          {sel.status === 'draft' && <button className="btn btn-primary btn-block" style={{ marginBottom: 14 }} disabled={busy === sel.id} onClick={() => broadcast(sel.id)}>{t('Difundir plan', 'Broadcast plan')}</button>}
          {(sel.status === 'broadcasting' || sel.status === 'unfeasible') && (
            <button className="btn btn-ghost btn-block" style={{ marginBottom: 14 }} disabled={busy === sel.id} onClick={() => rebroadcast(sel.id)}>
              {busy === sel.id ? '…' : `↻ ${t('Re-difundir a conductores elegibles', 'Re-broadcast to eligible drivers')}`}
            </button>
          )}
          <div style={{ display: 'grid', gap: 12 }}>
            {sel.lines.map((l: any) => {
              const recips = l.recipients || [];
              const open = openLine === l.id;
              const rBadge = (s: string) => s === 'accepted' || s === 'auto_accepted' ? 'badge-brand' : s === 'declined' ? 'badge-amber' : s === 'cancelled' ? 'badge-red' : 'badge-gray';
              return (
              <div key={l.id} onClick={() => setOpenLine(open ? null : l.id)} style={{ cursor: recips.length ? 'pointer' : 'default' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 4 }}>
                  <span style={{ fontWeight: 600, fontSize: 13.5 }}>{zones.find((z) => z.slug === l.parish) ? (lang === 'es' ? zones.find((z) => z.slug === l.parish).nameEs : zones.find((z) => z.slug === l.parish).nameEn) : l.parish}</span>
                  <span className="mono" style={{ fontSize: 12 }}>{l.acceptedPackages}/{l.requiredPackages}</span>
                </div>
                <div style={{ height: 7, borderRadius: 99, background: 'var(--line)', overflow: 'hidden' }}>
                  <div style={{ width: `${pctOf(l)}%`, height: '100%', background: l.status === 'filled' ? 'var(--brand)' : 'var(--blue)', transition: 'width .4s' }} />
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 5, flexWrap: 'wrap', alignItems: 'center' }}>
                  <span className={`badge ${planLineBadge[l.status] || 'badge-gray'}`}>{l.status}</span>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{l.eligibleCount} {t('elegibles', 'eligible')}</span>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>· {l.tenders.accepted + l.tenders.autoAccepted} {t('acept.', 'acc.')} / {l.tenders.offered} {t('ofrec.', 'off.')}</span>
                  {l.preassignedCount > 0 && <span className="badge badge-amber">{l.preassignedCount} {t('pre-asig.', 'pre-assgn')}</span>}
                  {recips.length > 0 && <span className="mono" style={{ fontSize: 11, color: 'var(--brand-ink)', marginLeft: 'auto' }}>{open ? '▾' : '▸'} {recips.length} {t('enviados', 'sent to')}</span>}
                </div>
                {open && recips.length > 0 && (
                  <div style={{ marginTop: 8, padding: '8px 10px', background: 'var(--surface-2)', borderRadius: 9, display: 'grid', gap: 6 }}>
                    {recips.map((r: any, i: number) => (
                      <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                        <span style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{r.name}{r.preassigned ? ' ★' : ''}</span>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{r.vehicle} · {r.packages}</span>
                        <span className={`badge ${rBadge(r.status)}`}>{r.status === 'auto_accepted' ? t('auto', 'auto') : r.status}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );})}
          </div>
        </div>
      )}
    </div>
  );
}

function useIsMobile(bp = 820) {
  const [m, setM] = useState<boolean>(typeof window !== 'undefined' ? window.innerWidth <= bp : false);
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${bp}px)`);
    const on = () => setM(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [bp]);
  return m;
}

function Shell({ me, onLogout }: { me: any; onLogout: () => void }) {
  const { t } = useI18n();
  const [tab, setTab] = useState<string>('dashboard');
  const isMobile = useIsMobile();
  const [drawer, setDrawer] = useState(false);
  const pick = (id: string) => { setTab(id); setDrawer(false); };

  // live count of documents awaiting review — the security "notification"
  const canReview = me?.role === 'admin' || me?.role === 'security_officer';
  const [reviewCount, setReviewCount] = useState(0);
  const refreshReviewCount = useCallback(() => {
    if (canReview) api.documentReviewCount().then((r) => setReviewCount(r.pending)).catch(() => {});
  }, [canReview]);
  useRoom('ops');
  useEffect(() => { refreshReviewCount(); }, [refreshReviewCount]);
  useEvent('document.pending', useCallback(() => refreshReviewCount(), [refreshReviewCount]));
  useEvent('document.reviewed', useCallback(() => refreshReviewCount(), [refreshReviewCount]));

  return (
    <div style={{ display: 'flex', height: '100vh', maxHeight: '100dvh', background: 'var(--paper)' }}>
      {/* sidebar — fixed off-canvas drawer on mobile, static column on desktop */}
      <div style={{
        width: 230, flexShrink: 0, background: 'var(--ink-900)', color: '#fff',
        display: 'flex', flexDirection: 'column', padding: 16,
        ...(isMobile ? {
          position: 'fixed', top: 0, bottom: 0, left: 0, zIndex: 50, width: 250,
          transform: drawer ? 'translateX(0)' : 'translateX(-100%)',
          transition: 'transform .25s ease', boxShadow: drawer ? 'var(--shadow-lg)' : 'none',
        } : {}),
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 28, padding: '4px 6px' }}>
          <div style={{ width: 30, height: 30, borderRadius: 8, background: 'var(--brand)' }} />
          <span className="display" style={{ fontSize: 16, fontWeight: 600 }}>PasarEx<span style={{ color: 'var(--brand)' }}>LM</span></span>
        </div>
        {TABS.filter(([id]) => !TAB_ROLES[id] || TAB_ROLES[id].includes(me?.role)).map(([id, es, en]) => (
          <button key={id} onClick={() => pick(id)}
            style={{ display: 'flex', alignItems: 'center', gap: 8, textAlign: 'left', border: 'none', borderRadius: 9, padding: '10px 12px', marginBottom: 4,
              fontSize: 14, fontWeight: 600, background: tab === id ? 'var(--brand)' : 'transparent',
              color: tab === id ? '#063' : 'rgba(255,255,255,.65)' }}>
            <span style={{ flex: 1 }}>{t(es, en)}</span>
            {id === 'reviews' && reviewCount > 0 && (
              <span style={{ background: 'var(--red-ink, #d9342b)', color: '#fff', borderRadius: 999, fontSize: 11, fontWeight: 700, minWidth: 18, height: 18, padding: '0 5px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{reviewCount}</span>
            )}
          </button>
        ))}
        <div style={{ marginTop: 'auto', fontSize: 12, color: 'rgba(255,255,255,.5)' }}>
          <div style={{ marginBottom: 8 }}>{me?.email}<br /><span className="mono">{me?.role}</span></div>
          <button onClick={onLogout} className="btn btn-ghost" style={{ color: '#fff', borderColor: 'rgba(255,255,255,.2)', width: '100%' }}>
            {t('Salir', 'Sign out')}
          </button>
        </div>
      </div>
      {isMobile && drawer && (
        <div onClick={() => setDrawer(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', zIndex: 40 }} />
      )}

      {/* main */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: isMobile ? '12px 16px' : '16px 24px', borderBottom: '1px solid var(--line)', background: 'var(--surface)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            {isMobile && (
              <button onClick={() => setDrawer(true)} aria-label="Menu" className="btn btn-ghost" style={{ padding: '7px 11px', fontSize: 17, lineHeight: 1 }}>☰</button>
            )}
            <div style={{ minWidth: 0 }}>
              <span className="eyebrow">{t('Operaciones · Barbados', 'Operations · Barbados')}</span>
              <h1 className="display" style={{ fontSize: isMobile ? 18 : 22, margin: '2px 0 0', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {t(TABS.find((x) => x[0] === tab)![1], TABS.find((x) => x[0] === tab)![2])}
              </h1>
            </div>
          </div>
          <LangToggle />
        </div>
        <div className="scroll" style={{ flex: 1, overflowY: 'auto', padding: isMobile ? 14 : 24 }}>
          {tab === 'dashboard' && <Dashboard role={me?.role} />}
          {tab === 'map' && <LiveMap role={me?.role} />}
          {tab === 'approvals' && <Approvals role={me?.role} />}
          {tab === 'reviews' && <DocumentReviews onChanged={refreshReviewCount} />}
          {tab === 'compliance' && <Compliance />}
          {tab === 'plans' && <DeliveryPlans />}
          {tab === 'masstenders' && <MassTenders role={me?.role} />}
          {tab === 'drivers' && <Drivers role={me?.role} />}
          {tab === 'messages' && <Messages />}
          {tab === 'users' && <UsersManager />}
          {tab === 'ratecards' && <RateCards role={me?.role} />}
          {tab === 'legal' && <Legal role={me?.role} />}
          {tab === 'config' && <Config />}
        </div>
      </div>
    </div>
  );
}

function Kpi({ label, value, sub }: { label: string; value: any; sub?: string }) {
  return (
    <div className="card" style={{ padding: 18 }}>
      <div className="eyebrow">{label}</div>
      <div className="display" style={{ fontSize: 32, margin: '6px 0 0' }}>{value}</div>
      {sub && <div style={{ fontSize: 12.5, color: 'var(--ink-500)' }}>{sub}</div>}
    </div>
  );
}

// Filtered Excel export of daily route details (admin + dispatcher). Builds the
// workbook client-side with exceljs, fed by GET /day-sheets/export.
function DailyExport({ role }: { role?: string }) {
  const { t } = useI18n();
  const canExport = role === 'admin' || role === 'dispatcher';
  const [open, setOpen] = useState(false);
  const [drivers, setDrivers] = useState<any[]>([]);
  const [groups, setGroups] = useState<any[]>([]);
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 6 * 864e5).toISOString().slice(0, 10);
  const [from, setFrom] = useState(weekAgo);
  const [to, setTo] = useState(today);
  const [driverId, setDriverId] = useState('');
  const [groupId, setGroupId] = useState('');
  const [activity, setActivity] = useState<DriverActivity>('all');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  useEffect(() => { if (open) { api.drivers().then(setDrivers).catch(() => {}); api.driverGroups().then(setGroups).catch(() => {}); } }, [open]);
  if (!canExport) return null;

  const run = async () => {
    setBusy(true); setNote('');
    try {
      const data = await api.daySheetExport(from, to, driverId || undefined, groupId || undefined);
      if (!data.rows.length) { setNote(t('Sin datos para ese filtro.', 'No data for that filter.')); setBusy(false); return; }
      const ExcelJS = (await import('exceljs')).default;
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Daily routes');
      ws.columns = [
        { header: t('Fecha', 'Date'), key: 'date', width: 12 },
        { header: t('Conductor', 'Driver'), key: 'driver', width: 22 },
        { header: t('Celular', 'Phone'), key: 'phone', width: 14 },
        { header: t('Vehículo', 'Vehicle'), key: 'vehicle', width: 10 },
        { header: t('Placa', 'Plate'), key: 'plate', width: 10 },
        { header: t('Nivel', 'Tier'), key: 'tier', width: 11 },
        { header: t('Grupos', 'Groups'), key: 'groups', width: 16 },
        { header: t('Estado', 'Status'), key: 'status', width: 12 },
        { header: t('Planeada', 'Planned'), key: 'plannedArrival', width: 9 },
        { header: t('Llegada hub', 'Hub arrival'), key: 'hubArrival', width: 11 },
        { header: t('Retraso (min)', 'Late (min)'), key: 'arrivalDeltaMin', width: 11 },
        { header: t('Salida', 'Departure'), key: 'departure', width: 10 },
        { header: t('Regreso', 'Return'), key: 'returned', width: 9 },
        { header: t('Recogidos', 'Picked'), key: 'packagesPicked', width: 10 },
        { header: t('Entregados', 'Delivered'), key: 'delivered', width: 11 },
        { header: t('Devueltos', 'Ret. pkgs'), key: 'packagesReturned', width: 11 },
        { header: t('Éxito %', 'Success %'), key: 'successRate', width: 10 },
        { header: t('Mi. inicial', 'Start mi'), key: 'startMileage', width: 11 },
        { header: t('Mi. final', 'End mi'), key: 'endMileage', width: 10 },
        { header: t('Millaje', 'Mileage'), key: 'mileage', width: 10 },
      ];
      ws.getRow(1).font = { bold: true };
      data.rows.forEach((r: any) => ws.addRow(r));
      const T = data.totals;
      const tr = ws.addRow({
        date: 'TOTAL', driver: `${T.drivers} ${t('conductores', 'drivers')}`, status: `${T.daySheets} ${t('días', 'days')}`,
        packagesPicked: T.packagesPicked, delivered: T.packagesDelivered, packagesReturned: T.packagesReturned,
        successRate: T.successRate, mileage: T.mileage,
      });
      tr.font = { bold: true };
      const buf = await wb.xlsx.writeBuffer();
      const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `PasarEx-daily-routes-${from}_${to}.xlsx`; a.click(); URL.revokeObjectURL(url);
      setOpen(false);
    } catch (e: any) { setNote(e.message || 'Error'); } finally { setBusy(false); }
  };

  return (
    <>
      <button className="btn btn-ghost" style={{ padding: '6px 12px' }} onClick={() => setOpen(true)}>⬇ {t('Exportar Excel', 'Export Excel')}</button>
      {open && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'rgba(0,0,0,.3)', display: 'grid', placeItems: 'center', padding: 16 }} onClick={() => !busy && setOpen(false)}>
          <div className="card" style={{ padding: 20, width: 360, maxWidth: '100%' }} onClick={(e) => e.stopPropagation()}>
            <div className="eyebrow" style={{ marginBottom: 12 }}>{t('Exportar detalle diario', 'Export daily route detail')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div><label className="field-label">{t('Desde', 'From')}</label><input className="input mono" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
              <div><label className="field-label">{t('Hasta', 'To')}</label><input className="input mono" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
            </div>
            <label className="field-label" style={{ marginTop: 10 }}>{t('Conductor', 'Driver')}</label>
            <ActivitySelect value={activity} onChange={(a) => { setActivity(a); setDriverId(''); }} rows={drivers} style={{ marginBottom: 6 }} />
            <select className="input" value={driverId} onChange={(e) => setDriverId(e.target.value)}>
              <option value="">{t('Todos', 'All')}</option>
              {byActivity(drivers, activity).map((dd) => <option key={dd.id} value={dd.id}>{dd.name}</option>)}
            </select>
            <label className="field-label" style={{ marginTop: 10 }}>{t('Grupo', 'Group')}</label>
            <select className="input" value={groupId} disabled={!!driverId} onChange={(e) => setGroupId(e.target.value)}>
              <option value="">{t('Todos', 'All')}</option>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.count})</option>)}
            </select>
            {driverId && <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-400)', marginTop: 4 }}>{t('El filtro de conductor tiene prioridad sobre el grupo.', 'Driver filter overrides group.')}</div>}
            {note && <div className="badge badge-red" style={{ marginTop: 10, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{note}</div>}
            <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
              <button className="btn btn-ghost" style={{ flex: 1 }} disabled={busy} onClick={() => setOpen(false)}>{t('Cancelar', 'Cancel')}</button>
              <button className="btn btn-primary" style={{ flex: 1 }} disabled={busy} onClick={run}>{busy ? '…' : t('Descargar', 'Download')}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// Mass tenders ("open calls"): no route, drivers pick a hub loading window.
const massStatusBadge: Record<string, string> = { draft: 'badge-gray', open: 'badge-blue', filled: 'badge-brand', closed: 'badge-gray', cancelled: 'badge-red' };
function MassTenders({ role }: { role?: string }) {
  const { t } = useI18n();
  const canEdit = role === 'admin' || role === 'dispatcher';
  const [rows, setRows] = useState<any[] | null>(null);
  const [sel, setSel] = useState<any>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const { connected } = useRoom('ops');

  const load = useCallback(() => { api.massTenders().then((r) => { setRows(r); setSel((s: any) => s ? r.find((x: any) => x.id === s.id) || null : null); }).catch(() => setRows([])); }, []);
  useEffect(() => { load(); }, [load]);
  useEvent('mass.tender.accepted', useCallback(() => load(), [load]));
  useEvent('mass.tender.updated', useCallback(() => load(), [load]));

  const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  const blank = { name: '', operationalDate: tomorrow, hubName: 'PasarEx Hub', windowStart: '06:00', windowEnd: '10:00', slotMinutes: 30, maxConcurrent: 3, driversNeeded: 10 };
  const [form, setForm] = useState<any>(blank);
  const setF = (k: string, v: any) => setForm((f: any) => ({ ...f, [k]: v }));
  const toMin = (s: string) => { const [h, m] = (s || '').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
  const slotCount = Math.max(0, Math.floor((toMin(form.windowEnd) - toMin(form.windowStart)) / (form.slotMinutes || 1)));

  const create = async () => {
    setBusy(true); setNote('');
    try {
      const body = { ...form, slotMinutes: Number(form.slotMinutes), maxConcurrent: Number(form.maxConcurrent), driversNeeded: Number(form.driversNeeded) };
      const created = await api.createMassTender(body);
      setCreating(false); setForm(blank); await load(); setSel(created);
    } catch (e: any) { setNote(e.message); } finally { setBusy(false); }
  };
  const act = async (fn: () => Promise<any>) => { setBusy(true); setNote(''); try { await fn(); await load(); } catch (e: any) { setNote(e.message); } finally { setBusy(false); } };
  const del = async (m: any) => { if (window.confirm(t(`¿Eliminar la convocatoria ${m.reference}?`, `Delete open call ${m.reference}?`))) act(() => api.deleteMassTender(m.id)); };

  return (
    <div style={{ display: 'flex', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <div style={{ flex: 1, minWidth: 300, display: 'grid', gap: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="eyebrow">{t('Convocatorias (llamado abierto al hub)', 'Open calls (report to hub)')}</span>
          <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
            <span style={{ width: 7, height: 7, borderRadius: 99, background: connected ? 'var(--brand)' : 'var(--ink-400)' }} className={connected ? 'live-dot' : ''} />
            <span className="mono" style={{ color: 'var(--ink-500)' }}>{connected ? 'WS' : '—'}</span>
          </span>
          {canEdit && !creating && <button className="btn btn-primary" style={{ padding: '6px 12px' }} onClick={() => { setCreating(true); setSel(null); }}>+ {t('Convocatoria', 'Open call')}</button>}
        </div>

        {creating && (
          <div className="card" style={{ padding: 16 }}>
            <div className="eyebrow" style={{ marginBottom: 10 }}>{t('Nueva convocatoria', 'New open call')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 10 }}>
              <div><label className="field-label">{t('Nombre (opcional)', 'Name (optional)')}</label><input className="input" value={form.name} onChange={(e) => setF('name', e.target.value)} /></div>
              <div><label className="field-label">{t('Fecha', 'Date')}</label><input className="input mono" type="date" value={form.operationalDate} onChange={(e) => setF('operationalDate', e.target.value)} /></div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 6 }}>
              <div><label className="field-label">{t('Ventana: inicio', 'Window start')}</label><input className="input mono" type="time" value={form.windowStart} onChange={(e) => setF('windowStart', e.target.value)} /></div>
              <div><label className="field-label">{t('Ventana: fin', 'Window end')}</label><input className="input mono" type="time" value={form.windowEnd} onChange={(e) => setF('windowEnd', e.target.value)} /></div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10, marginTop: 6 }}>
              <div><label className="field-label">{t('Franja (min)', 'Slot (min)')}</label><input className="input mono" type="number" value={form.slotMinutes} onChange={(e) => setF('slotMinutes', e.target.value)} /></div>
              <div><label className="field-label">{t('Máx/franja', 'Max/slot')}</label><input className="input mono" type="number" value={form.maxConcurrent} onChange={(e) => setF('maxConcurrent', e.target.value)} /></div>
              <div><label className="field-label">{t('Conductores', 'Drivers')}</label><input className="input mono" type="number" value={form.driversNeeded} onChange={(e) => setF('driversNeeded', e.target.value)} /></div>
            </div>
            <div className="mono" style={{ fontSize: 11, color: 'var(--ink-500)', marginTop: 8 }}>
              {slotCount} {t('franjas', 'windows')} × {form.maxConcurrent} = {slotCount * (Number(form.maxConcurrent) || 0)} {t('cupos; se necesitan', 'slots; need')} {form.driversNeeded}
            </div>
            {note && <div className="badge badge-red" style={{ marginTop: 10, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{note}</div>}
            <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
              <button className="btn btn-ghost" style={{ flex: 1 }} onClick={() => { setCreating(false); setNote(''); }}>{t('Cancelar', 'Cancel')}</button>
              <button className="btn btn-primary" style={{ flex: 1 }} disabled={busy || slotCount < 1} onClick={create}>{busy ? '…' : t('Crear borrador', 'Create draft')}</button>
            </div>
          </div>
        )}

        {!rows && <div style={{ color: 'var(--ink-500)' }}>…</div>}
        {rows && !rows.length && !creating && <div className="card" style={{ padding: 20, color: 'var(--ink-500)' }}>{t('Aún no hay convocatorias.', 'No open calls yet.')}</div>}
        {rows && rows.map((m) => (
          <div key={m.id} className="card" style={{ padding: 14, cursor: 'pointer', outline: sel?.id === m.id ? '2px solid var(--brand)' : 'none' }} onClick={() => { setSel(m); setCreating(false); }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="mono" style={{ fontWeight: 700 }}>{m.reference}</span>
              {m.name && <span style={{ fontSize: 13, color: 'var(--ink-600)' }}>{m.name}</span>}
              <span className={`badge ${massStatusBadge[m.status] || 'badge-gray'}`}>{m.status}</span>
              <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)', marginLeft: 'auto' }}>{m.operationalDate} · {m.windowStart}–{m.windowEnd}</span>
            </div>
            <div style={{ display: 'flex', gap: 10, marginTop: 8, fontSize: 12.5, color: 'var(--ink-600)', flexWrap: 'wrap' }}>
              <span><b>{m.accepted}</b>/{m.driversNeeded} {t('aceptados', 'accepted')}</span>
              <span>· {m.slots.length} {t('franjas', 'windows')} × {m.maxConcurrent}</span>
              <span className="mono" style={{ color: 'var(--ink-400)' }}>· {m.hubName}</span>
            </div>
          </div>
        ))}
      </div>

      {sel && (
        <div className="card" style={{ width: 340, maxWidth: '100%', flexShrink: 0, padding: 18, position: 'sticky', top: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="mono" style={{ fontWeight: 700 }}>{sel.reference}</span>
            <span className={`badge ${massStatusBadge[sel.status] || 'badge-gray'}`}>{sel.status}</span>
            <button className="btn btn-ghost" style={{ marginLeft: 'auto', padding: '2px 8px' }} onClick={() => setSel(null)}>✕</button>
          </div>
          <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-500)', margin: '6px 0 12px' }}>{sel.operationalDate} · {sel.hubName} · {sel.windowStart}–{sel.windowEnd}</div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginBottom: 10 }}>
            <span style={{ fontSize: 22, fontWeight: 700 }}>{sel.accepted}</span>
            <span style={{ color: 'var(--ink-500)' }}>/ {sel.driversNeeded} {t('conductores', 'drivers')}</span>
          </div>
          {/* slots */}
          <div className="eyebrow" style={{ fontSize: 9.5, marginBottom: 6 }}>{t('Franjas de carga', 'Loading windows')}</div>
          <div style={{ display: 'grid', gap: 6 }}>
            {sel.slots.map((s: any) => (
              <div key={s.start} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                <span className="mono" style={{ minWidth: 92 }}>{s.label}</span>
                <div style={{ flex: 1, height: 7, borderRadius: 4, background: 'var(--surface-2)', overflow: 'hidden' }}>
                  <div style={{ width: `${(s.accepted / s.capacity) * 100}%`, height: '100%', background: s.full ? 'var(--brand)' : 'var(--brand-ink)' }} />
                </div>
                <span className="mono" style={{ minWidth: 30, textAlign: 'right', color: s.full ? 'var(--brand-ink)' : 'var(--ink-500)' }}>{s.accepted}/{s.capacity}</span>
              </div>
            ))}
          </div>
          {/* acceptance list */}
          {sel.acceptanceList?.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div className="eyebrow" style={{ fontSize: 9.5, marginBottom: 6 }}>{t('Aceptaron', 'Accepted')}</div>
              <div style={{ display: 'grid', gap: 4 }}>
                {sel.acceptanceList.map((a: any) => (
                  <div key={a.driverId} style={{ display: 'flex', gap: 8, fontSize: 12.5 }}>
                    <span className="mono" style={{ color: 'var(--brand-ink)', minWidth: 46 }}>{a.slotStart}</span>
                    <span>{a.driver}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {canEdit && (
            <>
              {note && <div className="badge badge-red" style={{ marginTop: 12, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{note}</div>}
              <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
                {(sel.status === 'draft' || sel.status === 'closed') && <button className="btn btn-primary" style={{ flex: 1 }} disabled={busy} onClick={() => act(() => api.openMassTender(sel.id))}>{t('Abrir', 'Open')}</button>}
                {(sel.status === 'open' || sel.status === 'filled') && <button className="btn btn-ghost" style={{ flex: 1 }} disabled={busy} onClick={() => act(() => api.closeMassTender(sel.id))}>{t('Cerrar', 'Close')}</button>}
                {sel.status !== 'cancelled' && <button className="btn btn-ghost" style={{ flex: 1, color: 'var(--red-ink, #d9342b)' }} disabled={busy} onClick={() => act(() => api.cancelMassTender(sel.id))}>{t('Cancelar', 'Cancel')}</button>}
                <button className="btn btn-ghost" style={{ padding: '6px 10px', color: 'var(--red-ink, #d9342b)' }} disabled={busy} onClick={() => del(sel)}>✕</button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Dashboard({ role }: { role?: string }) {
  const { t } = useI18n();
  const [o, setO] = useState<any>(null);
  const [period, setPeriod] = useState<'day' | 'week' | 'month'>('week');
  const [group, setGroup] = useState('all');
  const [groups, setGroups] = useState<any[]>([]);
  const [d, setD] = useState<any>(null);
  useEffect(() => { api.overview().then(setO).catch(() => {}); api.driverGroups().then(setGroups).catch(() => {}); }, []);
  useEffect(() => { setD(null); api.dashboard(period, group === 'all' ? undefined : group).then(setD).catch(() => setD(null)); }, [period, group]);
  const tot = d?.totals;

  const pTab = (p: 'day' | 'week' | 'month', label: string) => (
    <button onClick={() => setPeriod(p)} style={{ padding: '6px 14px', fontSize: 13, fontWeight: 600, border: 'none', borderRadius: 8, background: period === p ? 'var(--brand)' : 'var(--surface-2)', color: period === p ? '#063' : 'var(--ink-600)' }}>{label}</button>
  );

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {pTab('day', t('Hoy', 'Today'))}
        {pTab('week', t('7 días', '7 days'))}
        {pTab('month', t('30 días', '30 days'))}
        <select className="input" style={{ width: 180, marginLeft: 8 }} value={group} onChange={(e) => setGroup(e.target.value)}>
          <option value="all">{t('Todos los grupos', 'All groups')}</option>
          {groups.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.count})</option>)}
        </select>
        {d && <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)', marginLeft: 'auto' }}>{d.start} → {d.end}</span>}
        <span style={{ marginLeft: d ? 0 : 'auto' }}><DailyExport role={role} /></span>
      </div>

      {!d && <div style={{ color: 'var(--ink-500)' }}>…</div>}
      {tot && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 14 }}>
          <Kpi label={t('Conductores activos', 'Active drivers')} value={tot.activeDrivers} sub={`${tot.daySheets} ${t('hojas', 'day sheets')}`} />
          <Kpi label={t('Paquetes entregados', 'Packages delivered')} value={tot.packagesDelivered} sub={`${tot.packagesPicked} ${t('recogidos', 'picked')}`} />
          <Kpi label={t('Éxito de entrega', 'Delivery success')} value={tot.successRate != null ? `${tot.successRate}%` : '—'} sub={`${tot.packagesReturned} ${t('devueltos', 'returned')}`} />
          <Kpi label={t('Puntualidad', 'On-time pickup')} value={tot.onTimeRate != null ? `${tot.onTimeRate}%` : '—'} sub={t('llegada al hub', 'hub arrival')} />
          <Kpi label={t('Millaje', 'Mileage')} value={`${tot.mileage} km`} sub={t('total del período', 'period total')} />
        </div>
      )}

      {d && d.drivers && (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="eyebrow" style={{ padding: '14px 16px 6px' }}>{t('Métricas por conductor', 'Metrics by driver')}</div>
          {!d.drivers.length && <div style={{ padding: '10px 16px 18px', color: 'var(--ink-500)', fontSize: 13 }}>{t('Sin actividad en el período.', 'No activity in this period.')}</div>}
          {d.drivers.length > 0 && (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ textAlign: 'left', color: 'var(--ink-500)', background: 'var(--surface-2)' }}>
                    <th style={{ padding: '8px 16px' }}>{t('Conductor', 'Driver')}</th>
                    <th style={{ padding: '8px 10px', textAlign: 'right' }}>{t('Días', 'Days')}</th>
                    <th style={{ padding: '8px 10px', textAlign: 'right' }}>{t('Entregados', 'Delivered')}</th>
                    <th style={{ padding: '8px 10px', textAlign: 'right' }}>{t('Devueltos', 'Returned')}</th>
                    <th style={{ padding: '8px 10px', textAlign: 'right' }}>{t('Éxito', 'Success')}</th>
                    <th style={{ padding: '8px 10px', textAlign: 'right' }}>{t('Puntual', 'On-time')}</th>
                    <th style={{ padding: '8px 16px', textAlign: 'right' }}>{t('Millaje', 'Mileage')}</th>
                  </tr>
                </thead>
                <tbody>
                  {d.drivers.map((r: any) => (
                    <tr key={r.driverId} style={{ borderTop: '1px solid var(--line)' }}>
                      <td style={{ padding: '9px 16px', fontWeight: 600 }}>{r.name}</td>
                      <td style={{ padding: '9px 10px', textAlign: 'right' }} className="mono">{r.days}</td>
                      <td style={{ padding: '9px 10px', textAlign: 'right' }} className="mono">{r.delivered}</td>
                      <td style={{ padding: '9px 10px', textAlign: 'right' }} className="mono">{r.returned}</td>
                      <td style={{ padding: '9px 10px', textAlign: 'right' }} className="mono">{r.successRate != null ? `${r.successRate}%` : '—'}</td>
                      <td style={{ padding: '9px 10px', textAlign: 'right' }} className="mono">{r.onTimeRate != null ? `${r.onTimeRate}%` : '—'}</td>
                      <td style={{ padding: '9px 16px', textAlign: 'right' }} className="mono">{r.mileage} km</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {o && (
        <div className="card" style={{ padding: 18 }}>
          <div className="eyebrow" style={{ marginBottom: 10 }}>{t('Estado general', 'Overview')}</div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <span className="badge badge-gray">{o.drivers} {t('conductores', 'drivers')}</span>
            <span className="badge badge-gray">{o.driversMoving} {t('en movimiento', 'moving')}</span>
            <span className="badge badge-gray">{o.applications} {t('solicitudes', 'applications')}</span>
            <span className="badge badge-gray">{o.config.operatingAreas} {t('zonas', 'zones')}</span>
          </div>
        </div>
      )}
    </div>
  );
}

const CHECK_RESULTS = ['pass', 'flag', 'pending', 'fail'] as const;
const checkBadge: Record<string, string> = { pass: 'badge-brand', flag: 'badge-red', fail: 'badge-red', pending: 'badge-gray' };

// Full-screen viewer for a submitted document (image or PDF), fetched with auth.
function DocViewer({ docId, name, onClose }: { docId: string; name: string; onClose: () => void }) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string | null>(null);
  const [kind, setKind] = useState<'image' | 'pdf' | 'other'>('other');
  const [err, setErr] = useState(false);

  useEffect(() => {
    let obj: string | null = null;
    let live = true;
    setUrl(null); setErr(false);
    api.documentFileBlob(docId)
      .then((blob) => {
        if (!live) return;
        obj = URL.createObjectURL(blob);
        setKind(blob.type.startsWith('image/') ? 'image' : blob.type === 'application/pdf' ? 'pdf' : 'other');
        setUrl(obj);
      })
      .catch(() => live && setErr(true));
    return () => { live = false; if (obj) URL.revokeObjectURL(obj); };
  }, [docId]);

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.7)', zIndex: 100, display: 'grid', placeItems: 'center', padding: 16 }}>
      <div onClick={(e) => e.stopPropagation()} className="card" style={{ width: 'min(880px, 96vw)', maxHeight: '92vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
          <strong style={{ fontSize: 14 }}>{name}</strong>
          <div style={{ display: 'flex', gap: 8 }}>
            {url && <a className="btn btn-ghost" style={{ padding: '5px 11px' }} href={url} download={name}>{t('Descargar', 'Download')}</a>}
            <button className="btn btn-ghost" style={{ padding: '5px 11px' }} onClick={onClose}>✕</button>
          </div>
        </div>
        <div style={{ flex: 1, overflow: 'auto', display: 'grid', placeItems: 'center', background: 'var(--surface-2)', minHeight: 320 }}>
          {err && <span className="badge badge-red">{t('No se pudo cargar el archivo', 'Failed to load file')}</span>}
          {!err && !url && <span style={{ color: 'var(--ink-500)' }}>…</span>}
          {url && kind === 'image' && <img src={url} alt={name} style={{ maxWidth: '100%', maxHeight: '82vh', display: 'block' }} />}
          {url && kind === 'pdf' && <iframe title={name} src={url} style={{ width: '100%', height: '82vh', border: 'none' }} />}
          {url && kind === 'other' && <a className="btn btn-primary" href={url} download={name}>{t('Descargar archivo', 'Download file')}</a>}
        </div>
      </div>
    </div>
  );
}

// Export every registration's full onboarding data to Excel (admin only).
function RegistrationExport({ role }: { role?: string }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  if (role !== 'admin') return null;

  const run = async () => {
    setBusy(true); setNote('');
    try {
      const data = await api.applicationsExport();
      if (!data.rows.length) { setNote(t('Sin registros', 'No registrations')); setBusy(false); return; }
      const ExcelJS = (await import('exceljs')).default;
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Registrations');
      ws.columns = [
        { header: t('Referencia', 'Reference'), key: 'reference', width: 12 },
        { header: t('Estado', 'Status'), key: 'status', width: 12 },
        { header: t('Enviada', 'Submitted'), key: 'submittedAt', width: 12 },
        { header: t('Nombre', 'Name'), key: 'name', width: 22 },
        { header: t('Documento', 'National ID'), key: 'cedula', width: 16 },
        { header: t('Celular', 'Phone'), key: 'phone', width: 14 },
        { header: t('Correo', 'Email'), key: 'email', width: 22 },
        { header: t('Dirección', 'Address'), key: 'address', width: 26 },
        { header: t('Vehículo', 'Vehicle'), key: 'vehicle', width: 10 },
        { header: t('Placa', 'Plate'), key: 'plate', width: 10 },
        { header: t('Marca', 'Make'), key: 'brand', width: 12 },
        { header: t('Modelo', 'Model'), key: 'model', width: 12 },
        { header: t('Año', 'Year'), key: 'year', width: 8 },
        { header: t('Color', 'Color'), key: 'color', width: 10 },
        { header: t('Zonas', 'Zones'), key: 'zones', width: 20 },
        { header: t('Días', 'Days'), key: 'days', width: 12 },
        { header: t('Franjas', 'Blocks'), key: 'blocks', width: 16 },
        { header: t('Docs', 'Docs'), key: 'documentsUploaded', width: 7 },
        { header: t('Banco', 'Bank'), key: 'bankName', width: 18 },
        { header: t('Sucursal', 'Branch'), key: 'branchAddress', width: 22 },
        { header: t('Cuenta', 'Account #'), key: 'accountNumber', width: 16 },
        { header: t('Tipo', 'Acct type'), key: 'accountType', width: 11 },
        { header: t('Tránsito', 'Transit'), key: 'transitNumber', width: 11 },
        { header: 'SWIFT', key: 'swiftCode', width: 12 },
        { header: t('Términos v', 'Terms v'), key: 'termsVersion', width: 9 },
        { header: t('Términos aceptados', 'Terms accepted'), key: 'termsAcceptedAt', width: 20 },
        { header: t('Privacidad v', 'Privacy v'), key: 'privacyVersion', width: 10 },
        { header: t('Privacidad aceptada', 'Privacy accepted'), key: 'privacyAcceptedAt', width: 20 },
      ];
      ws.getRow(1).font = { bold: true };
      data.rows.forEach((r: any) => ws.addRow({ ...r, submittedAt: r.submittedAt ? new Date(r.submittedAt).toISOString().slice(0, 10) : '' }));
      const buf = await wb.xlsx.writeBuffer();
      const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `PasarEx-registrations-${new Date().toISOString().slice(0, 10)}.xlsx`; a.click(); URL.revokeObjectURL(url);
    } catch (e: any) { setNote(e.message || 'Error'); } finally { setBusy(false); }
  };

  return (
    <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
      {note && <span className="mono" style={{ fontSize: 11, color: 'var(--red-ink, #d9342b)' }}>{note}</span>}
      <button className="btn btn-ghost" style={{ padding: '6px 12px' }} disabled={busy} onClick={run}>{busy ? '…' : `⬇ ${t('Exportar registros', 'Export registrations')}`}</button>
    </span>
  );
}

function Approvals({ role }: { role?: string }) {
  const { t, lang } = useI18n();
  const [rows, setRows] = useState<any[]>([]);
  const [sel, setSel] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [viewDoc, setViewDoc] = useState<{ id: string; name: string } | null>(null);

  const load = () => api.queue().then(setRows).catch(() => {});
  useEffect(() => { load(); }, []);
  const open = (id: string) => api.approval(id).then((d) => { setSel(d); setReason(''); });

  const canDecide = sel?.currentStage && (role === 'admin' || sel.currentStage.responsibleRole === role) && sel.currentStage.mode === 'manual';

  const decide = async (outcome: 'pass' | 'fail' | 'return') => {
    if (!sel) return;
    setBusy(true);
    try {
      await api.decide(sel.id, outcome, reason || undefined);
      await load();
      // refresh or close
      const next = await api.approval(sel.id).catch(() => null);
      setSel(next && (next.status === 'in_review' || next.status === 'returned') ? next : null);
    } finally { setBusy(false); }
  };

  const setCheck = async (check: string, result: string) => {
    if (!sel) return;
    await api.securityCheck(sel.id, check, result);
    open(sel.id);
  };

  return (
    <div style={{ display: 'flex', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      {role === 'admin' && (
        <div style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="eyebrow">{t('Cola de aprobaciones', 'Approvals queue')}</span>
          <span style={{ marginLeft: 'auto' }}><RegistrationExport role={role} /></span>
        </div>
      )}
      {/* queue */}
      <div style={{ flex: 1, display: 'grid', gap: 12, minWidth: 0 }}>
        {rows.map((a) => (
          <button key={a.id} onClick={() => open(a.id)} className="card"
            style={{ padding: 16, display: 'flex', alignItems: 'center', gap: 16, textAlign: 'left', cursor: 'pointer',
              borderColor: sel?.id === a.id ? 'var(--brand)' : 'var(--line)' }}>
            <div style={{ flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="mono" style={{ fontSize: 12, color: 'var(--ink-500)' }}>{a.reference}</span>
                <strong>{a.name}</strong>
                {a.currentStage?.isSecurity && <span className="badge badge-amber">{t('Seguridad', 'Security')}</span>}
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--ink-500)', marginTop: 2 }}>{a.vehicle} · {a.plate} · {(a.zones || []).join(', ')}</div>
            </div>
            <span className="badge badge-blue">{a.currentStage ? (lang === 'es' ? a.currentStage.nameEs : a.currentStage.nameEn) : a.status}</span>
          </button>
        ))}
        {!rows.length && <div style={{ color: 'var(--ink-500)' }}>{t('Cola vacía', 'Queue empty')}</div>}
      </div>

      {/* review panel */}
      {sel && (
        <div className="card" style={{ width: 380, maxWidth: '100%', flexShrink: 0, padding: 20, position: 'sticky', top: 0 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="eyebrow">{sel.reference}</span>
            <button onClick={() => setSel(null)} className="btn btn-ghost" style={{ padding: '4px 10px' }}>✕</button>
          </div>
          <h2 className="display" style={{ fontSize: 22, margin: '6px 0 2px' }}>{sel.name}</h2>
          <div style={{ fontSize: 13, color: 'var(--ink-500)', marginBottom: 14 }}>{sel.vehicle} · {sel.plate} · {(sel.zones || []).join(', ')}</div>

          <div className="eyebrow" style={{ marginBottom: 8 }}>{t('Etapa actual', 'Current stage')}</div>
          <div style={{ marginBottom: 16 }}>
            <span className="badge badge-blue">{lang === 'es' ? sel.currentStage?.nameEs : sel.currentStage?.nameEn}</span>
            <span className="badge badge-gray" style={{ marginLeft: 6 }}>{sel.currentStage?.responsibleRole}</span>
          </div>

          <div className="eyebrow" style={{ marginBottom: 8 }}>{t('Verificación de seguridad', 'Security checks')}</div>
          <div style={{ display: 'grid', gap: 8, marginBottom: 16 }}>
            {Object.entries(sel.securityChecks || {}).map(([k, v]) => (
              <div key={k} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 13 }}>{k}</span>
                <div style={{ display: 'flex', gap: 4 }}>
                  {CHECK_RESULTS.map((r) => (
                    <button key={r} onClick={() => setCheck(k, r)} disabled={role !== 'admin' && role !== 'security_officer'}
                      className={`badge ${v === r ? checkBadge[r] : 'badge-gray'}`}
                      style={{ cursor: 'pointer', opacity: v === r ? 1 : 0.5, border: 'none' }}>{r}</button>
                  ))}
                </div>
              </div>
            ))}
          </div>

          <div className="eyebrow" style={{ marginBottom: 8 }}>{t('Documentos', 'Documents')}</div>
          <div style={{ display: 'grid', gap: 8, marginBottom: 16 }}>
            {(sel.documents || []).map((d: any) => (
              <div key={d.id || d.key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 13 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{d.name}</div>
                  {d.expiryDate && <div className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{t('Vence', 'Expires')} {d.expiryDate}</div>}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  <span className={`badge ${d.status === 'approved' ? 'badge-brand' : d.status === 'rejected' || d.status === 'expired' ? 'badge-red' : 'badge-gray'}`}>{d.status}</span>
                  {d.hasFile
                    ? <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => setViewDoc({ id: d.id, name: d.name })}>{t('Ver', 'View')}</button>
                    : <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-400)' }}>{t('sin archivo', 'no file')}</span>}
                </div>
              </div>
            ))}
            {!sel.documents?.length && <span style={{ fontSize: 12.5, color: 'var(--ink-500)' }}>{t('Solicitud de demostración (sin documentos)', 'Demo application (no documents)')}</span>}
          </div>

          <div className="eyebrow" style={{ marginBottom: 8 }}>{t('Términos de servicio', 'Terms of service')}</div>
          <div style={{ marginBottom: 16 }}>
            {sel.terms?.acceptedAt ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13 }}>
                <span className="badge badge-brand">{t('Aceptados', 'Accepted')}</span>
                {sel.terms.version && <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>v{sel.terms.version}</span>}
                <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{new Date(sel.terms.acceptedAt).toLocaleString()}</span>
              </div>
            ) : (
              <span className="badge badge-amber">{t('No registrados', 'Not recorded')}</span>
            )}
          </div>

          {canDecide ? (<>
            <textarea className="textarea" placeholder={t('Motivo (opcional)', 'Reason (optional)')} value={reason} onChange={(e) => setReason(e.target.value)} rows={2} style={{ marginBottom: 10 }} />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <button className="btn btn-primary" disabled={busy} onClick={() => decide('pass')}>{t('Aprobar etapa', 'Pass stage')}</button>
              <button className="btn btn-ghost" disabled={busy} onClick={() => decide('return')}>{t('Devolver', 'Return')}</button>
              <button className="btn btn-danger" disabled={busy} onClick={() => decide('fail')} style={{ gridColumn: '1 / -1' }}>{t('Rechazar', 'Reject')}</button>
            </div>
          </>) : (
            <div className="badge badge-gray" style={{ width: '100%', justifyContent: 'center', padding: 10 }}>
              {t('Esta etapa la decide ', 'This stage is decided by ')}{sel.currentStage?.responsibleRole}
            </div>
          )}
        </div>
      )}
      {viewDoc && <DocViewer docId={viewDoc.id} name={viewDoc.name} onClose={() => setViewDoc(null)} />}
    </div>
  );
}

function Compliance() {
  const { t } = useI18n();
  const [rows, setRows] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<any>(null);

  const load = () => api.compliance(90).then(setRows).catch(() => {});
  useEffect(() => { load(); }, []);

  const scan = async () => {
    setBusy(true);
    try { setSummary(await api.runScan()); await load(); } finally { setBusy(false); }
  };
  const renew = async (id: string) => {
    const d = new Date(); d.setFullYear(d.getFullYear() + 1);
    await api.renewDoc(id, d.toISOString().slice(0, 10));
    await load();
  };

  const tone = (days: number, status: string) =>
    status === 'expired' || days < 0 ? 'badge-red' : days <= 15 ? 'badge-amber' : 'badge-gray';

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ fontSize: 13.5, color: 'var(--ink-500)' }}>
          {t('Documentos rastreados que vencen pronto o ya vencidos. La suspensión de elegibilidad es automática.',
             'Tracked documents expiring soon or already expired. Eligibility suspension is automatic.')}
        </div>
        <button className="btn btn-dark" disabled={busy} onClick={scan}>{busy ? '…' : t('Ejecutar escaneo', 'Run scan')}</button>
      </div>
      {summary && (
        <div className="card" style={{ padding: 14, display: 'flex', gap: 14 }}>
          <span className="badge badge-gray">{t('Escaneados', 'Scanned')}: {summary.scanned}</span>
          <span className="badge badge-blue">{t('Recordatorios', 'Reminders')}: {summary.remindersSent}</span>
          <span className="badge badge-red">{t('Vencidos', 'Expired')}: {summary.newlyExpired}</span>
          <span className="badge badge-amber">{t('Suspendidos', 'Suspended')}: {summary.suspended}</span>
        </div>
      )}
      <div className="card" style={{ overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
          <thead>
            <tr style={{ textAlign: 'left', color: 'var(--ink-500)', background: 'var(--surface-2)' }}>
              <th style={{ padding: '10px 16px' }}>{t('Conductor', 'Driver')}</th>
              <th style={{ padding: '10px 16px' }}>{t('Documento', 'Document')}</th>
              <th style={{ padding: '10px 16px' }}>{t('Vence', 'Expiry')}</th>
              <th style={{ padding: '10px 16px' }}>{t('Días', 'Days')}</th>
              <th style={{ padding: '10px 16px' }}></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => (
              <tr key={d.id} style={{ borderTop: '1px solid var(--line)' }}>
                <td style={{ padding: '12px 16px', fontWeight: 600 }}>{d.driver}</td>
                <td style={{ padding: '12px 16px' }}>{d.document}{d.required && <span className="badge badge-gray" style={{ marginLeft: 6 }}>req</span>}</td>
                <td style={{ padding: '12px 16px' }} className="mono">{d.expiryDate}</td>
                <td style={{ padding: '12px 16px' }}><span className={`badge ${tone(d.daysLeft, d.status)}`}>{d.daysLeft}d</span></td>
                <td style={{ padding: '12px 16px' }}><button className="btn btn-ghost" style={{ padding: '6px 12px' }} onClick={() => renew(d.id)}>{t('Renovar +1a', 'Renew +1y')}</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <div style={{ padding: 16, color: 'var(--ink-500)' }}>{t('Sin documentos próximos a vencer', 'No documents expiring soon')}</div>}
      </div>
    </div>
  );
}

// ── driver delivery breakdown (map dot / driver row detail) ─────
function StatTile({ label, value, accent }: { label: string; value: number | string; accent: string }) {
  return (
    <div className="card" style={{ padding: '12px 14px' }}>
      <div className="eyebrow">{label}</div>
      <div className="display" style={{ fontSize: 26, margin: '4px 0 0', color: accent }}>{value}</div>
    </div>
  );
}

function DriverStatsPanel({ driverId, name, sub, role, onClose, onSaved }: { driverId: string; name?: string; sub?: string; role?: string; onClose: () => void; onSaved?: () => void }) {
  const { t } = useI18n();
  const [stats, setStats] = useState<{ assigned: number; delivered: number; pending: number; failed: number } | null>(null);
  const [docs, setDocs] = useState<Awaited<ReturnType<typeof api.driverDocuments>> | null>(null);
  const [dayStats, setDayStats] = useState<any>(null);
  const [plans, setPlans] = useState<any[] | null>(null);
  const [err, setErr] = useState(false);
  const [viewDoc, setViewDoc] = useState<{ id: string; name: string } | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [reload, setReload] = useState(0);
  const [msgOpen, setMsgOpen] = useState(false);
  const [msgText, setMsgText] = useState('');
  const [msgBusy, setMsgBusy] = useState(false);
  const [msgNote, setMsgNote] = useState('');
  const canEdit = role === 'admin' || role === 'security_officer';
  const canMessage = role === 'admin' || role === 'dispatcher';
  // dispatchers can't open the full editor, but can reset a driver's password
  const canSetPw = role === 'dispatcher';
  const [pwOpen, setPwOpen] = useState(false);
  const [pw, setPw] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwNote, setPwNote] = useState('');
  const savePw = async () => {
    if (pw.trim().length < 6) { setPwNote(t('Mínimo 6 caracteres.', 'At least 6 characters.')); return; }
    setPwBusy(true); setPwNote('');
    try { await api.setDriverPassword(driverId, pw.trim()); setPw(''); setPwNote(t('Contraseña actualizada ✓', 'Password updated ✓')); }
    catch (e: any) { setPwNote(e.message); } finally { setPwBusy(false); }
  };

  const sendMsg = async () => {
    if (!msgText.trim()) return;
    setMsgBusy(true); setMsgNote('');
    try {
      const r = await api.sendDriverMessage(driverId, msgText.trim());
      setMsgText('');
      setMsgNote(r.status === 'sent' ? t('Enviado ✓', 'Sent ✓') : r.status === 'skipped' ? t('Registrado (WhatsApp no configurado)', 'Logged (WhatsApp not configured)') : t('Falló el envío', 'Send failed'));
    } catch (e: any) { setMsgNote(e.message); } finally { setMsgBusy(false); }
  };

  const openOdo = async (which: 'start' | 'end', date: string) => {
    try { const blob = await api.dayOdometerBlob(driverId, which, date); window.open(URL.createObjectURL(blob), '_blank'); } catch { /* ignore */ }
  };

  useEffect(() => {
    let live = true;
    setStats(null); setDocs(null); setDayStats(null); setPlans(null); setErr(false); setViewDoc(null);
    api.driverStats(driverId).then((s) => live && setStats(s)).catch(() => live && setErr(true));
    api.driverDocuments(driverId).then((d) => live && setDocs(d)).catch(() => {});
    api.driverDayStats(driverId).then((d) => live && setDayStats(d)).catch(() => {});
    api.driverPlans(driverId).then((p) => live && setPlans(p)).catch(() => live && setPlans([]));
    return () => { live = false; };
  }, [driverId, reload]);

  const docBadge = (s: string) => s === 'approved' ? 'badge-brand' : s === 'rejected' || s === 'expired' ? 'badge-red' : 'badge-gray';

  return (
    <div className="card" style={{ width: 320, maxWidth: '100%', flexShrink: 0, padding: 18, position: 'sticky', top: 0, maxHeight: '88vh', overflowY: 'auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span className="eyebrow">{t('Conductor', 'Driver')}</span>
        <button onClick={onClose} className="btn btn-ghost" style={{ padding: '4px 10px' }}>✕</button>
      </div>
      {name && <div style={{ fontWeight: 600, fontSize: 15.5, marginTop: 6 }}>{name}</div>}
      {sub && <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-500)' }}>{sub}</div>}
      <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
        {canEdit && (
          <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5 }} onClick={() => setEditOpen(true)}>
            ✎ {t('Editar datos', 'Edit driver')}
          </button>
        )}
        {canMessage && docs?.driver?.phone && (
          <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5 }} onClick={() => { setMsgOpen((o) => !o); setMsgNote(''); }}>
            💬 {t('Mensaje', 'Message')}
          </button>
        )}
        {canSetPw && (
          <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5 }} onClick={() => { setPwOpen((o) => !o); setPwNote(''); }}>
            🔑 {t('Contraseña', 'Password')}
          </button>
        )}
      </div>
      {pwOpen && canSetPw && (
        <div style={{ marginTop: 10, padding: 12, background: 'var(--surface-2)', borderRadius: 10 }}>
          <div style={{ fontSize: 11.5, color: 'var(--ink-500)', marginBottom: 8 }}>{t('Nueva contraseña (ingreso con celular + contraseña).', 'New password (driver signs in with mobile + password).')}</div>
          <input className="input" type="text" autoComplete="off" value={pw} onChange={(e) => setPw(e.target.value)} placeholder={t('Mín. 6 caracteres', 'Min. 6 characters')} style={{ width: '100%', marginBottom: 8 }} />
          {pwNote && <div style={{ fontSize: 12, color: 'var(--ink-600)', marginBottom: 8 }}>{pwNote}</div>}
          <button className="btn btn-primary btn-block" disabled={pwBusy || pw.trim().length < 6} onClick={savePw}>{pwBusy ? '…' : t('Cambiar contraseña', 'Set password')}</button>
        </div>
      )}
      {msgOpen && canMessage && (
        <div style={{ marginTop: 10, padding: 12, background: 'var(--surface-2)', borderRadius: 10 }}>
          <textarea className="textarea" rows={3} value={msgText} onChange={(e) => setMsgText(e.target.value)}
            placeholder={t('Mensaje por WhatsApp…', 'WhatsApp message…')} style={{ width: '100%', marginBottom: 8 }} />
          {msgNote && <div style={{ fontSize: 12, color: 'var(--ink-600)', marginBottom: 8 }}>{msgNote}</div>}
          <button className="btn btn-primary btn-block" disabled={msgBusy || !msgText.trim()} onClick={sendMsg}>{msgBusy ? '…' : t('Enviar WhatsApp', 'Send WhatsApp')}</button>
        </div>
      )}
      {docs?.driver?.phone && (
        <div style={{ marginTop: 6, fontSize: 13 }}>
          <span style={{ color: 'var(--ink-500)' }}>{t('Teléfono', 'Phone')}: </span>
          <a className="mono" href={`tel:${docs.driver.phone}`} style={{ color: 'var(--brand-ink)', textDecoration: 'none' }}>{docs.driver.phone}</a>
        </div>
      )}
      {docs?.driver?.address && (
        <div style={{ marginTop: 4, fontSize: 13 }}>
          <span style={{ color: 'var(--ink-500)' }}>{t('Dirección', 'Address')}: </span>
          <span>{docs.driver.address}</span>
        </div>
      )}

      <DriverStanding key={reload} driverId={driverId} role={role} onChanged={() => onSaved?.()} />

      <div className="eyebrow" style={{ margin: '16px 0 8px' }}>{t('Entregas', 'Deliveries')}</div>
      {err && <div className="badge badge-red">{t('No se pudo cargar', 'Failed to load')}</div>}
      {!stats && !err && <div style={{ color: 'var(--ink-500)', fontSize: 13 }}>…</div>}
      {stats && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <StatTile label={t('Asignados', 'Assigned')} value={stats.assigned} accent="var(--ink-900)" />
          <StatTile label={t('Entregados', 'Delivered')} value={stats.delivered} accent="var(--brand-ink)" />
          <StatTile label={t('Pendientes', 'Pending')} value={stats.pending} accent="var(--blue-ink)" />
          <StatTile label={t('Fallidos', 'Failed')} value={stats.failed} accent="var(--red-ink)" />
        </div>
      )}

      <div className="eyebrow" style={{ margin: '16px 0 8px' }}>{t('Desempeño (hojas del día)', 'Performance (day sheets)')}</div>
      {!dayStats && <div style={{ color: 'var(--ink-500)', fontSize: 13 }}>…</div>}
      {dayStats && (dayStats.days === 0
        ? <div style={{ fontSize: 12.5, color: 'var(--ink-500)' }}>{t('Sin hojas del día todavía.', 'No day sheets yet.')}</div>
        : (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <StatTile label={t('Éxito entrega', 'Delivery success')} value={dayStats.successRate != null ? `${dayStats.successRate}%` : '—'} accent="var(--brand-ink)" />
            <StatTile label={t('Paq. entregados', 'Pkgs delivered')} value={dayStats.successfulDeliveries} accent="var(--ink-900)" />
            <StatTile label={t('Paq. devueltos', 'Pkgs returned')} value={dayStats.packagesReturned} accent="var(--red-ink)" />
            <StatTile label={t('Millaje total', 'Total mileage')} value={dayStats.mileage} accent="var(--blue-ink)" />
          </div>
        ))}

      <div className="eyebrow" style={{ margin: '16px 0 8px' }}>{t('Viajes completados', 'Completed trips')}{dayStats?.tripsCount ? ` (${dayStats.tripsCount})` : ''}</div>
      {!dayStats && <div style={{ color: 'var(--ink-500)', fontSize: 13 }}>…</div>}
      {dayStats && !dayStats.trips?.length && <div style={{ fontSize: 12.5, color: 'var(--ink-500)' }}>{t('Sin viajes completados', 'No completed trips')}</div>}
      {dayStats?.trips?.length > 0 && (
        <div style={{ display: 'grid', gap: 8 }}>
          {dayStats.trips.map((tr: any) => {
            const hm = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'America/Barbados', hour: '2-digit', minute: '2-digit', hour12: false }) : '—');
            return (
              <div key={tr.operationalDate} style={{ border: '1px solid var(--line)', borderRadius: 9, padding: '8px 10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{tr.operationalDate}</span>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{hm(tr.departedAt)} → {hm(tr.returnedAt)}</span>
                  {tr.deliverySuccess != null && <span className="badge badge-brand" style={{ marginLeft: 'auto' }}>{tr.deliverySuccess}%</span>}
                </div>
                <div className="mono" style={{ fontSize: 11, color: 'var(--ink-600)', marginTop: 4 }}>
                  {t('Recog', 'Picked')} {tr.packagesPicked ?? '—'} · {t('Entreg', 'Deliv')} {tr.successfulDeliveries ?? '—'} · {t('Devu', 'Ret')} {tr.packagesReturned ?? '—'}
                  {tr.mileage != null ? ` · ${tr.mileage} km` : ''}
                </div>
                {(tr.startMileagePhoto || tr.endMileagePhoto) && (
                  <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                    {tr.startMileagePhoto && <button className="btn btn-ghost" style={{ padding: '3px 8px', fontSize: 11 }} onClick={() => openOdo('start', tr.operationalDate)}>📷 {t('Inicio', 'Start')} {tr.startMileage ?? ''}</button>}
                    {tr.endMileagePhoto && <button className="btn btn-ghost" style={{ padding: '3px 8px', fontSize: 11 }} onClick={() => openOdo('end', tr.operationalDate)}>📷 {t('Fin', 'End')} {tr.endMileage ?? ''}</button>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="eyebrow" style={{ margin: '16px 0 8px' }}>{t('Planes de entrega', 'Delivery plans')}</div>
      {!plans && <div style={{ color: 'var(--ink-500)', fontSize: 13 }}>…</div>}
      {plans && !plans.length && <div style={{ fontSize: 12.5, color: 'var(--ink-500)' }}>{t('Sin planes asignados', 'No plans assigned')}</div>}
      {plans && plans.length > 0 && (
        <div style={{ display: 'grid', gap: 7 }}>
          {plans.map((p) => {
            const pb = (s: string) => s === 'accepted' || s === 'auto_accepted' ? 'badge-brand' : s === 'declined' ? 'badge-amber' : s === 'cancelled' || s === 'expired' ? 'badge-red' : 'badge-gray';
            return (
              <div key={p.tenderId} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {prettyParish(p.parish)}{p.preassigned ? ' ★' : ''}
                  </div>
                  <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-500)' }}>{p.planReference}{p.operationalDate ? ` · ${p.operationalDate}` : ''} · {p.packages} {t('paq.', 'pkgs')}</div>
                </div>
                <span className={`badge ${pb(p.status)}`}>{p.status === 'auto_accepted' ? t('auto', 'auto') : p.status}</span>
              </div>
            );
          })}
        </div>
      )}

      <div className="eyebrow" style={{ margin: '16px 0 8px' }}>{t('Documentos', 'Documents')}</div>
      <div style={{ display: 'grid', gap: 8 }}>
        {(docs?.documents || []).map((d) => (
          <div key={d.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 13 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{d.name}</div>
              {d.expiryDate && <div className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{t('Vence', 'Expires')} {d.expiryDate}</div>}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <span className={`badge ${docBadge(d.status)}`}>{d.status}</span>
              {d.hasFile
                ? <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => setViewDoc({ id: d.id, name: d.name })}>{t('Ver', 'View')}</button>
                : <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-400)' }}>{t('sin archivo', 'no file')}</span>}
            </div>
          </div>
        ))}
        {docs && !docs.documents.length && <span style={{ fontSize: 12.5, color: 'var(--ink-500)' }}>{t('Sin documentos', 'No documents')}</span>}
      </div>

      <div className="eyebrow" style={{ margin: '16px 0 8px' }}>{t('Términos de servicio', 'Terms of service')}</div>
      {docs?.terms?.acceptedAt ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13 }}>
          <span className="badge badge-brand">{t('Aceptados', 'Accepted')}</span>
          {docs.terms.version && <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>v{docs.terms.version}</span>}
          <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{new Date(docs.terms.acceptedAt).toLocaleString()}</span>
        </div>
      ) : (
        <span className="badge badge-amber">{t('No registrados', 'Not recorded')}</span>
      )}

      <div className="eyebrow" style={{ margin: '16px 0 8px' }}>{t('Política de privacidad', 'Privacy policy')}</div>
      {docs?.privacy?.acceptedAt ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13 }}>
          <span className="badge badge-brand">{t('Aceptada', 'Accepted')}</span>
          {docs.privacy.version && <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>v{docs.privacy.version}</span>}
          <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)' }}>{new Date(docs.privacy.acceptedAt).toLocaleString()}</span>
        </div>
      ) : (
        <span className="badge badge-amber">{t('No registrada', 'Not recorded')}</span>
      )}

      <div className="eyebrow" style={{ margin: '16px 0 8px' }}>{t('Datos bancarios', 'Banking details')}</div>
      {docs?.banking?.accountNumber ? (
        <div style={{ display: 'grid', gap: 5, fontSize: 13 }}>
          {([
            [t('Banco', 'Bank'), docs.banking.bankName],
            [t('Sucursal', 'Branch'), docs.banking.branchAddress],
            [t('Cuenta', 'Account'), docs.banking.accountNumber],
            [t('Tipo', 'Type'), docs.banking.accountType === 'savings' ? t('Ahorros', 'Savings') : docs.banking.accountType === 'checking' ? t('Corriente', 'Checking') : docs.banking.accountType],
            [t('Tránsito', 'Transit'), docs.banking.transitNumber],
            ['SWIFT', docs.banking.swiftCode],
          ] as [string, string | null][]).filter(([, v]) => v).map(([l, v]) => (
            <div key={l} style={{ display: 'flex', gap: 8, justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--ink-500)' }}>{l}</span>
              <span className="mono" style={{ fontWeight: 600, textAlign: 'right' }}>{v}</span>
            </div>
          ))}
          <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-400)', marginTop: 2 }}>{t('La cuenta debe estar a nombre del conductor.', 'Account must be in the driver’s name.')}</span>
        </div>
      ) : (
        <span className="badge badge-amber">{t('No registrados', 'Not recorded')}</span>
      )}

      {viewDoc && <DocViewer docId={viewDoc.id} name={viewDoc.name} onClose={() => setViewDoc(null)} />}
      {editOpen && (
        <DriverEditModal driverId={driverId} role={role} onClose={() => setEditOpen(false)}
          onSaved={() => { setEditOpen(false); setReload((x) => x + 1); onSaved?.(); }} />
      )}
    </div>
  );
}

// Interview record + access / permanent block for one driver (inside DriverStatsPanel).
function DriverStanding({ driverId, role, onChanged }: { driverId: string; role?: string; onChanged?: () => void }) {
  const { t } = useI18n();
  const [st, setSt] = useState<any>(null);
  const [staff, setStaff] = useState<{ id: string; name: string; role: string }[]>([]);
  const [meId, setMeId] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [blockOpen, setBlockOpen] = useState(false);
  const [blockReason, setBlockReason] = useState('');
  const [blockConfirm, setBlockConfirm] = useState('');
  const isAdmin = role === 'admin';
  const isStaff = role === 'admin' || role === 'dispatcher' || role === 'security_officer';

  const load = useCallback(() => {
    api.driverStanding(driverId).then((s) => { setSt(s); setNotes(s.interview?.notes ?? ''); }).catch(() => setSt(null));
  }, [driverId]);
  useEffect(() => {
    setSt(null); setNote(''); setBlockOpen(false); setBlockReason(''); setBlockConfirm('');
    load();
  }, [load]);
  useEffect(() => {
    if (!isStaff) return;
    api.staffUsers().then(setStaff).catch(() => {});
    api.me().then((m) => setMeId(m.sub)).catch(() => {});
  }, [isStaff]);

  if (!isStaff || !st) return null;
  const iv = st.interview || {};
  const canDecide = !st.blocked && !!iv.interviewerId && (isAdmin || iv.interviewerId === meId);
  const run = async (fn: () => Promise<any>, ok?: string) => {
    setBusy(true); setNote('');
    try { const r = await fn(); if (r?.driverId) { setSt(r); setNotes(r.interview?.notes ?? ''); } else load(); if (ok) setNote(ok); onChanged?.(); }
    catch (e: any) { setNote(e.message); } finally { setBusy(false); }
  };
  const setInterviewer = (id: string) => run(() => api.setInterview(driverId, { interviewerId: id || null }));
  const decide = (decision: 'eligible' | 'not_eligible') => {
    const msg = decision === 'eligible' ? t('¿Marcar al conductor como ELEGIBLE?', 'Mark this driver as ELIGIBLE?') : t('¿Marcar al conductor como NO ELEGIBLE?', 'Mark this driver as NOT ELIGIBLE?');
    if (!window.confirm(msg)) return;
    run(() => api.setInterview(driverId, { decision, notes: notes.trim() || null }), t('Resultado guardado ✓', 'Result saved ✓'));
  };
  const saveNotes = () => run(() => api.setInterview(driverId, { notes: notes.trim() || null }), t('Notas guardadas ✓', 'Notes saved ✓'));
  const toggleAccess = () => {
    if (!st.userId) return;
    if (st.access.disabled) {
      if (!window.confirm(t('¿Restablecer el acceso del conductor?', "Restore the driver's access?"))) return;
      run(() => api.enableUser(st.userId), t('Acceso restablecido ✓', 'Access restored ✓'));
    } else {
      const reason = window.prompt(t('Deshabilitar el acceso del conductor. Motivo (opcional):', "Disable the driver's access. Reason (optional):"), '');
      if (reason === null) return;
      run(() => api.disableUser(st.userId, reason.trim() || undefined), t('Acceso deshabilitado ✓', 'Access disabled ✓'));
    }
  };
  const doBlock = () => run(async () => { const r = await api.blockDriver(driverId, blockReason.trim()); setBlockOpen(false); return r; }, t('Conductor bloqueado', 'Driver blocked'));
  const when = (iso?: string) => (iso ? new Date(iso).toLocaleString() : '');
  const decisionBadge = iv.decision === 'eligible'
    ? <span className="badge badge-brand">{t('Elegible', 'Eligible')}</span>
    : iv.decision === 'not_eligible'
    ? <span className="badge badge-red">{t('No elegible', 'Not eligible')}</span>
    : <span className="badge badge-gray">{t('Pendiente', 'Pending')}</span>;

  return (
    <>
      {st.blocked && (
        <div style={{ marginTop: 12, padding: 10, borderRadius: 10, background: 'var(--red-tint, #fdecea)', border: '1px solid var(--red-ink, #d9342b)' }}>
          <div style={{ fontWeight: 700, fontSize: 13, color: 'var(--red-ink, #d9342b)' }}>⛔ {t('Bloqueado permanentemente', 'Permanently blocked')}</div>
          <div style={{ fontSize: 12.5, marginTop: 3 }}>{st.blocked.reason}</div>
          <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-500)', marginTop: 3 }}>{when(st.blocked.at)}{st.blocked.by ? ` · ${st.blocked.by}` : ''}</div>
        </div>
      )}
      {!st.blocked && st.access.disabled && (
        <div style={{ marginTop: 12, padding: 10, borderRadius: 10, background: 'var(--surface-2)', border: '1px solid var(--line)' }}>
          <div style={{ fontWeight: 600, fontSize: 13 }}>🔒 {t('Acceso deshabilitado', 'Access disabled')}</div>
          {st.access.reason && <div style={{ fontSize: 12.5, marginTop: 3 }}>{st.access.reason}</div>}
          <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-500)', marginTop: 3 }}>{when(st.access.disabledAt)}</div>
        </div>
      )}

      <div className="eyebrow" style={{ margin: '16px 0 8px', display: 'flex', alignItems: 'center', gap: 8 }}>{t('Entrevista', 'Interview')} {decisionBadge}</div>
      <label className="field-label">{t('Entrevistador', 'Interviewer')}</label>
      <select className="input" value={iv.interviewerId || ''} disabled={busy || !!st.blocked} onChange={(e) => setInterviewer(e.target.value)} style={{ width: '100%', marginBottom: 6 }}>
        <option value="">{t('— sin asignar —', '— not assigned —')}</option>
        {iv.interviewerId && !staff.some((u) => u.id === iv.interviewerId) && <option value={iv.interviewerId}>{iv.interviewerName || iv.interviewerId}</option>}
        {staff.map((u) => <option key={u.id} value={u.id}>{u.name}{u.id === meId ? ` (${t('yo', 'me')})` : ''}</option>)}
      </select>
      {iv.decidedAt && <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-500)', marginBottom: 6 }}>{t('Decidido', 'Decided')} {when(iv.decidedAt)}{iv.interviewerName ? ` · ${iv.interviewerName}` : ''}</div>}
      {st.override && <div className="badge badge-amber" style={{ marginBottom: 6, whiteSpace: 'normal', height: 'auto', padding: '4px 8px' }}>⚠ {t('Hecho elegible por', 'Made eligible by')} {st.override.by || 'admin'} · {when(st.override.at)}</div>}
      {canDecide ? (
        <>
          <textarea className="textarea" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t('Notas de la entrevista…', 'Interview notes…')} style={{ width: '100%', marginBottom: 6 }} />
          <div style={{ display: 'flex', gap: 6 }}>
            <button className="btn btn-primary" style={{ flex: 1, padding: '6px 8px', fontSize: 12.5 }} disabled={busy} onClick={() => decide('eligible')}>✓ {t('Elegible', 'Eligible')}</button>
            <button className="btn btn-ghost" style={{ flex: 1, padding: '6px 8px', fontSize: 12.5, color: 'var(--red-ink, #d9342b)' }} disabled={busy} onClick={() => decide('not_eligible')}>✕ {t('No elegible', 'Not eligible')}</button>
          </div>
          {notes.trim() !== (iv.notes ?? '') && <button className="btn btn-ghost btn-block" style={{ marginTop: 6, fontSize: 12 }} disabled={busy} onClick={saveNotes}>{t('Guardar notas', 'Save notes')}</button>}
        </>
      ) : (
        <>
          {iv.notes && <div style={{ fontSize: 12.5, whiteSpace: 'pre-wrap', background: 'var(--surface-2)', padding: 8, borderRadius: 8 }}>{iv.notes}</div>}
          {iv.interviewerId && !st.blocked && <div style={{ fontSize: 11, color: 'var(--ink-500)', marginTop: 4 }}>{t('Solo el entrevistador asignado puede decidir la elegibilidad.', 'Only the assigned interviewer can decide eligibility.')}</div>}
        </>
      )}

      {isAdmin && !st.blocked && (
        <>
          <div className="eyebrow" style={{ margin: '16px 0 8px' }}>{t('Acceso', 'Access')}</div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {st.userId && <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5 }} disabled={busy} onClick={toggleAccess}>{st.access.disabled ? `🔓 ${t('Habilitar acceso', 'Enable access')}` : `🔒 ${t('Deshabilitar acceso', 'Disable access')}`}</button>}
            <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5, color: 'var(--red-ink, #d9342b)' }} disabled={busy} onClick={() => { setBlockOpen((o) => !o); setBlockConfirm(''); }}>⛔ {t('Bloquear permanentemente', 'Block permanently')}</button>
          </div>
          {blockOpen && (
            <div style={{ marginTop: 10, padding: 12, borderRadius: 10, border: '1px solid var(--red-ink, #d9342b)' }}>
              <div style={{ fontSize: 12, color: 'var(--ink-600)', marginBottom: 8 }}>
                {t('Por mala conducta. El conductor pierde el acceso, queda no elegible y no podrá volver a registrarse con el mismo documento. No se puede deshacer.',
                   'For misconduct. The driver loses access, becomes ineligible and cannot re-register with the same ID. This cannot be undone.')}
              </div>
              <textarea className="textarea" rows={2} value={blockReason} onChange={(e) => setBlockReason(e.target.value)} placeholder={t('Motivo (obligatorio)…', 'Reason (required)…')} style={{ width: '100%', marginBottom: 6 }} />
              <input className="input mono" value={blockConfirm} onChange={(e) => setBlockConfirm(e.target.value)} placeholder={t('Escribe BLOCK para confirmar', 'Type BLOCK to confirm')} style={{ width: '100%', marginBottom: 8 }} />
              <button className="btn btn-block" style={{ background: 'var(--red-ink, #d9342b)', color: '#fff' }}
                disabled={busy || blockReason.trim().length < 5 || blockConfirm.trim().toUpperCase() !== 'BLOCK'} onClick={doBlock}>{busy ? '…' : t('Bloquear conductor', 'Block driver')}</button>
            </div>
          )}
        </>
      )}
      {note && <div style={{ fontSize: 12, color: 'var(--ink-600)', marginTop: 8 }}>{note}</div>}
    </>
  );
}

const VEHICLE_TYPES = ['moto', 'carro', 'van', 'camioneta', 'bici'];
const DRIVER_STATUSES = ['idle', 'enroute', 'delivering', 'offduty'];
const WEEKDAYS: [number, string, string][] = [
  [0, 'Sun', 'Dom'], [1, 'Mon', 'Lun'], [2, 'Tue', 'Mar'], [3, 'Wed', 'Mié'],
  [4, 'Thu', 'Jue'], [5, 'Fri', 'Vie'], [6, 'Sat', 'Sáb'],
];
const BLOCKS: [string, string, string][] = [
  ['madrugada', 'Early', 'Madrugada'], ['manana', 'Morning', 'Mañana'],
  ['tarde', 'Afternoon', 'Tarde'], ['noche', 'Night', 'Noche'],
];

// Ops driver-record editor (admin + security officer). Loads the full record,
// edits contact/vehicle/availability/identity and security flags, then saves.
function DriverEditModal({ driverId, role, onClose, onSaved }: { driverId: string; role?: string; onClose: () => void; onSaved: () => void }) {
  const { t, lang } = useI18n();
  const [f, setF] = useState<any>(null);
  const [pw, setPw] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwNote, setPwNote] = useState('');
  const [zones, setZones] = useState<any[]>([]);
  const [cards, setCards] = useState<any[]>([]);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [standing, setStanding] = useState<any>(null);
  const [origEligible, setOrigEligible] = useState(false);

  useEffect(() => {
    let live = true;
    api.driverStanding(driverId).then((s) => live && setStanding(s)).catch(() => {});
    api.getDriver(driverId).then((d) => { if (live) setOrigEligible(!!d.eligible); if (live) setF({ ...d, vehicle: d.vehicle || {}, zones: d.zones || [], days: d.days || [], blocks: d.blocks || [], rateCardId: d.rateCardId || '', banking: d.banking || {} }); }).catch((e) => setErr(e.message));
    api.zones().then((z) => live && setZones(z)).catch(() => {});
    api.rateCards().then((c) => live && setCards(c)).catch(() => {});
    return () => { live = false; };
  }, [driverId]);

  const setV = (k: string, v: any) => setF((p: any) => ({ ...p, vehicle: { ...p.vehicle, [k]: v } }));
  const setB = (k: string, v: any) => setF((p: any) => ({ ...p, banking: { ...p.banking, [k]: v } }));
  const toggle = (key: 'zones' | 'days' | 'blocks', v: any) => setF((p: any) => {
    const arr = p[key] || [];
    return { ...p, [key]: arr.includes(v) ? arr.filter((x: any) => x !== v) : [...arr, v] };
  });

  // the interviewer said "not eligible" (and no admin override since) — switching to eligible needs a heads-up
  const iv = standing?.interview;
  const interviewSaidNo = iv?.decision === 'not_eligible' && !standing?.override;
  const overridingInterview = !!f && interviewSaidNo && !origEligible && !!f.eligible;
  const interviewerName = iv?.interviewerName || t('el entrevistador', 'the interviewer');

  const save = async () => {
    if (overridingInterview && !window.confirm(t(
      `${interviewerName} marcó a este conductor como NO elegible. Habla con ${interviewerName} para conocer el motivo antes de habilitarlo.\n\n¿Hacerlo elegible de todos modos?`,
      `${interviewerName} marked this driver as NOT eligible. Speak to ${interviewerName} to find out why before making them eligible.\n\nMake the driver eligible anyway?`,
    ))) return;
    setSaving(true); setErr(null);
    try {
      await api.updateDriver(driverId, {
        name: f.name, email: f.email, phone: f.phone, address: f.address, cedula: f.cedula,
        vehicle: f.vehicle, banking: f.banking, zones: f.zones, days: f.days, blocks: f.blocks,
        securityCleared: f.securityCleared, eligible: f.eligible, status: f.status, rateCardId: f.rateCardId || '',
      });
      onSaved();
    } catch (e: any) { setErr(e.message); } finally { setSaving(false); }
  };

  const savePassword = async () => {
    if (pw.trim().length < 6) { setPwNote(t('Mínimo 6 caracteres.', 'At least 6 characters.')); return; }
    setPwBusy(true); setPwNote('');
    try { await api.setDriverPassword(driverId, pw.trim()); setPw(''); setPwNote(t('Contraseña actualizada ✓', 'Password updated ✓')); }
    catch (e: any) { setPwNote(e.message); } finally { setPwBusy(false); }
  };

  const chip = (on: boolean, label: string, onClick: () => void, key: string) => (
    <button key={key} onClick={onClick} className={`badge ${on ? 'badge-brand' : 'badge-gray'}`}
      style={{ cursor: 'pointer', border: 'none' }}>{label}</button>
  );

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', display: 'grid', placeItems: 'center', zIndex: 50, padding: 16 }}>
      <div onClick={(e) => e.stopPropagation()} className="card" style={{ width: 460, maxWidth: '100%', maxHeight: '90vh', overflowY: 'auto', padding: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
          <span className="eyebrow">{t('Editar conductor', 'Edit driver')}</span>
          <button onClick={onClose} className="btn btn-ghost" style={{ padding: '4px 10px' }}>✕</button>
        </div>
        {!f && !err && <div style={{ color: 'var(--ink-500)', padding: 20 }}>…</div>}
        {f && (<>
          <EField label={t('Nombre completo', 'Full name')}><input className="input" value={f.name || ''} onChange={(e) => setF({ ...f, name: e.target.value })} /></EField>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <EField label={t('Celular (usuario)', 'Mobile (username)')}><input className="input mono" value={f.phone || ''} onChange={(e) => setF({ ...f, phone: e.target.value })} /></EField>
            <EField label={t('Correo', 'Email')}><input className="input" value={f.email || ''} onChange={(e) => setF({ ...f, email: e.target.value })} /></EField>
          </div>
          <EField label={t('Documento nacional', 'National ID')}><input className="input mono" value={f.cedula || ''} onChange={(e) => setF({ ...f, cedula: e.target.value })} /></EField>
          <EField label={t('Dirección', 'Address')}><input className="input" value={f.address || ''} onChange={(e) => setF({ ...f, address: e.target.value })} /></EField>

          <div className="eyebrow" style={{ margin: '14px 0 8px' }}>{t('Datos bancarios', 'Banking details')}</div>
          <div style={{ fontSize: 11.5, color: 'var(--ink-500)', marginBottom: 8 }}>{t('La cuenta debe estar a nombre del conductor.', 'Account must be in the driver’s name.')}</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <EField label={t('Banco', 'Bank name')}><input className="input" value={f.banking?.bankName || ''} onChange={(e) => setB('bankName', e.target.value)} /></EField>
            <EField label={t('Sucursal', 'Branch address')}><input className="input" value={f.banking?.branchAddress || ''} onChange={(e) => setB('branchAddress', e.target.value)} /></EField>
            <EField label={t('Número de cuenta', 'Account number')}><input className="input mono" value={f.banking?.accountNumber || ''} onChange={(e) => setB('accountNumber', e.target.value)} /></EField>
            <EField label={t('Tipo de cuenta', 'Account type')}>
              <select className="input" value={f.banking?.accountType || ''} onChange={(e) => setB('accountType', e.target.value)}>
                <option value="">—</option>
                <option value="savings">{t('Ahorros', 'Savings')}</option>
                <option value="checking">{t('Corriente', 'Checking')}</option>
              </select>
            </EField>
            <EField label={t('Número de tránsito', 'Transit number')}><input className="input mono" value={f.banking?.transitNumber || ''} onChange={(e) => setB('transitNumber', e.target.value)} /></EField>
            <EField label={t('Código SWIFT', 'SWIFT code')}><input className="input mono" style={{ textTransform: 'uppercase' }} value={f.banking?.swiftCode || ''} onChange={(e) => setB('swiftCode', e.target.value)} /></EField>
          </div>

          <div className="eyebrow" style={{ margin: '14px 0 8px' }}>{t('Vehículo', 'Vehicle')}</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <EField label={t('Tipo', 'Type')}>
              <select className="input" value={f.vehicle?.type || ''} onChange={(e) => setV('type', e.target.value)}>
                <option value="">—</option>
                {VEHICLE_TYPES.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
            </EField>
            <EField label={t('Placa', 'Plate')}><input className="input mono" style={{ textTransform: 'uppercase' }} value={f.vehicle?.plate || ''} onChange={(e) => setV('plate', e.target.value)} /></EField>
            <EField label={t('Marca', 'Make')}><input className="input" value={f.vehicle?.brand || ''} onChange={(e) => setV('brand', e.target.value)} /></EField>
            <EField label={t('Modelo', 'Model')}><input className="input" value={f.vehicle?.model || ''} onChange={(e) => setV('model', e.target.value)} /></EField>
            <EField label={t('Año', 'Year')}><input className="input mono" value={f.vehicle?.year || ''} onChange={(e) => setV('year', e.target.value)} /></EField>
            <EField label={t('Color', 'Color')}><input className="input" value={f.vehicle?.color || ''} onChange={(e) => setV('color', e.target.value)} /></EField>
          </div>

          <div className="eyebrow" style={{ margin: '14px 0 8px' }}>{t('Zonas de operación', 'Operating zones')}</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {zones.map((z) => chip((f.zones || []).includes(z.slug), lang === 'es' ? z.nameEs : z.nameEn, () => toggle('zones', z.slug), z.slug))}
          </div>

          <div className="eyebrow" style={{ margin: '14px 0 8px' }}>{t('Días disponibles', 'Available days')}</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {WEEKDAYS.map(([n, en, es]) => chip((f.days || []).includes(n), lang === 'es' ? es : en, () => toggle('days', n), String(n)))}
          </div>
          <div className="eyebrow" style={{ margin: '14px 0 8px' }}>{t('Franjas horarias', 'Time blocks')}</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {BLOCKS.map(([id, en, es]) => chip((f.blocks || []).includes(id), lang === 'es' ? es : en, () => toggle('blocks', id), id))}
          </div>

          <div className="eyebrow" style={{ margin: '14px 0 8px' }}>{t('Tarifa de pago', 'Pay rate card')}</div>
          <EField label={t('Tarifa asignada', 'Assigned rate card')}>
            <select className="input" value={f.rateCardId || ''} onChange={(e) => setF({ ...f, rateCardId: e.target.value })}>
              <option value="">{t('(Predeterminada)', '(Default)')}</option>
              {cards.map((c) => <option key={c.id} value={c.id}>{c.name}{c.isDefault ? ` · ${t('predet.', 'default')}` : ''}</option>)}
            </select>
          </EField>

          <div className="eyebrow" style={{ margin: '14px 0 8px' }}>{t('Estado y seguridad', 'Status & security')}</div>
          <EField label={t('Estado', 'Status')}>
            <select className="input" value={f.status || ''} onChange={(e) => setF({ ...f, status: e.target.value })}>
              {DRIVER_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </EField>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, marginTop: 8 }}>
            <input type="checkbox" checked={!!f.securityCleared} onChange={(e) => setF({ ...f, securityCleared: e.target.checked })} />
            {t('Verificación de seguridad aprobada', 'Security cleared')}
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, marginTop: 6 }}>
            <input type="checkbox" checked={!!f.eligible} disabled={interviewSaidNo && !origEligible && role !== 'admin'}
              onChange={(e) => setF({ ...f, eligible: e.target.checked })} />
            {t('Elegible para recibir entregas', 'Eligible for deliveries')}
          </label>
          {interviewSaidNo && !origEligible && (
            <div style={{ marginTop: 8, padding: 10, borderRadius: 10, fontSize: 12.5, lineHeight: 1.45,
              background: overridingInterview ? 'var(--amber-tint, #fff4e0)' : 'var(--surface-2)', border: `1px solid ${overridingInterview ? 'var(--amber-ink, #b26a00)' : 'var(--line)'}` }}>
              <div style={{ fontWeight: 600 }}>⚠ {t(`${interviewerName} marcó a este conductor como NO elegible`, `${interviewerName} marked this driver as NOT eligible`)}
                {iv?.decidedAt && <span className="mono" style={{ fontWeight: 400, fontSize: 10.5, color: 'var(--ink-500)' }}> · {new Date(iv.decidedAt).toLocaleDateString()}</span>}
              </div>
              {iv?.notes && <div style={{ marginTop: 4, whiteSpace: 'pre-wrap', color: 'var(--ink-600)' }}>“{iv.notes}”</div>}
              <div style={{ marginTop: 4 }}>
                {role === 'admin'
                  ? t(`Antes de hacerlo elegible, habla con ${interviewerName} para saber por qué no debería serlo. El cambio queda registrado a tu nombre.`,
                      `Before making them eligible, speak to ${interviewerName} to find out why they should not be. The change is recorded under your name.`)
                  : t('Solo un administrador puede anular la decisión del entrevistador.', "Only an admin can override the interviewer's decision.")}
              </div>
            </div>
          )}
          {standing?.override && (
            <div className="mono" style={{ marginTop: 6, fontSize: 10.5, color: 'var(--ink-500)' }}>
              {t('Elegibilidad anulada por', 'Eligibility overridden by')} {standing.override.by || 'admin'} · {new Date(standing.override.at).toLocaleString()}
            </div>
          )}

          {role === 'admin' && (
            <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--line)' }}>
              <div className="eyebrow" style={{ marginBottom: 6 }}>{t('Contraseña del conductor', 'Driver password')}</div>
              <div style={{ fontSize: 11.5, color: 'var(--ink-500)', marginBottom: 8 }}>{t('Ingresa una nueva contraseña (ingreso con celular + contraseña).', 'Set a new password (driver signs in with mobile + password).')}</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input className="input" type="text" autoComplete="off" value={pw} onChange={(e) => setPw(e.target.value)} placeholder={t('Mín. 6 caracteres', 'Min. 6 characters')} style={{ flex: 1 }} />
                <button className="btn btn-ghost" disabled={pwBusy || pw.trim().length < 6} onClick={savePassword}>{pwBusy ? '…' : t('Cambiar', 'Set')}</button>
              </div>
              {pwNote && <div className={pwNote.includes('✓') ? 'badge badge-blue' : 'badge badge-red'} style={{ marginTop: 8, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{pwNote}</div>}
            </div>
          )}

          {err && <div className="badge badge-red" style={{ marginTop: 12 }}>{err}</div>}
          <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
            <button className="btn btn-ghost" style={{ flex: 1 }} onClick={onClose}>{t('Cancelar', 'Cancel')}</button>
            <button className="btn btn-primary" style={{ flex: 1 }} disabled={saving} onClick={save}>{saving ? '…' : t('Guardar', 'Save')}</button>
          </div>
        </>)}
        {err && !f && <div className="badge badge-red" style={{ marginTop: 12 }}>{err}</div>}
      </div>
    </div>
  );
}

function EField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={{ display: 'block', marginTop: 10 }}>
      <div style={{ fontSize: 11.5, color: 'var(--ink-500)', marginBottom: 4 }}>{label}</div>
      {children}
    </label>
  );
}

// Document review queue (admin + security officer): approve/reject the
// documents drivers upload after onboarding; rejection notifies over WhatsApp.
function DocumentReviews({ onChanged }: { onChanged: () => void }) {
  const { t, lang } = useI18n();
  const [rows, setRows] = useState<any[] | null>(null);
  const [viewDoc, setViewDoc] = useState<{ id: string; name: string } | null>(null);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const flash = (m: string) => { setToast(m); setTimeout(() => setToast(null), 3200); };
  const load = () => api.documentReviews().then(setRows).catch(() => setRows([]));

  useRoom('ops');
  useEffect(() => { load(); }, []);
  useEvent('document.pending', useCallback(() => load(), []));

  const approve = async (r: any) => {
    setBusy(r.id);
    try { await api.approveDocument(r.id); flash(t('Documento aprobado', 'Document approved')); await load(); onChanged(); }
    catch (e: any) { flash(e.message); } finally { setBusy(''); }
  };
  const doReject = async (r: any) => {
    if (!reason.trim()) return;
    setBusy(r.id);
    try {
      const res = await api.rejectDocument(r.id, reason.trim());
      flash(res.whatsappNotified
        ? t('Rechazado · conductor notificado por WhatsApp', 'Rejected · driver notified via WhatsApp')
        : t('Rechazado (WhatsApp no enviado)', 'Rejected (WhatsApp not sent)'));
      setRejecting(null); setReason(''); await load(); onChanged();
    } catch (e: any) { flash(e.message); } finally { setBusy(''); }
  };

  return (
    <div style={{ maxWidth: 760 }}>
      <div style={{ fontSize: 13, color: 'var(--ink-500)', marginBottom: 14 }}>
        {t('Documentos subidos por conductores que esperan revisión.', 'Driver-uploaded documents awaiting review.')}
      </div>
      {!rows && <div style={{ color: 'var(--ink-500)' }}>…</div>}
      {rows && !rows.length && <div className="card" style={{ padding: 24, textAlign: 'center', color: 'var(--ink-500)' }}>{t('No hay documentos pendientes.', 'No documents pending review.')}</div>}
      <div style={{ display: 'grid', gap: 12 }}>
        {(rows || []).map((r) => (
          <div key={r.id} className="card" style={{ padding: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 15 }}>{lang === 'es' ? r.docNameEs : r.docName}{r.required && <span style={{ color: 'var(--brand-ink)' }}> *</span>}</div>
                <div className="mono" style={{ fontSize: 12, color: 'var(--ink-500)' }}>{r.driverName || r.driverId}{r.phone ? ` · ${r.phone}` : ''}</div>
                <div className="mono" style={{ fontSize: 11, color: 'var(--ink-400)' }}>
                  {t('Subido', 'Uploaded')} {new Date(r.uploadedAt).toLocaleString()}{r.expiryDate ? ` · ${t('vence', 'exp')} ${r.expiryDate}` : ''}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                {r.hasFile && <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5 }} onClick={() => setViewDoc({ id: r.id, name: r.docName })}>{t('Ver', 'View')}</button>}
                <button className="btn btn-primary" style={{ padding: '5px 12px', fontSize: 12.5 }} disabled={busy === r.id} onClick={() => approve(r)}>{t('Aprobar', 'Approve')}</button>
                <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5, color: 'var(--red-ink, #d9342b)' }} disabled={busy === r.id} onClick={() => { setRejecting(rejecting === r.id ? null : r.id); setReason(''); }}>{t('Rechazar', 'Reject')}</button>
              </div>
            </div>
            {rejecting === r.id && (
              <div style={{ marginTop: 12, display: 'grid', gap: 8 }}>
                <textarea className="input" rows={2} placeholder={t('Motivo del rechazo (se envía al conductor por WhatsApp)', 'Rejection reason (sent to the driver via WhatsApp)')}
                  value={reason} onChange={(e) => setReason(e.target.value)} />
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                  <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5 }} onClick={() => { setRejecting(null); setReason(''); }}>{t('Cancelar', 'Cancel')}</button>
                  <button className="btn btn-primary" style={{ padding: '5px 12px', fontSize: 12.5, background: 'var(--red-ink, #d9342b)' }} disabled={!reason.trim() || busy === r.id} onClick={() => doReject(r)}>{t('Confirmar rechazo', 'Confirm rejection')}</button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
      {viewDoc && <DocViewer docId={viewDoc.id} name={viewDoc.name} onClose={() => setViewDoc(null)} />}
      {toast && <div style={{ position: 'fixed', bottom: 20, left: '50%', transform: 'translateX(-50%)', background: 'var(--ink-900)', color: '#fff', padding: '10px 16px', borderRadius: 10, fontSize: 13, zIndex: 60, boxShadow: 'var(--shadow-lg)' }}>{toast}</div>}
    </div>
  );
}

// Barbados road network (from "Barbados Roads.kmz"), projected with the same
// box as toXY. Lazy-loaded so it doesn't weigh down the initial bundle.
function RoadsLayer() {
  const [roads, setRoads] = useState<{ major: string; medium: string; minor: string; vb: number } | null>(null);
  useEffect(() => {
    let live = true;
    import('./assets/barbados-roads')
      .then((m) => { if (live) setRoads({ ...m.ROADS, vb: m.ROADS_VIEWBOX }); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  if (!roads) return null;
  const line = (d: string, stroke: string, w: number, o = 1) => (
    <path d={d} fill="none" stroke={stroke} strokeWidth={w} opacity={o}
      vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" />
  );
  return (
    <svg viewBox={`0 0 ${roads.vb} ${roads.vb}`} preserveAspectRatio="none"
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }} aria-hidden>
      {line(roads.minor, 'var(--ink-400, #9fb0b8)', 0.5, 0.5)}
      {line(roads.medium, 'var(--ink-500, #6b7d86)', 0.9, 0.75)}
      {line(roads.major, 'var(--ink-700, #45555d)', 1.5, 0.9)}
    </svg>
  );
}

// Parish boundaries overlay (from "Parishes.kmz"), same projection as the roads.
function ParishesLayer() {
  const [data, setData] = useState<{ parishes: any[]; vb: number } | null>(null);
  useEffect(() => {
    let live = true;
    import('./assets/barbados-parishes')
      .then((m) => { if (live) setData({ parishes: m.PARISHES, vb: m.PARISHES_VIEWBOX }); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  if (!data) return null;
  return (
    <>
      <svg viewBox={`0 0 ${data.vb} ${data.vb}`} preserveAspectRatio="none"
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }} aria-hidden>
        {data.parishes.map((p) => (
          <path key={p.name} d={p.d} fill="var(--brand, #16a34a)" fillOpacity={0.07} stroke="var(--brand-ink, #0b6b3a)" strokeWidth={1.2} vectorEffect="non-scaling-stroke" strokeOpacity={0.65} />
        ))}
      </svg>
      {data.parishes.map((p) => (
        <div key={`t-${p.name}`} style={{ position: 'absolute', left: `${(p.cx / data.vb) * 100}%`, top: `${(p.cy / data.vb) * 100}%`, transform: 'translate(-50%,-50%)', pointerEvents: 'none', fontSize: 10, fontWeight: 700, color: 'var(--ink-700)', textShadow: '0 0 3px #fff, 0 0 3px #fff, 0 0 3px #fff', whiteSpace: 'nowrap' }}>{p.name}</div>
      ))}
    </>
  );
}

// The day's plan for the live map, broken down PER PLAN: each plan shows its
// parish lines and the drivers on each, with per-plan packages and status.
const prettyParish = (slug: string) => (slug || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const dayStatusBadge: Record<string, string> = {
  delivered: 'badge-brand', en_route: 'badge-blue', picked_up: 'badge-blue', en_route_pickup: 'badge-blue',
  accepted: 'badge-brand', auto_accepted: 'badge-brand', assigned: 'badge-gray',
  offered: 'badge-amber', declined: 'badge-gray', cancelled: 'badge-red', failed: 'badge-red',
};
const planStatusBadge: Record<string, string> = {
  draft: 'badge-gray', broadcasting: 'badge-blue', completed: 'badge-brand', cancelled: 'badge-red', unfeasible: 'badge-red',
};

function DayPlanTable() {
  const { t } = useI18n();
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [data, setData] = useState<any>(null);
  const load = useCallback(() => { api.dayPlan(date).then(setData).catch(() => setData(null)); }, [date]);
  useEffect(() => { load(); }, [load]);
  useEvent('plan.tender.accepted', useCallback(() => load(), [load]));
  useEvent('plan.broadcast', useCallback(() => load(), [load]));

  const plans: any[] = data?.plans ?? [];
  const totals = data?.totals ?? { drivers: 0, assignments: 0, packages: 0 };

  return (
    <div className="card" style={{ flex: 1, minWidth: 300, padding: 16, alignSelf: 'stretch' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
        <span className="eyebrow">{t('Plan del día', "Day's plan")}</span>
        <input className="input mono" type="date" style={{ width: 150 }} value={date} onChange={(e) => setDate(e.target.value)} />
      </div>
      <div className="mono" style={{ fontSize: 11, color: 'var(--ink-500)', marginBottom: 12 }}>
        {plans.length} {t('planes', 'plans')} · {totals.drivers} {t('conductores', 'drivers')} · {totals.packages} {t('paquetes', 'packages')}
      </div>
      {plans.length === 0 && <div style={{ fontSize: 13, color: 'var(--ink-500)', padding: '14px 0' }}>{t('No hay planes para esta fecha.', 'No plans for this date.')}</div>}
      <div style={{ display: 'grid', gap: 14 }}>
        {plans.map((p) => (
          <div key={p.id} style={{ border: '1px solid var(--line)', borderRadius: 12, overflow: 'hidden' }}>
            {/* plan header */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 12px', background: 'var(--surface-2)' }}>
              <span className="mono" style={{ fontWeight: 700, fontSize: 13 }}>{p.reference}</span>
              {p.name && <span style={{ fontSize: 12, color: 'var(--ink-600)' }}>{p.name}</span>}
              <span className={`badge ${planStatusBadge[p.status] || 'badge-gray'}`} style={{ marginLeft: 'auto' }}>{p.status === 'unfeasible' ? t('no viable', 'unfeasible') : p.status}</span>
            </div>
            {/* parish lines */}
            {p.lines.map((l: any, li: number) => (
              <div key={li} style={{ borderTop: '1px solid var(--line)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 12px' }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{prettyParish(l.parish)}</span>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-500)' }}>{l.acceptedPackages}/{l.requiredPackages} {t('paq.', 'pkgs')}</span>
                  <span className={`badge ${planLineBadge[l.status] || 'badge-gray'}`} style={{ marginLeft: 'auto' }}>{l.status === 'unfeasible' ? t('no viable', 'unfeasible') : l.status}</span>
                </div>
                {l.drivers.length === 0 ? (
                  <div style={{ padding: '2px 12px 9px', fontSize: 12, color: 'var(--ink-400)' }}>{t('Sin conductores asignados', 'No drivers assigned')}</div>
                ) : (
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                    <tbody>
                      {l.drivers.map((d: any, di: number) => (
                        <tr key={di} style={{ borderTop: '1px solid var(--surface-2)' }}>
                          <td style={{ padding: '6px 12px' }}>
                            <span style={{ fontWeight: 500 }}>{d.driver}{d.preassigned ? ' ★' : ''}</span>
                            {d.vehicle && <span className="mono" style={{ fontSize: 10, color: 'var(--ink-500)' }}> · {d.vehicle}</span>}
                            {(d.plannedArrival || d.actualArrival) && (
                              <div className="mono" style={{ fontSize: 10, color: d.arrivalDeltaMin != null && d.arrivalDeltaMin > 10 ? 'var(--red-ink, #d9342b)' : 'var(--ink-500)' }}>
                                🕐 {d.plannedArrival || '—'}{d.actualArrival ? ` → ${d.actualArrival}` : ''}
                                {d.arrivalDeltaMin != null ? ` (${d.arrivalDeltaMin > 0 ? '+' : ''}${d.arrivalDeltaMin}m)` : ''}
                              </div>
                            )}
                          </td>
                          <td style={{ padding: '6px 8px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                            <span className="mono" style={{ fontWeight: 600 }}>{d.packages}</span>
                            <span style={{ fontSize: 10, color: d.picked ? 'var(--brand-ink)' : 'var(--ink-400)' }}> {d.picked ? t('recog.', 'picked') : t('asig.', 'assg')}</span>
                          </td>
                          <td style={{ padding: '6px 12px', textAlign: 'right' }}><span className={`badge ${dayStatusBadge[d.status] || 'badge-gray'}`}>{d.status}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

// An admin-imported overlay (Sub-Zones, etc.). Rings/lines are projected with
// the same box as the driver dots (toXY -> 0..100) so everything aligns.
function DynamicLayer({ layer }: { layer: any }) {
  const pathOf = (pts: number[][], close: boolean) =>
    pts.map((p, i) => { const { x, y } = toXY(p[0], p[1]); return `${i ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)}`; }).join(' ') + (close ? ' Z' : '');
  const centroid = (ring: number[][]) => {
    let sx = 0, sy = 0; for (const p of ring) { const { x, y } = toXY(p[0], p[1]); sx += x; sy += y; }
    return { x: sx / ring.length, y: sy / ring.length };
  };
  return (
    <>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none"
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }} aria-hidden>
        {layer.features.map((f: any, fi: number) => {
          const c = f.color || layer.color || '#2563eb';
          return (
            <g key={fi}>
              {(f.rings || []).map((ring: number[][], ri: number) => (
                <path key={`r${ri}`} d={pathOf(ring, true)} fill={c} fillOpacity={0.16} stroke={c}
                  strokeWidth={1.1} strokeOpacity={0.9} vectorEffect="non-scaling-stroke" fillRule="evenodd" />
              ))}
              {(f.lines || []).map((line: number[][], li: number) => (
                <path key={`l${li}`} d={pathOf(line, false)} fill="none" stroke={c} strokeWidth={1.5}
                  vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" />
              ))}
            </g>
          );
        })}
      </svg>
      {layer.features.map((f: any, fi: number) => {
        const label = f.props?.code?.replace(/^BGI-/, '') || f.name?.split('|')[0]?.trim();
        const ring = f.rings?.[0];
        if (!label || !ring) return null;
        const { x, y } = centroid(ring);
        return (
          <div key={`t${fi}`} style={{ position: 'absolute', left: `${x}%`, top: `${y}%`, transform: 'translate(-50%,-50%)',
            pointerEvents: 'none', fontSize: 8.5, fontWeight: 700, color: f.color || layer.color,
            textShadow: '0 0 3px #fff,0 0 3px #fff,0 0 2px #fff', whiteSpace: 'nowrap' }}>{label}</div>
        );
      })}
    </>
  );
}

function LiveMap({ role }: { role?: string }) {
  const { t } = useI18n();
  const canEdit = role === 'admin';
  const [drivers, setDrivers] = useState<Record<string, any>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [activity, setActivity] = useState<DriverActivity>('all');
  const [activityOf, setActivityOf] = useState<Record<string, string>>({});
  const [layers, setLayers] = useState<{ roads: boolean; parishes: boolean }>({ roads: true, parishes: false });
  const [dynLayers, setDynLayers] = useState<any[]>([]);
  const [dynOn, setDynOn] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<null | { name: string; color: string; features: any[]; count: number }>(null);
  const [importing, setImporting] = useState(false);
  const [layerErr, setLayerErr] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const { connected } = useRoom('ops');

  const loadLayers = useCallback(() => {
    api.mapLayers().then((list) => {
      setDynLayers(list);
      setDynOn((prev) => { const next = { ...prev }; for (const l of list) if (!(l.id in next)) next[l.id] = l.visible; return next; });
    }).catch(() => {});
  }, []);
  useEffect(() => { loadLayers(); }, [loadLayers]);

  const onPickFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file) return;
    setLayerErr('');
    try { const parsed = await parseKmlOrKmz(file); setPending({ name: parsed.name, color: '#2563eb', features: parsed.features, count: parsed.features.length }); }
    catch (er: any) { setLayerErr(er?.message || t('No se pudo leer el archivo', 'Could not read the file')); }
  };
  const doImport = async () => {
    if (!pending) return;
    setImporting(true); setLayerErr('');
    try { const created = await api.createMapLayer({ name: pending.name, color: pending.color, features: pending.features, visible: true }); setDynOn((p) => ({ ...p, [created.id]: true })); setPending(null); loadLayers(); }
    catch (er: any) { setLayerErr(er?.message || 'Error'); } finally { setImporting(false); }
  };
  const delLayer = async (l: any) => {
    if (!window.confirm(t(`¿Eliminar la capa "${l.name}"?`, `Delete layer "${l.name}"?`))) return;
    try { await api.deleteMapLayer(l.id); loadLayers(); } catch (er: any) { setLayerErr(er?.message || 'Error'); }
  };

  useEffect(() => {
    api.live().then((list) => {
      const m: Record<string, any> = {};
      list.forEach((d) => (m[d.id] = d));
      setDrivers(m);
    }).catch(() => {});
    api.drivers().then((rows) => { const m: Record<string, string> = {}; rows.forEach((d) => (m[d.id] = d.activity)); setActivityOf(m); }).catch(() => {});
  }, []);

  useEvent('driver.location', useCallback((p: any) => {
    setDrivers((prev) => ({ ...prev, [p.driverId]: { ...(prev[p.driverId] || { id: p.driverId }), lng: p.lng, lat: p.lat } }));
  }, []));

  const located = Object.values(drivers).filter((d: any) => d.lng != null).map((d: any) => ({ ...d, activity: activityOf[d.id] }));
  const list = byActivity(located, activity);
  const moving = list.filter((d: any) => d.status === 'enroute' || d.status === 'delivering').length;

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
        <span className="badge badge-brand">{list.length} {t('conductores', 'drivers')}</span>
        <span className="badge badge-blue">{moving} {t('en movimiento', 'moving')}</span>
        <ActivitySelect value={activity} onChange={(a) => { setActivity(a); setSelected(null); }} rows={located} style={{ width: 250, padding: '4px 8px', fontSize: 12.5 }} />
        <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
          <span style={{ width: 7, height: 7, borderRadius: 99, background: connected ? 'var(--brand)' : 'var(--ink-400)' }} className={connected ? 'live-dot' : ''} />
          <span className="mono" style={{ color: 'var(--ink-500)' }}>{connected ? 'WS' : '—'}</span>
        </span>
      </div>
      <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div className="card" style={{ position: 'relative', width: 'min(100%, 460px)', aspectRatio: MAP_ASPECT, overflow: 'hidden', background: 'var(--surface-2, #eef3f5)' }}>
          {layers.roads && <RoadsLayer />}
          {layers.parishes && <ParishesLayer />}
          {dynLayers.filter((l) => dynOn[l.id]).map((l) => <DynamicLayer key={l.id} layer={l} />)}
          {/* layer control */}
          <div style={{ position: 'absolute', top: 8, left: 8, zIndex: 6, background: 'var(--surface)', borderRadius: 9, boxShadow: 'var(--shadow)', padding: '7px 10px', display: 'grid', gap: 4, maxHeight: '82%', overflowY: 'auto', maxWidth: 190 }}>
            <div className="eyebrow" style={{ fontSize: 9.5 }}>{t('Capas', 'Layers')}</div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, cursor: 'pointer' }}>
              <input type="checkbox" checked={layers.roads} onChange={(e) => setLayers((l) => ({ ...l, roads: e.target.checked }))} /> {t('Carreteras', 'Roads')}
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, cursor: 'pointer' }}>
              <input type="checkbox" checked={layers.parishes} onChange={(e) => setLayers((l) => ({ ...l, parishes: e.target.checked }))} /> {t('Parroquias', 'Parishes')}
            </label>
            {dynLayers.map((l) => (
              <div key={l.id} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, cursor: 'pointer', flex: 1, minWidth: 0 }}>
                  <input type="checkbox" checked={!!dynOn[l.id]} onChange={(e) => setDynOn((p) => ({ ...p, [l.id]: e.target.checked }))} />
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: l.color, flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${l.name} · ${l.featureCount}`}>{l.name}</span>
                </label>
                {canEdit && <button onClick={() => delLayer(l)} title={t('Eliminar capa', 'Delete layer')} style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--ink-400)', fontSize: 12, padding: 0, lineHeight: 1 }}>✕</button>}
              </div>
            ))}
            {canEdit && (
              <>
                <input ref={fileRef} type="file" accept=".kml,.kmz,application/vnd.google-earth.kml+xml,application/vnd.google-earth.kmz" onChange={onPickFile} style={{ display: 'none' }} />
                <button className="btn btn-ghost" style={{ padding: '3px 6px', fontSize: 10.5, marginTop: 2 }} onClick={() => fileRef.current?.click()}>+ {t('Importar KML/KMZ', 'Import KML/KMZ')}</button>
              </>
            )}
            {layerErr && <div style={{ fontSize: 10, color: 'var(--red-ink, #d9342b)', maxWidth: 168 }}>{layerErr}</div>}
          </div>
          {/* import confirm card */}
          {pending && (
            <div style={{ position: 'absolute', inset: 0, zIndex: 8, background: 'rgba(0,0,0,.28)', display: 'grid', placeItems: 'center', padding: 12 }}>
              <div className="card" style={{ padding: 16, width: 280, maxWidth: '100%', background: 'var(--surface)' }}>
                <div className="eyebrow" style={{ marginBottom: 10 }}>{t('Importar capa', 'Import layer')}</div>
                <label className="field-label">{t('Nombre', 'Name')}</label>
                <input className="input" value={pending.name} onChange={(e) => setPending((p) => p && ({ ...p, name: e.target.value }))} style={{ marginBottom: 10 }} />
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
                  <div>
                    <label className="field-label">{t('Color', 'Color')}</label>
                    <input type="color" value={pending.color} onChange={(e) => setPending((p) => p && ({ ...p, color: e.target.value }))} style={{ width: 42, height: 30, padding: 0, border: '1px solid var(--line)', borderRadius: 6, background: 'none' }} />
                  </div>
                  <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-500)', marginTop: 14 }}>{pending.count} {t('formas', 'shapes')}</div>
                </div>
                <div className="mono" style={{ fontSize: 10, color: 'var(--ink-400)', marginBottom: 10 }}>{t('Los colores propios del archivo se conservan por forma.', "Each shape keeps its own colour from the file.")}</div>
                {layerErr && <div className="badge badge-red" style={{ marginBottom: 10, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{layerErr}</div>}
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className="btn btn-ghost" style={{ flex: 1 }} onClick={() => { setPending(null); setLayerErr(''); }}>{t('Cancelar', 'Cancel')}</button>
                  <button className="btn btn-primary" style={{ flex: 1 }} disabled={importing || !pending.name.trim()} onClick={doImport}>{importing ? '…' : t('Importar', 'Import')}</button>
                </div>
              </div>
            </div>
          )}
          {list.map((d: any) => {
            const { x, y } = toXY(d.lng, d.lat);
            const on = selected === d.id;
            return (
              <button key={d.id} onClick={() => setSelected(on ? null : d.id)} title={d.name}
                style={{ position: 'absolute', left: `${x}%`, top: `${y}%`, transform: 'translate(-50%,-50%)',
                  transition: 'left 1.2s linear, top 1.2s linear', background: 'none', border: 'none', padding: 0, cursor: 'pointer', zIndex: on ? 5 : 1 }}>
                <div style={{ width: on ? 18 : 14, height: on ? 18 : 14, borderRadius: 99, background: tierColor[d.tier] || 'var(--ink-500)',
                  border: on ? '3px solid var(--ink-900)' : '2px solid #fff', boxShadow: on ? '0 0 0 3px var(--brand-tint)' : 'var(--shadow)' }} />
                {d.name && <div className="mono" style={{ fontSize: 10, marginTop: 2, color: 'var(--ink-700)', whiteSpace: 'nowrap', transform: 'translateX(-50%)', marginLeft: 7 }}>{d.name.split(' ')[0]}</div>}
              </button>
            );
          })}
          {!list.length && <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: 'var(--ink-500)' }}>{t('Sin conductores activos', 'No active drivers')}</div>}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, flex: 1, minWidth: 300 }}>
          {selected && drivers[selected] && (
            <DriverStatsPanel driverId={selected} name={drivers[selected].name}
              sub={[drivers[selected].vehicle, drivers[selected].tier].filter(Boolean).join(' · ')}
              role={role} onClose={() => setSelected(null)} />
          )}
          <DayPlanTable />
        </div>
      </div>
    </div>
  );
}

// Export every driver's full profile (incl. banking) to Excel (admin only).
function DriverProfileExport({ role, groupId, activity }: { role?: string; groupId?: string; activity?: string }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  if (role !== 'admin') return null;

  const run = async () => {
    setBusy(true); setNote('');
    try {
      const data = await api.driverProfileExport(groupId, activity);
      if (!data.rows.length) { setNote(t('Sin conductores', 'No drivers')); setBusy(false); return; }
      const ExcelJS = (await import('exceljs')).default;
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Drivers');
      ws.columns = [
        { header: t('Nombre', 'Name'), key: 'name', width: 22 },
        { header: t('Celular', 'Phone'), key: 'phone', width: 14 },
        { header: t('Correo', 'Email'), key: 'email', width: 22 },
        { header: t('Documento', 'National ID'), key: 'cedula', width: 16 },
        { header: t('Dirección', 'Address'), key: 'address', width: 26 },
        { header: t('Vehículo', 'Vehicle'), key: 'vehicle', width: 10 },
        { header: t('Placa', 'Plate'), key: 'plate', width: 10 },
        { header: t('Marca', 'Make'), key: 'brand', width: 12 },
        { header: t('Modelo', 'Model'), key: 'model', width: 12 },
        { header: t('Año', 'Year'), key: 'year', width: 8 },
        { header: t('Color', 'Color'), key: 'color', width: 10 },
        { header: t('Nivel', 'Tier'), key: 'tier', width: 11 },
        { header: t('Estado', 'Status'), key: 'status', width: 11 },
        { header: t('Elegible', 'Eligible'), key: 'eligible', width: 9 },
        { header: t('Seguridad', 'Security'), key: 'securityCleared', width: 10 },
        { header: t('Zonas', 'Zones'), key: 'zones', width: 20 },
        { header: t('Días', 'Days'), key: 'days', width: 12 },
        { header: t('Franjas', 'Blocks'), key: 'blocks', width: 16 },
        { header: t('Entregas', 'Deliveries'), key: 'deliveries', width: 10 },
        { header: t('Actividad', 'Activity'), key: 'activity', width: 12 },
        { header: t('Última entrega', 'Last delivery'), key: 'lastDeliveryDate', width: 13 },
        { header: 'Rating', key: 'avgRating', width: 8 },
        { header: t('Banco', 'Bank'), key: 'bankName', width: 18 },
        { header: t('Sucursal', 'Branch'), key: 'branchAddress', width: 22 },
        { header: t('Cuenta', 'Account #'), key: 'accountNumber', width: 16 },
        { header: t('Tipo', 'Acct type'), key: 'accountType', width: 11 },
        { header: t('Tránsito', 'Transit'), key: 'transitNumber', width: 11 },
        { header: 'SWIFT', key: 'swiftCode', width: 12 },
        { header: t('Registrado', 'Registered'), key: 'registeredAt', width: 12 },
      ];
      ws.getRow(1).font = { bold: true };
      data.rows.forEach((r: any) => ws.addRow({ ...r, registeredAt: r.registeredAt ? new Date(r.registeredAt).toISOString().slice(0, 10) : '' }));
      const buf = await wb.xlsx.writeBuffer();
      const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `PasarEx-drivers-${new Date().toISOString().slice(0, 10)}.xlsx`; a.click(); URL.revokeObjectURL(url);
    } catch (e: any) { setNote(e.message || 'Error'); } finally { setBusy(false); }
  };

  return (
    <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
      {note && <span className="mono" style={{ fontSize: 11, color: 'var(--red-ink, #d9342b)' }}>{note}</span>}
      <button className="btn btn-ghost" style={{ padding: '5px 12px', fontSize: 12.5 }} disabled={busy} onClick={run}>{busy ? '…' : `⬇ ${t('Exportar Excel', 'Export Excel')}`}</button>
    </span>
  );
}

function Drivers({ role }: { role?: string }) {
  const { t } = useI18n();
  const [rows, setRows] = useState<any[]>([]);
  const [sel, setSel] = useState<any>(null);
  const [groups, setGroups] = useState<any[]>([]);
  const [groupFilter, setGroupFilter] = useState('all');
  const [activity, setActivity] = useState<DriverActivity>('all');
  const loadDrivers = useCallback(() => { api.drivers().then(setRows).catch(() => {}); }, []);
  useEffect(() => { loadDrivers(); api.driverGroups().then(setGroups).catch(() => {}); }, [loadDrivers]);

  // driverId -> groups it belongs to
  const groupsByDriver = useMemo(() => {
    const m: Record<string, any[]> = {};
    for (const g of groups) for (const id of g.driverIds || []) (m[id] = m[id] || []).push(g);
    return m;
  }, [groups]);
  const activeGroup = groups.find((g) => g.id === groupFilter);
  const inGroup = groupFilter === 'all' ? rows : rows.filter((d) => (activeGroup?.driverIds || []).includes(d.id));
  const shown = byActivity(inGroup, activity);

  return (
    <div style={{ display: 'flex', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <div className="card" style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', borderBottom: '1px solid var(--line)', flexWrap: 'wrap' }}>
          <span className="eyebrow">{t('Filtrar por grupo', 'Filter by group')}</span>
          <select className="input" style={{ width: 200 }} value={groupFilter} onChange={(e) => setGroupFilter(e.target.value)}>
            <option value="all">{t('Todos', 'All')} ({rows.length})</option>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.count})</option>)}
          </select>
          <span className="eyebrow">{t('Actividad', 'Activity')}</span>
          <ActivitySelect value={activity} onChange={setActivity} rows={inGroup} style={{ width: 260 }} />
          <span className="mono" style={{ fontSize: 11, color: 'var(--ink-500)', marginLeft: 'auto' }}>{shown.length} {t('mostrados', 'shown')}</span>
          <DriverProfileExport role={role} groupId={groupFilter === 'all' ? undefined : groupFilter} activity={activity === 'all' ? undefined : activity} />
        </div>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
          <thead>
            <tr style={{ textAlign: 'left', color: 'var(--ink-500)', background: 'var(--surface-2)' }}>
              <th style={{ padding: '10px 16px' }}>{t('Conductor', 'Driver')}</th>
              <th style={{ padding: '10px 16px' }}>{t('Vehículo', 'Vehicle')}</th>
              <th style={{ padding: '10px 16px' }}>{t('Nivel', 'Tier')}</th>
              <th style={{ padding: '10px 16px' }}>{t('Puntaje', 'Score')}</th>
              <th style={{ padding: '10px 16px' }}>{t('Rating', 'Rating')}</th>
              <th style={{ padding: '10px 16px' }}>{t('Elegible', 'Eligible')}</th>
              <th style={{ padding: '10px 16px' }}>{t('Estado', 'Status')}</th>
              <th style={{ padding: '10px 16px' }}>{t('Última entrega', 'Last delivery')}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((d) => (
              <tr key={d.id} onClick={() => setSel(d)}
                style={{ borderTop: '1px solid var(--line)', cursor: 'pointer',
                  background: sel?.id === d.id ? 'var(--brand-tint)' : undefined }}>
                <td style={{ padding: '12px 16px', fontWeight: 600 }}>{d.name}
                  <div className="mono" style={{ fontSize: 11, color: 'var(--ink-500)', fontWeight: 400 }}>{d.plate}{d.phone ? ` · ${d.phone}` : ''}</div>
                  {(d.blocked || d.accessDisabled) && (
                    <span className="badge badge-red" style={{ fontSize: 10, marginTop: 3 }}>{d.blocked ? `⛔ ${t('Bloqueado', 'Blocked')}` : `🔒 ${t('Sin acceso', 'Access disabled')}`}</span>
                  )}
                  {(groupsByDriver[d.id] || []).length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 3 }}>
                      {(groupsByDriver[d.id] || []).map((g: any) => <span key={g.id} className="badge badge-blue" style={{ fontSize: 10 }}>{g.name}</span>)}
                    </div>
                  )}
                </td>
                <td style={{ padding: '12px 16px' }}>{d.vehicle}</td>
                <td style={{ padding: '12px 16px' }}><span className={`badge ${tierBadge[d.tier] || 'badge-gray'}`}>{d.tier}</span></td>
                <td style={{ padding: '12px 16px' }} className="mono">{Math.round(d.score)}</td>
                <td style={{ padding: '12px 16px' }} className="mono">{d.avgRating ? `★ ${Number(d.avgRating).toFixed(1)}` : '—'}</td>
                <td style={{ padding: '12px 16px' }}><span className={`badge ${d.eligible ? 'badge-brand' : 'badge-red'}`}>{d.eligible ? t('Sí', 'Yes') : 'No'}</span></td>
                <td style={{ padding: '12px 16px' }}><span className={`badge ${statusBadge[d.status] || 'badge-gray'}`}>{d.status}</span></td>
                <td style={{ padding: '12px 16px' }}>
                  <span className={`badge ${activityBadge[d.activity] || 'badge-gray'}`}>{activityShort(t, d.activity)}</span>
                  {d.lastDeliveryDate && <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-500)', marginTop: 2 }}>{d.lastDeliveryDate}</div>}
                </td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={8} style={{ padding: 16, color: 'var(--ink-500)', fontSize: 13 }}>{t('Ningún conductor coincide con el filtro.', 'No drivers match this filter.')}</td></tr>}
          </tbody>
        </table>
      </div>
      {sel && (
        <DriverStatsPanel driverId={sel.id} name={sel.name}
          sub={[sel.plate, sel.vehicle, sel.tier].filter(Boolean).join(' · ')}
          role={role} onClose={() => setSel(null)} onSaved={loadDrivers} />
      )}
    </div>
  );
}

// ── root ────────────────────────────────────────────────────────
export function App() {
  const [lang, setLang] = useState<Lang>('en');
  const [me, setMe] = useState<any>(null);
  const [ready, setReady] = useState(false);

  const i18n = useMemo(() => ({ lang, setLang, t: (es: string, en: string) => (lang === 'es' ? es : en) }), [lang]);

  const loadMe = () => api.me().then(setMe).catch(() => setMe(null)).finally(() => setReady(true));
  useEffect(() => { if (auth.access) loadMe(); else setReady(true); }, []);

  const logout = () => { auth.clear(); setMe(null); };

  // staff invite acceptance link: /ops?invite=<token> ; password reset: /ops?reset=<token>
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const inviteToken = params.get('invite');
  const resetToken = params.get('reset');

  return (
    <I18nCtx.Provider value={i18n}>
      {inviteToken
        ? <AcceptInvite token={inviteToken} />
        : resetToken
        ? <ResetPassword token={resetToken} />
        : !ready ? null : me ? <Shell me={me} onLogout={logout} /> : <Login onDone={loadMe} />}
    </I18nCtx.Provider>
  );
}

// Public password-reset page (from a WhatsApp link: /ops?reset=<token>).
function ResetPassword({ token }: { token: string }) {
  const { t } = useI18n();
  const [info, setInfo] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  useEffect(() => { api.getReset(token).then(setInfo).catch((e) => setErr(e.message)); }, [token]);
  const submit = async () => {
    if (password.length < 6) { setErr(t('La contraseña debe tener 6+ caracteres.', 'Password must be 6+ characters.')); return; }
    setBusy(true); setErr(null);
    try { await api.resetPassword(token, password); setDone(true); } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: 'var(--paper)', padding: 16 }}>
      <div className="card" style={{ width: 400, maxWidth: '100%', padding: 26 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
          <div style={{ width: 28, height: 28, borderRadius: 8, background: 'var(--brand)' }} />
          <span className="display" style={{ fontSize: 17, fontWeight: 600 }}>PasarEx<span style={{ color: 'var(--brand)' }}>LM</span></span>
        </div>
        {done ? (<>
          <h1 className="display" style={{ fontSize: 22, margin: '0 0 8px' }}>{t('Contraseña actualizada', 'Password updated')}</h1>
          <p style={{ fontSize: 14, color: 'var(--ink-600)' }}>{t('Ya puedes iniciar sesión con tu nueva contraseña.', 'You can now sign in with your new password.')}</p>
          <a className="btn btn-primary btn-block" style={{ marginTop: 16, textDecoration: 'none' }} href="/ops">{t('Ir a Operaciones', 'Go to Ops')}</a>
        </>) : err && !info ? (
          <div className="badge badge-red" style={{ whiteSpace: 'normal', height: 'auto', padding: 10 }}>{err}</div>
        ) : !info ? <div style={{ color: 'var(--ink-500)' }}>…</div> : (<>
          <h1 className="display" style={{ fontSize: 22, margin: '0 0 4px' }}>{t('Nueva contraseña', 'New password')}</h1>
          <div style={{ fontSize: 13, color: 'var(--ink-500)', marginBottom: 14 }}>{info.name}</div>
          <label className="field-label">{t('Contraseña', 'Password')}</label>
          <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          {err && <div className="badge badge-red" style={{ marginTop: 10, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{err}</div>}
          <button className="btn btn-primary btn-block" style={{ marginTop: 16 }} disabled={busy} onClick={submit}>{busy ? '…' : t('Actualizar contraseña', 'Update password')}</button>
        </>)}
      </div>
    </div>
  );
}

// Public page an invited staff member opens to complete their account.
function AcceptInvite({ token }: { token: string }) {
  const { t } = useI18n();
  const [info, setInfo] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [f, setF] = useState({ firstName: '', lastName: '', email: '', password: '' });
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ opsUrl: string } | null>(null);

  useEffect(() => { api.getInvite(token).then(setInfo).catch((e) => setErr(e.message)); }, [token]);
  const roleLabel = (r: string) => ({ admin: t('Administrador', 'Administrator'), dispatcher: t('Despachador', 'Dispatcher'), security_officer: t('Oficial de seguridad', 'Security officer') } as any)[r] || r;

  const submit = async () => {
    if (!f.firstName.trim() || !f.lastName.trim() || f.password.length < 6) { setErr(t('Completa nombre, apellido y una contraseña de 6+ caracteres.', 'Enter first name, last name and a 6+ character password.')); return; }
    setBusy(true); setErr(null);
    try { const r = await api.acceptInvite(token, f); setDone({ opsUrl: r.opsUrl || `${location.origin}/ops` }); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: 'var(--paper)', padding: 16 }}>
      <div className="card" style={{ width: 420, maxWidth: '100%', padding: 26 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
          <div style={{ width: 28, height: 28, borderRadius: 8, background: 'var(--brand)' }} />
          <span className="display" style={{ fontSize: 17, fontWeight: 600 }}>PasarEx<span style={{ color: 'var(--brand)' }}>LM</span></span>
        </div>
        {done ? (<>
          <h1 className="display" style={{ fontSize: 22, margin: '0 0 8px' }}>{t('¡Cuenta creada!', 'Account created!')}</h1>
          <p style={{ fontSize: 14, color: 'var(--ink-600)', lineHeight: 1.5 }}>{t('Ya puedes iniciar sesión con tu número y contraseña.', 'You can now sign in with your number and password.')}</p>
          <a className="btn btn-primary btn-block" style={{ marginTop: 16, textDecoration: 'none' }} href={done.opsUrl}>{t('Ir a Operaciones', 'Go to Ops')}</a>
        </>) : !info && !err ? <div style={{ color: 'var(--ink-500)' }}>…</div> : err && !info ? (
          <div className="badge badge-red" style={{ whiteSpace: 'normal', height: 'auto', padding: 10 }}>{err}</div>
        ) : (<>
          <span className="eyebrow">{t('Invitación de equipo', 'Team invite')}</span>
          <h1 className="display" style={{ fontSize: 22, margin: '4px 0 4px' }}>{t('Completa tu cuenta', 'Complete your account')}</h1>
          <div style={{ fontSize: 13, color: 'var(--ink-500)', marginBottom: 14 }}>
            {roleLabel(info.role)}{info.phone ? ` · ${info.phone}` : ''}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div><label className="field-label">{t('Nombre', 'First name')}</label><input className="input" value={f.firstName} onChange={(e) => setF({ ...f, firstName: e.target.value })} /></div>
            <div><label className="field-label">{t('Apellido', 'Last name')}</label><input className="input" value={f.lastName} onChange={(e) => setF({ ...f, lastName: e.target.value })} /></div>
          </div>
          <label className="field-label" style={{ marginTop: 10 }}>{t('Correo', 'Email')}</label>
          <input className="input" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} placeholder="you@company.com" />
          <label className="field-label" style={{ marginTop: 10 }}>{t('Contraseña', 'Password')}</label>
          <input className="input" type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
          {err && <div className="badge badge-red" style={{ marginTop: 10, whiteSpace: 'normal', height: 'auto', padding: 8 }}>{err}</div>}
          <button className="btn btn-primary btn-block" style={{ marginTop: 16 }} disabled={busy} onClick={submit}>{busy ? '…' : t('Crear cuenta', 'Create account')}</button>
        </>)}
      </div>
    </div>
  );
}
