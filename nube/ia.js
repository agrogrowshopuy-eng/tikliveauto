// =============================================================
//  🤖 IA DE LOS ELITE (21-12-2026) — la charla de la mascota con la clave de DeepSeek DEL DUEÑO
//
//  - La clave NUNCA sale de este servidor: los programas mandan la charla acá y reciben solo la respuesta.
//  - Solo para cuentas Elite (se lee la ficha usuarios/<uid> de Firestore con el token del propio cliente, así
//    nadie puede hacerse pasar por otro) y con un TOPE de respuestas por día por cliente.
//  - El dueño cambia la clave y el tope desde admin.html (sección "🤖 IA de los Elite"), sin publicar versión.
//    Se guarda en <CARPETA>/ia-config.json (el volumen /data de Railway). Si no hay, usa la variable DEEPSEEK_API_KEY.
//  - Si DeepSeek dice "sin saldo" (402) o "clave mala" (401), se avisa a los programas para que le pidan al
//    cliente SU clave, y por 10 minutos no se vuelve a intentar (para no golpear a DeepSeek).
// =============================================================
const fs = require('fs');
const path = require('path');

module.exports = function montarIA(app, { ADMIN, CARPETA, FIREBASE_API_KEY, express }) {
  const LOOKUP = process.env.IA_LOOKUP_URL || `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`;
  const FIRESTORE = process.env.IA_FIRESTORE_URL || 'https://firestore.googleapis.com/v1/projects/tikliveauto/databases/(default)/documents';
  const DEEPSEEK = process.env.DEEPSEEK_URL || 'https://api.deepseek.com/chat/completions';
  // 🎤 21-12-2026: voces de Fish Audio de los Elite, con la clave de Fish del dueño (igual que DeepSeek)
  const FISH = (process.env.FISH_API || 'https://api.fish.audio').replace(/\/$/, '');
  const ARCH_CFG = path.join(CARPETA, 'ia-config.json'), ARCH_USO = path.join(CARPETA, 'ia-uso.json');
  const leer = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) || d; } catch { return d; } };
  const escribir = (f, o) => { try { fs.mkdirSync(CARPETA, { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); } catch (e) { console.log('⚠️ IA: no se pudo guardar', e.message); } };
  const cfg = { clave: '', tope: Number(process.env.IA_TOPE) || 60, modelo: process.env.IA_MODELO || 'deepseek-flash',
    fishClave: '', topeVoz: Number(process.env.IA_TOPE_VOZ) || 200, fishModelo: process.env.FISH_MODELO || 's3-pro-free', ...leer(ARCH_CFG, {}) };
  const claveFish = () => String(cfg.fishClave || process.env.FISH_API_KEY || '').trim();
  let fallaVoz = { tipo: '', hasta: 0 };
  const enCursoVoz = new Map();
  const guardarCfg = () => escribir(ARCH_CFG, { clave: cfg.clave, tope: cfg.tope, modelo: cfg.modelo, fishClave: cfg.fishClave, topeVoz: cfg.topeVoz, fishModelo: cfg.fishModelo });
  const clave = () => String(cfg.clave || process.env.DEEPSEEK_API_KEY || '').trim();
  const vista = (k) => (k ? '••••' + k.slice(-4) : '');
  // el día de Uruguay (UTC-3): el tope se renueva a la medianoche de allá
  const hoy = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  let uso = leer(ARCH_USO, { dia: hoy(), por: {} });
  const usoHoy = () => { if (uso.dia !== hoy()) uso = { dia: hoy(), por: {} }; return uso; };
  let tGuardar = null; const guardarUso = () => { clearTimeout(tGuardar); tGuardar = setTimeout(() => escribir(ARCH_USO, uso), 1500); };
  let falla = { tipo: '', hasta: 0, hora: 0 }; // sinSaldo / claveMala: pausa de 10 minutos
  const enCurso = new Map(); // uid → hora (uno por vez por cliente)

  // CORS: admin.html está en github.io; el programa llama desde la PC (sin navegador)
  app.use('/ia', (req, res, next) => {
    res.set('access-control-allow-origin', '*'); res.set('access-control-allow-headers', 'authorization, content-type'); res.set('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  }, express.json({ limit: '64kb' }));

  async function quienEs(req) {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return null;
    const r = await fetch(LOOKUP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken: token }), signal: AbortSignal.timeout(10000) }).catch(() => null);
    const u = r && r.ok ? (await r.json().catch(() => ({})))?.users?.[0] : null;
    if (!u?.localId) return null;
    const email = String(u.email || '').toLowerCase();
    return { uid: u.localId, email, token, esAdmin: email === ADMIN && u.emailVerified === true };
  }
  async function esElite(q) {
    if (q.esAdmin) return true;
    const r = await fetch(`${FIRESTORE}/usuarios/${encodeURIComponent(q.uid)}`, { headers: { Authorization: 'Bearer ' + q.token }, signal: AbortSignal.timeout(10000) }).catch(() => null);
    if (!r || !r.ok) return false;
    const f = (await r.json().catch(() => ({}))).fields || {};
    if (f.bloqueado?.booleanValue) return false;
    const pack = f.elitePack?.stringValue || '', tipo = f.eliteTipo?.stringValue || '';
    const hasta = Date.parse(f.eliteHasta?.timestampValue || '') || 0;
    return !!pack && (tipo === 'regalo' || hasta > Date.now());
  }
  async function deepseek(cuerpo, k) {
    const pedir = (b) => fetch(DEEPSEEK, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${k}` }, body: JSON.stringify(b), signal: AbortSignal.timeout(20000) });
    let r = await pedir(cuerpo);
    if (r.status === 400 && cuerpo.thinking) { const b = { ...cuerpo }; delete b.thinking; r = await pedir(b); }
    return r;
  }

  // 💬 la charla (la llama el programa del cliente Elite)
  app.post('/ia/charla', async (req, res) => {
    let q; try { q = await quienEs(req); } catch { q = null; }
    if (!q) return res.status(401).json({ ok: false, error: 'sesion' });
    if (!(await esElite(q).catch(() => false))) return res.status(403).json({ ok: false, error: 'noElite' });
    const k = clave();
    if (!k) return res.json({ ok: false, error: 'sinClave' });
    if (Date.now() < falla.hasta) return res.json({ ok: false, error: falla.tipo });
    const u = usoHoy(), mio = u.por[q.uid] || (u.por[q.uid] = { n: 0, email: q.email });
    const tope = Number(cfg.tope) || 60;
    if (!q.esAdmin && mio.n >= tope) return res.json({ ok: false, error: 'tope', usados: mio.n, tope });
    if (enCurso.has(q.uid) && Date.now() - enCurso.get(q.uid) < 20000) return res.status(429).json({ ok: false, error: 'ocupado' });
    // lo que se acepta: hasta 16 mensajes de texto, cortos
    const b = req.body || {};
    const mensajes = (Array.isArray(b.mensajes) ? b.mensajes : []).slice(-16)
      .filter((m) => m && ['system', 'user', 'assistant'].includes(m.role) && typeof m.content === 'string')
      .map((m) => ({ role: m.role, content: m.content.slice(0, 3000) }));
    if (!mensajes.length || mensajes[mensajes.length - 1].role !== 'user') return res.status(400).json({ ok: false, error: 'pedido' });
    const temperatura = Math.max(0, Math.min(1.5, Number(b.temperatura) || 1.1));
    enCurso.set(q.uid, Date.now());
    try {
      const r = await deepseek({ model: cfg.modelo, messages: mensajes, temperature: temperatura, max_tokens: 260, thinking: { type: 'disabled' } }, k); // 21-12: respuestas de 2 a 4 frases
      const j = await r.json().catch(() => ({}));
      if (r.status === 402 || r.status === 401 || r.status === 403) {
        falla = { tipo: r.status === 402 ? 'sinSaldo' : 'claveMala', hasta: Date.now() + 10 * 60e3, hora: Date.now() };
        console.log(`🤖 IA Elite: DeepSeek respondió ${r.status} → ${falla.tipo} (pausa de 10 min)`);
        return res.json({ ok: false, error: falla.tipo });
      }
      if (!r.ok) return res.json({ ok: false, error: 'caido' });
      const texto = String(j.choices?.[0]?.message?.content || '').trim();
      if (!texto) return res.json({ ok: false, error: 'caido' });
      if (falla.tipo) falla = { tipo: '', hasta: 0, hora: 0 };
      mio.n++; mio.email = q.email; mio.ultima = Date.now(); guardarUso();
      res.json({ ok: true, texto, usados: mio.n, tope });
    } catch { res.json({ ok: false, error: 'caido' }); }
    finally { enCurso.delete(q.uid); }
  });

  // 🎤 la voz (la llama el programa del cliente Elite): devuelve el mp3, o un JSON con el error
  app.post('/ia/voz', async (req, res) => {
    let q; try { q = await quienEs(req); } catch { q = null; }
    if (!q) return res.status(401).json({ ok: false, error: 'sesion' });
    if (!(await esElite(q).catch(() => false))) return res.status(403).json({ ok: false, error: 'noElite' });
    const k = claveFish();
    if (!k) return res.json({ ok: false, error: 'sinClave' });
    if (Date.now() < fallaVoz.hasta) return res.json({ ok: false, error: fallaVoz.tipo });
    const b = req.body || {}, vozId = String(b.vozId || ''), texto = String(b.texto || '').replace(/[\[\]{}<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!/^[a-f0-9]{32}$/i.test(vozId) || !texto) return res.status(400).json({ ok: false, error: 'pedido' });
    const u = usoHoy(), mio = u.por[q.uid] || (u.por[q.uid] = { n: 0, email: q.email });
    const tope = Number(cfg.topeVoz) || 200;
    if (!q.esAdmin && (mio.v || 0) >= tope) return res.json({ ok: false, error: 'tope', usados: mio.v, tope });
    if (enCursoVoz.has(q.uid) && Date.now() - enCursoVoz.get(q.uid) < 30000) return res.status(429).json({ ok: false, error: 'ocupado' });
    enCursoVoz.set(q.uid, Date.now());
    try {
      const r = await fetch(`${FISH}/v1/tts`, { method: 'POST', signal: AbortSignal.timeout(25000),
        headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json', model: cfg.fishModelo },
        body: JSON.stringify({ text: texto, reference_id: vozId, format: 'mp3', mp3_bitrate: 128, latency: 'balanced', normalize: false }) });
      if ([401, 402, 403].includes(r.status)) {
        fallaVoz = { tipo: r.status === 402 ? 'sinSaldo' : 'claveMala', hasta: Date.now() + 10 * 60e3 };
        console.log(`🎤 Voz Elite: Fish respondió ${r.status} → ${fallaVoz.tipo} (pausa de 10 min)`);
        return res.json({ ok: false, error: fallaVoz.tipo });
      }
      if (!r.ok) return res.json({ ok: false, error: 'caido' });
      const audio = Buffer.from(await r.arrayBuffer());
      if (audio.length < 1000) return res.json({ ok: false, error: 'caido' });
      mio.v = (mio.v || 0) + 1; mio.email = q.email; mio.ultima = Date.now(); guardarUso();
      res.set({ 'Content-Type': 'audio/mpeg', 'X-Usados': String(mio.v), 'X-Tope': String(tope), 'Access-Control-Expose-Headers': 'X-Usados, X-Tope' }).end(audio);
    } catch { res.json({ ok: false, error: 'caido' }); }
    finally { enCursoVoz.delete(q.uid); }
  });

  // 🔧 el dueño (admin.html): ver y cambiar la clave y el tope. La clave nunca se devuelve entera.
  const estadoAdmin = () => {
    const u = usoHoy(), lista = Object.entries(u.por).map(([uid, x]) => ({ uid, email: x.email, n: x.n || 0, v: x.v || 0, ultima: x.ultima || 0 })).sort((a, b) => (b.n + b.v) - (a.n + a.v));
    return { ok: true, tieneClave: !!clave(), claveVista: vista(clave()), origen: cfg.clave ? 'admin' : clave() ? 'variable' : '', tope: Number(cfg.tope) || 60, modelo: cfg.modelo,
      falla: Date.now() < falla.hasta ? falla.tipo : '', dia: u.dia, hoy: lista, total: lista.reduce((s, x) => s + x.n, 0),
      fish: { tieneClave: !!claveFish(), claveVista: vista(claveFish()), topeVoz: Number(cfg.topeVoz) || 200, falla: Date.now() < fallaVoz.hasta ? fallaVoz.tipo : '', total: lista.reduce((s, x) => s + x.v, 0) } };
  };
  app.get('/ia/admin', async (req, res) => {
    const q = await quienEs(req).catch(() => null);
    if (!q || !q.esAdmin) return res.status(403).json({ ok: false, error: 'soloAdmin' });
    res.json(estadoAdmin());
  });
  app.post('/ia/admin', async (req, res) => {
    const q = await quienEs(req).catch(() => null);
    if (!q || !q.esAdmin) return res.status(403).json({ ok: false, error: 'soloAdmin' });
    const b = req.body || {};
    if (b.reintentar) { falla = { tipo: '', hasta: 0, hora: 0 }; fallaVoz = { tipo: '', hasta: 0 }; }
    if (b.topeVoz !== undefined) { const n = Math.round(Number(b.topeVoz)); if (n >= 1 && n <= 10000) cfg.topeVoz = n; }
    if (typeof b.fishClave === 'string') {
      const nueva = b.fishClave.trim();
      if (nueva) {
        const r = await fetch(`${FISH}/wallet/self/api-credit`, { headers: { Authorization: `Bearer ${nueva}` }, signal: AbortSignal.timeout(15000) }).catch(() => null);
        if (!r) return res.json({ ...estadoAdmin(), ok: false, error: 'noResponde', de: 'fish' });
        if (r.status === 401 || r.status === 403) return res.json({ ...estadoAdmin(), ok: false, error: 'claveMala', de: 'fish' });
      }
      cfg.fishClave = nueva; fallaVoz = { tipo: '', hasta: 0 };
      console.log('🎤 Voz Elite: el dueño ' + (nueva ? 'cambió la clave de Fish (' + vista(nueva) + ')' : 'borró la clave de Fish'));
    } // "ya cargué saldo": se vuelve a probar enseguida
    if (b.tope !== undefined) { const n = Math.round(Number(b.tope)); if (n >= 1 && n <= 5000) cfg.tope = n; }
    if (typeof b.clave === 'string') {
      const nueva = b.clave.trim();
      if (nueva) {
        // se prueba ANTES de guardarla: una pregunta mínima
        const r = await deepseek({ model: cfg.modelo, messages: [{ role: 'user', content: 'Responde solo: ok' }], max_tokens: 3, thinking: { type: 'disabled' } }, nueva).catch(() => null);
        if (!r) return res.json({ ...estadoAdmin(), ok: false, error: 'noResponde' });
        if (r.status === 401 || r.status === 403) return res.json({ ...estadoAdmin(), ok: false, error: 'claveMala' });
        if (r.status === 402) return res.json({ ...estadoAdmin(), ok: false, error: 'sinSaldo' });
      }
      cfg.clave = nueva; falla = { tipo: '', hasta: 0, hora: 0 };
      console.log('🤖 IA Elite: el dueño ' + (nueva ? 'cambió la clave (' + vista(nueva) + ')' : 'borró la clave'));
    }
    guardarCfg();
    res.json(estadoAdmin());
  });
};
