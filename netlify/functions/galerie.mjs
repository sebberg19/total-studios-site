// Banque d'images privée (voir ../lib/galerie.mjs). Toutes les routes sont sous /api/galerie/.
import { handle } from '../lib/galerie.mjs';

export default async (req, context) => {
  try { return await handle(req, context); }
  catch (e) {
    console.error('galerie:', e && e.stack || e);
    return new Response(JSON.stringify({ error: 'Erreur du serveur' }), { status: 500, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }
};
export const config = { path: '/api/galerie/*' };
