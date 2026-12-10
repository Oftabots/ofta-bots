import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Dueño del catálogo "original" (lo que lee sin parámetros el bot de siempre).
const PROPIETARIO_BASE = 'NICOLAS PINZON VELASCO';
const CACHE_MS = 5 * 60 * 1000;
const MAX_POR_USUARIO = 400;

// Dos catálogos: libre = no parametrizados (llevan firma), param = parametrizados en Dinámica.
const TABLAS = {
  libre: {
    tabla: 'formula_medica',
    campos: ['nombre', 'principio_activo', 'presentacion', 'dosificacion'],
    largos: { nombre: 200, principio_activo: 200, presentacion: 200, dosificacion: 3000 }
  },
  param: {
    tabla: 'formula_dinamica',
    campos: ['nombre', 'codigo', 'via', 'indicacion', 'dosis', 'frecuencia', 'duracion', 'cantidad'],
    largos: { nombre: 200, codigo: 60, via: 100, indicacion: 3000, dosis: 30, frecuencia: 30, duracion: 30, cantidad: 30 }
  }
};

const cache = {};

function normalizarNombre(nombre) {
  return nombre.trim().toUpperCase().split(/\s+/).sort().join(' ');
}

// Misma regla que api/licencia.js
async function licenciaValida(propietario, bot) {
  const { data: u, error } = await supabase
    .schema('oftabots')
    .from('licencias')
    .select('activo, vencimiento, bots')
    .eq('nombre_normalizado', propietario)
    .maybeSingle();
  if (error) throw error;
  if (!u) return 'Usuario no encontrado';
  if (!u.activo) return 'Licencia inactiva';
  if (new Date() > new Date(u.vencimiento)) return 'Licencia vencida';
  const bots = (u.bots || '').split(',').map(b => b.trim().toLowerCase());
  if (!bots.includes(bot)) return 'Bot no incluido en tu licencia';
  return null;
}

// Formato de salida de siempre (libre usa camelCase en principioActivo).
function darFormato(tipo, f, propietario, detalle) {
  const o = {};
  TABLAS[tipo].campos.forEach(c => { o[c] = f[c] == null ? '' : f[c]; });
  if (tipo === 'libre') {
    o.principioActivo = o.principio_activo; // el bot de siempre usa este nombre; el administrador usa principio_activo
  }
  if (detalle) {
    o.id = f.id;
    o.propio = f.propietario === propietario;
  }
  return o;
}

async function listar(tipo, req, res) {
  const cfg = TABLAS[tipo];
  const nombre = req.query.nombre ? req.query.nombre.toString() : '';
  const detalle = req.query.detalle === '1';

  // Sin ?nombre= -> comportamiento de siempre (catálogo de Nico, con caché).
  // Con ?nombre=  -> solo el catálogo propio de ese usuario (sin caché, para ver los cambios al instante).
  // Los parametrizados los administra Nico: todos los usuarios ven su catálogo.
  const propietario = (nombre && tipo !== 'param') ? normalizarNombre(nombre) : PROPIETARIO_BASE;
  const solicitante = nombre ? normalizarNombre(nombre) : PROPIETARIO_BASE;
  const clave = tipo + '|' + propietario + '|' + (detalle ? 'd' : 's');

  try {
    if (!nombre || tipo === 'param') {
      const c = cache[clave];
      if (c && (Date.now() - c.hora) < CACHE_MS) return res.status(200).json(c.datos);
    }

    const { data, error } = await supabase
      .schema('oftabots')
      .from(cfg.tabla)
      .select('id, propietario, ' + cfg.campos.join(', '))
      .eq('activo', true)
      .or('propietario.eq.' + JSON.stringify(propietario) + ',propietario.is.null')
      .order('id', { ascending: true });
    if (error) throw error;

    const datos = (data || []).map(f => darFormato(tipo, f, solicitante, detalle));
    if (!nombre || tipo === 'param') cache[clave] = { datos, hora: Date.now() };
    return res.status(200).json(datos);

  } catch (error) {
    console.error(error);
    if (cache[clave]) return res.status(200).json(cache[clave].datos);
    return res.status(500).json({ error: 'Error del servidor' });
  }
}

