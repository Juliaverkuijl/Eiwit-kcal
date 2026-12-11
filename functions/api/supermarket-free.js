// Free, unofficial retailer catalogue adapters. No Scavio requests are made here.
const AH = 'https://api.ah.nl';
const JUMBO = 'https://mobileapi.jumbo.com/v17';
const AH_HEADERS = {
  Accept: 'application/json', 'Content-Type': 'application/json',
  'x-client-name': 'appie-ios', 'x-client-version': '9.28',
  'x-application': 'AHWEBSHOP', 'User-Agent': 'EiwitKcal/1.0'
};
const JUMBO_HEADERS = {Accept: 'application/json', 'User-Agent': 'EiwitKcal/1.0'};
const basisPattern = /\b100\s*(?:g(?:ram)?\b|ml\b|milliliter\b)/i;

async function getJson(url, options, source) {
  const r = await fetch(url, {...options, redirect: 'manual', signal: AbortSignal.timeout(12000)});
  if (!r.ok) throw Error(source + ' antwoordt met HTTP ' + r.status + '.');
  try { return await r.json(); } catch { throw Error(source + ' gaf geen geldig JSON-antwoord.'); }
}

async function ahHeaders() {
  const token = await getJson(AH + '/mobile-auth/v1/auth/token/anonymous', {
    method: 'POST', headers: AH_HEADERS, body: JSON.stringify({clientId:'appie-ios'})
  }, 'AH');
  if (typeof token.access_token !== 'string' && typeof token.accessToken !== 'string') {
    throw Error('AH gaf geen anoniem toegangstoken terug.');
  }
  return {...AH_HEADERS, Authorization: 'Bearer ' + (token.access_token || token.accessToken)};
}

function safeImage(value) {
  return typeof value === 'string' && /^https:\/\//i.test(value) ? value : undefined;
}

function barcode(product) {
  for (const item of [product.gtin13, product.gtin, product.ean, product.barcode, ...(Array.isArray(product.barcodes) ? product.barcodes : [])]) {
    const value = String(item ?? '');
    if (/^\d{8,14}$/.test(value)) return value;
  }
  return undefined;
}

