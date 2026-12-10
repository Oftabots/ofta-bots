import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Dueño de las plantillas "originales" (las que hoy leen Notas y Notas de Dictado).
const PROPIETARIO_BASE = 'NICOLAS PINZON VELASCO';
const TIPO_DEFECTO = 'cierre_nota';
const CACHE_MS = 5 * 60 * 1000; // 5 minutos

// Qué licencia se exige para guardar/borrar según el tipo de plantilla.
const BOT_POR_TIPO = { cierre_nota: 'notas', descripcion_qx: 'notasqx' };

const MAX_NOMBRE = 120;
const MAX_TEXTO = 6000;
const MAX_POR_USUARIO = 200;

const cache = {}; // { clave: { datos, hora } }

function normalizarNombre(nombre) {
  return nombre.trim().toUpperCase().split(/\s+/).sort().join(' ');
}

function limpiarCache(propietario) {
  Object.keys(cache).forEach(k => {
    if (k.startsWith(propietario + '|')) delete cache[k];
  });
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
  return null; // todo bien
}

async function listar(req, res) {
  const tipo = (req.query.tipo || TIPO_DEFECTO).toString();
  const nombre = req.query.nombre ? req.query.nombre.toString() : '';
  const detalle = req.query.detalle === '1';

  // Sin ?nombre= -> mismo comportamiento de siempre (plantillas de Nico).
  // Con ?nombre=  -> plantillas propias de ese usuario.
  const propietario = nombre ? normalizarNombre(nombre) : PROPIETARIO_BASE;
  const clave = propietario + '|' + tipo + '|' + (detalle ? 'd' : 's');

  try {
    const ahora = Date.now();
    const c = cache[clave];
    if (c && (ahora - c.hora) < CACHE_MS) {
      return res.status(200).json(c.datos);
    }

    const { data, error } = await supabase
      .schema('oftabots')
      .from('plantillas')
      .select('id, propietario, nombre, texto')
      .eq('tipo', tipo)
      .eq('activo', true)
      .or('propietario.eq.' + JSON.stringify(propietario) + ',propietario.is.null')
      .order('orden', { ascending: true })
      .order('id', { ascending: true });

    if (error) throw error;

    // Formato de siempre: [{ Nombre, Texto }]. Con ?detalle=1 se agregan Id y Propio.
    const datos = (data || []).map(f => {
      const o = { Nombre: f.nombre, Texto: f.texto };
      if (detalle) {
        o.Id = f.id;
        o.Propio = f.propietario === propietario;
      }
      return o;
    });
    cache[clave] = { datos, hora: ahora };
    return res.status(200).json(datos);

  } catch (error) {
    console.error(error);
    // Si Supabase falla pero hay copia guardada, se sigue sirviendo.
    if (cache[clave]) {
      return res.status(200).json(cache[clave].datos);
    }
    return res.status(500).json({ error: 'Error del servidor' });
  }
}

async function escribir(req, res) {
  const b = req.body || {};
  const accion = String(b.accion || '');
  const tipo = String(b.tipo || '');
  const bot = BOT_POR_TIPO[tipo];

  if (!bot || !b.nombre) {
    return res.status(400).json({ ok: false, mensaje: 'Faltan parámetros' });
  }

  try {
    const propietario = normalizarNombre(String(b.nombre));

    const problema = await licenciaValida(propietario, bot);
    if (problema) {
      return res.status(403).json({ ok: false, mensaje: problema });
    }

    if (accion === 'guardar') {
      let nombrePl = String(b.plantilla || '').trim();
      const texto = String(b.texto || '').trim();
      if (tipo === 'descripcion_qx') nombrePl = nombrePl.toUpperCase();
      if (!nombrePl || !texto) {
        return res.status(400).json({ ok: false, mensaje: 'Falta el nombre o el texto' });
      }
      if (nombrePl.length > MAX_NOMBRE || texto.length > MAX_TEXTO) {
        return res.status(400).json({ ok: false, mensaje: 'Nombre o texto demasiado largo' });
      }

      const { data: propias, error: e1 } = await supabase
        .schema('oftabots')
        .from('plantillas')
        .select('id, nombre, orden')
        .eq('propietario', propietario)
        .eq('tipo', tipo)
        .eq('activo', true);
      if (e1) throw e1;

      // Edición por id (permite renombrar y reemplazar el texto de una plantilla propia).
      const idEditar = parseInt(b.id, 10) || null;
      if (idEditar) {
        const choque = (propias || []).find(p => p.nombre === nombrePl && p.id !== idEditar);
        if (choque) {
          return res.status(400).json({ ok: false, mensaje: 'Ya tienes una plantilla con ese nombre' });
        }
        const { data: act, error: eu } = await supabase
          .schema('oftabots')
          .from('plantillas')
          .update({ nombre: nombrePl, texto, updated_at: new Date().toISOString() })
          .eq('id', idEditar)
          .eq('propietario', propietario)
          .eq('tipo', tipo)
          .eq('activo', true)
          .select('id');
        if (eu) throw eu;
        if (!act || act.length === 0) {
          return res.status(404).json({ ok: false, mensaje: 'No encontrada entre tus plantillas' });
        }
        limpiarCache(propietario);
        return res.status(200).json({ ok: true });
      }

      const existente = (propias || []).find(p => p.nombre === nombrePl);
      if (existente) {
        const { error } = await supabase
          .schema('oftabots')
          .from('plantillas')
          .update({ texto, updated_at: new Date().toISOString() })
          .eq('id', existente.id)
          .eq('propietario', propietario);
        if (error) throw error;
      } else {
        if ((propias || []).length >= MAX_POR_USUARIO) {
          return res.status(400).json({ ok: false, mensaje: 'Llegaste al máximo de plantillas' });
        }
        const orden = (propias || []).reduce((m, p) => Math.max(m, p.orden || 0), 0) + 1;
        const { error } = await supabase
          .schema('oftabots')
          .from('plantillas')
          .insert({ propietario, tipo, nombre: nombrePl, texto, orden });
        if (error) throw error;
      }

      limpiarCache(propietario);
      return res.status(200).json({ ok: true });
    }

    if (accion === 'borrar') {
      const id = parseInt(b.id, 10);
      if (!id) return res.status(400).json({ ok: false, mensaje: 'Falta el id' });

      // Solo se puede borrar lo propio (se filtra por propietario).
      const { data, error } = await supabase
        .schema('oftabots')
        .from('plantillas')
        .update({ activo: false, updated_at: new Date().toISOString() })
        .eq('id', id)
        .eq('propietario', propietario)
        .eq('tipo', tipo)
        .select('id');
      if (error) throw error;
      if (!data || data.length === 0) {
        return res.status(404).json({ ok: false, mensaje: 'No encontrada entre tus plantillas' });
      }

      limpiarCache(propietario);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ ok: false, mensaje: 'Acción no válida' });

  } catch (error) {
    console.error(error);
    return res.status(500).json({ ok: false, mensaje: 'Error del servidor' });
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'POST') return escribir(req, res);
  return listar(req, res);
}
