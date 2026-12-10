import { manejar } from './formulacion.js';

// Parametrizados en Dinámica. Reutiliza la lógica de formulacion.js.
export default async function handler(req, res) {
  return manejar('param', req, res);
}