function slug(title) {
  return String(title || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function decode(text) {
  return String(text).replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&micro;|&#181;/gi, 'µ').replace(/\s+/g, ' ').trim();
}

// Only accept a table with an explicit 100 g/ml column and recognizable
// nutrient rows. Never use a portion or a reference-intake percentage.
function htmlNutrition(html) {
  for (const match of html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const rows = [...match[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
      .map(row => [...row[1].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(cell => decode(cell[1])));
    const headerIndex = rows.findIndex(row => row.slice(1).some(value => basisPattern.test(value)));
    if (headerIndex < 0) continue;
    const headers = rows[headerIndex];
    const index = headers.findIndex(value => basisPattern.test(value));
    const nutrients = rows.slice(headerIndex + 1).filter(row => row[0] && row[index])
      .map(row => ({name: row[0], values: [row[index]]}));
    if (nutrients.some(row => /^eiwit/i.test(row.name)) && nutrients.some(row => /energie/i.test(row.name))) {
      return {columns: [headers[index]], rows: nutrients};
    }
  }
  return undefined;
}

function structuredNutrition(nutrition) {
  if (Array.isArray(nutrition?.columns) && Array.isArray(nutrition?.rows) &&
      nutrition.columns.some(column => basisPattern.test(String(column))) &&
      nutrition.rows.every(row => typeof row?.name === 'string' && Array.isArray(row.values))) {
    return nutrition;
  }
  return undefined;
}

async function publicPageNutrition(url) {
  if (!url) return undefined;
  try {
    const r = await fetch(url, {headers: {Accept: 'text/html', 'User-Agent': 'EiwitKcal/1.0'},
      redirect: 'manual', signal: AbortSignal.timeout(8000)});
    if (!r.ok || !r.headers.get('Content-Type')?.includes('text/html')) return undefined;
    return htmlNutrition(await r.text());
  } catch { return undefined; }
}

async function offNutrition(code) {
  if (!code) return undefined;
  try {
    const fields = 'code,nutriments,product_quantity_unit,nutrition_data_per';
    const response = await getJson('https://world.openfoodfacts.org/api/v2/product/' + code + '.json?fields=' + fields, {
      headers: {Accept: 'application/json','User-Agent': 'EiwitKcal/1.0'}
    }, 'Open Food Facts');
    const p = response.product;
    // OFF _100g fields may refer to volume for liquids. The explicit package
    // unit is required before assigning a basis. No fuzzy name matching.
    if (response.status !== 1 || String(p?.code || '') !== code || !p.nutriments) return undefined;
    const unit = String(p.product_quantity_unit || '').toLowerCase();
    if (!['g','kg','ml','l','cl','dl'].includes(unit)) return undefined;
    // Packaging units alone do not establish the nutrition reference basis.
    const base = 'Basis onbekend';
    const entries = [['Energie','energy-kcal','kcal'],['Eiwitten','proteins','g'],['Vetten','fat','g'],
      ['waarvan verzadigd','saturated-fat','g'],['Koolhydraten','carbohydrates','g'],
      ['waarvan suikers','sugars','g'],['Vezels','fiber','g'],['Zout','salt','g']];
    const rows = entries.flatMap(([name,key,unit]) => {
      const value=p.nutriments[key+'_100g'];
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? [{name,values:[value+' '+unit]}] : [];
    });
    return rows.length ? {columns:[base],rows,source:'Open Food Facts (exacte barcode)'} : undefined;
  } catch { return undefined; }
}

async function search(store, query) {
  if (store === 'albertheijn') {
    const headers = await ahHeaders();
    const response = await getJson(AH + '/mobile-services/product/search/v2?' + new URLSearchParams({
      query, page:'0', size:'30', sortOn:'RELEVANCE'
    }), {headers}, 'AH');
    if (!Array.isArray(response.products)) throw Error('AH gaf een onbekend zoekformaat terug.');
    return response.products.map(p => ({
      id: String(p.webshopId || ''), title:p.title, size:p.salesUnitSize,
      image:safeImage(p.images?.[0]?.url)
    })).filter(p => /^\d+$/.test(p.id) && p.title);
  }
  const response = await getJson(JUMBO + '/search?' + new URLSearchParams({q:query,offset:'0',limit:'30'}), {headers:JUMBO_HEADERS}, 'Jumbo');
  if (!Array.isArray(response.products?.data)) throw Error('Jumbo gaf een onbekend zoekformaat terug.');
  return response.products.data.map(p => ({
    id:String(p.id || ''), title:p.title,size:p.quantity,image:safeImage(p.imageInfo?.primaryView?.[0]?.url)
  })).filter(p => /^[A-Za-z0-9]+$/.test(p.id) && p.title);
}

async function details(store, id) {
  if (store === 'albertheijn') {
    const headers = await ahHeaders();
    const query = 'query FetchProduct($productId: Int!) { product(id: $productId) { id title brand salesUnitSize imagePack { medium { url } } tradeItem { nutritions { nutrients { type name value } } } } }';
    const response = await getJson(AH + '/graphql', {method:'POST',headers,body:JSON.stringify({query,variables:{productId:Number(id)}})}, 'AH');
    if (response.errors?.length || !response.data?.product) throw Error('AH gaf geen productdetails terug.');
    const p = response.data.product;
    const url = 'https://www.ah.nl/producten/product/wi' + id + '/' + slug(p.title);
    let nutrition = await publicPageNutrition(url);
    if (!nutrition) {
      const groups = p.tradeItem?.nutritions;
      // The known GraphQL fields do not establish the reference quantity.
      // Display a single group for manual verification, without importing it.
      if (Array.isArray(groups) && groups.length === 1 && Array.isArray(groups[0].nutrients)) {
        nutrition = {columns:['Basis onbekend'],rows:groups[0].nutrients.filter(n => n.name && n.value != null)
          .map(n => ({name:n.name,values:[String(n.value)]}))};
      }
    }
    return {title:p.title,brand:p.brand,quantity:p.salesUnitSize,image:safeImage(p.imagePack?.medium?.url),
      url,nutrition,source:'Albert Heijn (gratis koppeling)'};
  }
  const response = await getJson(JUMBO + '/products/' + id, {headers:JUMBO_HEADERS}, 'Jumbo');
  const p = response.product?.data || response.product;
  if (!p?.title) throw Error('Jumbo gaf geen productdetails terug.');
  const url = 'https://www.jumbo.com/producten/' + slug(p.title) + '-' + id;
  const code = barcode(p);
  const nutrition = structuredNutrition(p.nutrition) || structuredNutrition(p.nutritionalInformation) ||
    await publicPageNutrition(url) || await offNutrition(code);
  return {title:p.title,brand:p.brand,quantity:p.quantity,image:safeImage(p.imageInfo?.primaryView?.[0]?.url),barcode:code,
    url,nutrition,source:nutrition?.source || 'Jumbo (gratis koppeling)'};
}

export async function onRequestPost({request, env}) {
  const json = (data,status=200) => Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
  if (request.headers.get('Origin') !== new URL(request.url).origin) return json({error:'Ongeldige herkomst.'},403);
  const token=(request.headers.get('Authorization')||'').replace(/^Bearer\s+/i,'');
  if(!/^[a-f0-9]{64}$/.test(token))return json({error:'Koppel eerst dit toestel.'},401);
  if(!env.DB||!env.DIARY_SECRET)return json({error:'Cloudflare-dagboekdatabase ontbreekt.'},503);
  try{
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(env.DIARY_SECRET+':'+token));
    const hash=[...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,'0')).join('');
    const device=await env.DB.prepare('SELECT token_hash FROM diary_devices WHERE token_hash=? AND revoked=0 AND expires_at>?').bind(hash,new Date().toISOString()).first();
    if(!device)return json({error:'Koppel dit toestel opnieuw.'},401);
  }catch{return json({error:'Toestelcontrole mislukt.'},503)}
  let body;
  try{body=await request.json()}catch{return json({error:'Ongeldige aanvraag.'},400)}
  const {store,action,query,id}=body??{};
  if (!['albertheijn','jumbo'].includes(store)) return json({error:'Kies AH of Jumbo.'},400);
  try{
    if(action==='search'&&typeof query==='string'&&query.trim().length>=2&&query.length<=120){
      return json({items:await search(store,query.trim())});
    }
    if(action==='product'&&typeof id==='string'&&(store==='albertheijn'?/^\d{1,10}$/.test(id):/^[A-Za-z0-9]{3,32}$/.test(id))){
      return json({product:await details(store,id)});
    }
    return json({error:'Ongeldige zoekopdracht.'},400);
  }catch(error){return json({error:'Gratis koppeling: '+String(error.message||'ophalen niet gelukt').slice(0,180)},502)}
}