function limpiarCache(tipo, propietario) {
  Object.keys(cache).forEach(k => {
    if (k.startsWith(tipo + '|' + propietario + '|')) delete cache[k];
  });
}

function validarDatos(tipo, datos) {
  const cfg = TABLAS[tipo];
  const limpio = {};
  for (const c of cfg.campos) {
    const v = String((datos && datos[c]) == null ? '' : datos[c]).trim();
    if (!v) return { error: 'Falta el campo: ' + c.replace('_', ' ') };
    if (v.length > cfg.largos[c]) return { error: 'Texto demasiado largo en: ' + c.replace('_', ' ') };
    limpio[c] = v;
  }
  return { limpio };
}

async function escribir(req, res) {
  const b = req.body || {};
  const accion = String(b.accion || '');
  const tipo = String(b.tipo || '');
  const cfg = TABLAS[tipo];

  if (!cfg || !b.usuario) {
    return res.status(400).json({ ok: false, mensaje: 'Faltan parámetros' });
  }

  try {
    const propietario = normalizarNombre(String(b.usuario));

    if (tipo === 'param' && propietario !== PROPIETARIO_BASE) {
      return res.status(403).json({ ok: false, mensaje: 'Los medicamentos parametrizados los administra Nico. Escríbele si necesitas un cambio.' });
    }

    const problema = await licenciaValida(propietario, 'formulacion');
    if (problema) return res.status(403).json({ ok: false, mensaje: problema });

    if (accion === 'guardar') {
      const { limpio, error: errVal } = validarDatos(tipo, b.datos);
      if (errVal) return res.status(400).json({ ok: false, mensaje: errVal });

      const idEditar = parseInt(b.id, 10) || null;
      if (idEditar) {
        // Solo se edita lo propio (se filtra por propietario).
        const { data: act, error: eu } = await supabase
          .schema('oftabots')
          .from(cfg.tabla)
          .update(Object.assign({}, limpio, { updated_at: new Date().toISOString() }))
          .eq('id', idEditar)
          .eq('propietario', propietario)
          .eq('activo', true)
          .select('id');
        if (eu) throw eu;
        if (!act || act.length === 0) {
          return res.status(404).json({ ok: false, mensaje: 'No encontrado entre tus medicamentos' });
        }
        limpiarCache(tipo, propietario);
        return res.status(200).json({ ok: true });
      }

      const { count, error: ec } = await supabase
        .schema('oftabots')
        .from(cfg.tabla)
        .select('id', { count: 'exact', head: true })
        .eq('propietario', propietario)
        .eq('activo', true);
      if (ec) throw ec;
      if ((count || 0) >= MAX_POR_USUARIO) {
        return res.status(400).json({ ok: false, mensaje: 'Llegaste al máximo de medicamentos' });
      }

      const { data: nuevo, error: ei } = await supabase
        .schema('oftabots')
        .from(cfg.tabla)
        .insert(Object.assign({ propietario }, limpio))
        .select('id');
      if (ei) throw ei;
      limpiarCache(tipo, propietario);
      return res.status(200).json({ ok: true, id: nuevo && nuevo[0] ? nuevo[0].id : null });
    }

    if (accion === 'borrar') {
      const id = parseInt(b.id, 10);
      if (!id) return res.status(400).json({ ok: false, mensaje: 'Falta el id' });

      const { data, error } = await supabase
        .schema('oftabots')
        .from(cfg.tabla)
        .update({ activo: false, updated_at: new Date().toISOString() })
        .eq('id', id)
        .eq('propietario', propietario)
        .select('id');
      if (error) throw error;
      if (!data || data.length === 0) {
        return res.status(404).json({ ok: false, mensaje: 'No encontrado entre tus medicamentos' });
      }
      limpiarCache(tipo, propietario);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ ok: false, mensaje: 'Acción no válida' });

  } catch (error) {
    console.error(error);
    return res.status(500).json({ ok: false, mensaje: 'Error del servidor' });
  }
}

// Lo comparte api/formulaDinamica.js (parametrizados), para no crear otra función en Vercel.
export async function manejar(tipo, req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'POST') return escribir(req, res);
  return listar(tipo, req, res);
}

// Aquí: no parametrizados. El tipo para POST viene en el cuerpo (libre o param).
export default async function handler(req, res) {
  return manejar('libre', req, res);
}
