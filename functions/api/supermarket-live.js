// Cloudflare Pages Function. The Scavio key lives in the project secret.
export async function onRequestPost({request, env}) {
  const json = (data, status = 200) => Response.json(data, {
    status, headers: {'Cache-Control': 'no-store'}
  });
  const origin = new URL(request.url).origin;
  if (request.headers.get('Origin') !== origin) return json({error: 'Ongeldige herkomst.'}, 403);
  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) return json({error: 'Koppel eerst dit toestel.'}, 401);
  if (!env.SCAVIO_API_KEY) return json({error: 'SCAVIO_API_KEY ontbreekt in Cloudflare.'}, 503);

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

  try {
    // Reuse the existing family device authentication.
    const auth = await fetch(origin + '/api/diary?after=0', {
      headers: {Authorization: authorization}, redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    const valid = auth.ok && auth.headers.get('Content-Type')?.includes('application/json');
    await auth.body?.cancel();
    if (!valid) return json({error: 'Koppel dit toestel opnieuw.'}, 401);

    const response = await fetch('https://api.scavio.dev/api/v1/' + store + '/' + action, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180000),
      headers: {Authorization: 'Bearer ' + env.SCAVIO_API_KEY, 'Content-Type': 'application/json'},
      body: JSON.stringify(input)
    });
    if (!response.ok) {
      const message = response.status === 429 ? 'Scavio: aanvraaglimiet bereikt. Probeer later opnieuw.'
        : response.status === 401 ? 'Scavio accepteert de API-sleutel niet.'
        : response.status === 402 ? 'Scavio: onvoldoende credits.'
        : 'De supermarktgegevens zijn tijdelijk niet beschikbaar.';
      return json({error: message}, 502);
    }
    const {data} = await response.json();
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
  } catch {
    return json({error: 'Het ophalen van supermarktgegevens is niet gelukt.'}, 502);
  }
}
