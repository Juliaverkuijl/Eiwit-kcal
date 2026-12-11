// Cloudflare Pages Function. The Scavio key lives in the project secret.
export async function onRequestPost({request, env}) {
  const json = (data, status = 200) => Response.json(data, {
    status, headers: {'Cache-Control': 'no-store'}
  });
  const origin = new URL(request.url).origin;
  if (request.headers.get('Origin') !== origin) return json({error: 'Ongeldige herkomst.'}, 403);
  const authorization = request.headers.get('Authorization');
  const token = (authorization || '').replace(/^Bearer\s+/i, '');
  if (!/^[a-f0-9]{64}$/.test(token)) return json({error: 'Koppel eerst dit toestel.'}, 401);
  const apiKey = String(env.SCAVIO_API_KEY || '').trim();
  if (!apiKey) return json({error: 'SCAVIO_API_KEY ontbreekt in Cloudflare.'}, 503);
  if (!/^sk_[A-Za-z0-9_-]+$/.test(apiKey)) {
    return json({error: 'SCAVIO_API_KEY lijkt onvolledig of bevat ongeldige tekens. Gebruik de volledige sleutel.'}, 503);
  }

  let body;
  try { body = await request.json(); } catch { return json({error: 'Ongeldige aanvraag.'}, 400); }
  const {store, action, query, id} = body ?? {};
  if (!['albertheijn', 'jumbo'].includes(store)) return json({error: 'Kies AH of Jumbo.'}, 400);
  let input;
  if (action === 'search' && typeof query === 'string' && query.trim().length >= 2 && query.length <= 120) {
    input = {query: query.trim()};
  } else if (action === 'product' && typeof id === 'string' &&
    (store === 'albertheijn' ? /^wi\d+$/.test(id) : /^[A-Za-z0-9]{3,32}$/.test(id))) {
    input = store === 'albertheijn' ? {product_id: id} : {sku: id};
  } else {
    return json({error: 'Ongeldige zoekopdracht.'}, 400);
  }

  // Validate the device against the same D1 table and token hash used by diary.js.
  if (!env.DB || !env.DIARY_SECRET) {
    return json({error: 'De Cloudflare-dagboekdatabase of DIARY_SECRET ontbreekt.'}, 503);
  }
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.DIARY_SECRET + ':' + token));
    const hash = [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('');
    const device = await env.DB.prepare(
      'SELECT token_hash FROM diary_devices WHERE token_hash=? AND revoked=0 AND expires_at>?'
    ).bind(hash, new Date().toISOString()).first();
    if (!device) return json({error: 'Koppel dit toestel opnieuw.'}, 401);
  } catch {
    return json({error: 'De controle van de gekoppelde telefoon is mislukt (D1).'}, 503);
  }

  const base = 'https://api.scavio.dev';
  const headers = {Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', Accept: 'application/json'};
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 170000);
  let phase = 'verbinding';
  try {
    const response = await fetch(base + '/api/v1/' + store + '/' + action, {
      method: 'POST', redirect: 'manual', signal: controller.signal,
      headers, body: JSON.stringify(input)
    });
    if (!response.ok) {
      const message = response.status === 429 ? 'Scavio: aanvraaglimiet bereikt. Probeer later opnieuw.'
        : response.status === 401 ? 'Scavio accepteert de API-sleutel niet (401).'
        : response.status === 402 ? 'Scavio: onvoldoende credits (402).'
        : response.status === 403 ? 'Scavio geeft geen toegang tot deze API (403).'
        : 'Scavio antwoordde met HTTP ' + response.status + '.';
      return json({error: message}, 502);
    }
    phase = 'JSON-antwoord';
    const raw = await response.text();
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return json({error: 'Scavio antwoordde met HTTP ' + response.status + ', maar gaf geen geldig JSON-antwoord.'}, 502);
    }
    phase = 'productgegevens';
    const data = payload?.data;
    if (!data) return json({error: 'Scavio gaf geen productgegevens terug.'}, 502);
    if (action === 'search') {
      if (!Array.isArray(data.items)) return json({error: 'Ongeldig zoekresultaat.'}, 502);
      return json({items: data.items.map(item => ({
        id: String(store === 'albertheijn' ? item.product_id ?? '' : item.sku ?? ''),
        title: item.title, size: item.size, image: item.image
      })).filter(item => item.id && item.title)});
    }
    return json({product: {
      title: data.title, brand: data.brand, quantity: data.size, barcode: data.gtin13,
      url: data.url, image: data.image, nutrition: data.nutrition
    }});
  } catch (error) {
    if (controller.signal.aborted) return json({error: 'Scavio reageert niet op tijd.'}, 502);
    // Keep credentials and response content private. Report the error type and a
    // short sanitized message only to authenticated devices.
    const message = String(error?.message || error?.name || 'onbekende fout')
      .split(apiKey).join('[verborgen]')
      .replace(/sk_[a-z0-9_-]+/gi, '[verborgen]')
      .replace(/[\r\n]/g, ' ')
      .slice(0, 160);
    return json({error: 'Scavio-fout bij ' + phase + ': ' + message}, 502);
  } finally {
    clearTimeout(timeoutId);
  }
}
