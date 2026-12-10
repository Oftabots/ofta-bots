import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Dueño de las plantillas "originales" (las que hoy leen Notas y Notas de Dictado).
const PROPIETARIO_BASE = 'NICOLAS PINZON VELASCO';
const TIPO_DEFECTO = 'cierre_nota';
const CACHE_MS = 5 * 60 * 1000; // 5 minutos

const cache = {}; // { clave: { datos, hora } }

function normalizarNombre(nombre) {
  return nombre.trim().toUpperCase().split(/\s+/).sort().join(' ');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');

  const tipo = (req.query.tipo || TIPO_DEFECTO).toString();
  const nombre = req.query.nombre ? req.query.nombre.toString() : '';

  // Sin ?nombre= -> mismo comportamiento de siempre (plantillas de Nico).
  // Con ?nombre=  -> plantillas propias de ese usuario.
  const propietario = nombre ? normalizarNombre(nombre) : PROPIETARIO_BASE;
  const clave = propietario + '|' + tipo;

  try {
    const ahora = Date.now();
    const c = cache[clave];
    if (c && (ahora - c.hora) < CACHE_MS) {
      return res.status(200).json(c.datos);
    }

    const { data, error } = await supabase
      .schema('oftabots')
      .from('plantillas')
      .select('nombre, texto')
      .eq('tipo', tipo)
      .eq('activo', true)
      .or('propietario.eq.' + JSON.stringify(propietario) + ',propietario.is.null')
      .order('orden', { ascending: true })
      .order('id', { ascending: true });

    if (error) throw error;

    // Mismo formato que devolvía la hoja de Google: [{ Nombre, Texto }]
    const datos = (data || []).map(f => ({ Nombre: f.nombre, Texto: f.texto }));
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
