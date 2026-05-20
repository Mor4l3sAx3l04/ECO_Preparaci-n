const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

loadEnvFile();

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite';
const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const CACHE_DIR = path.join(__dirname, '.cache');
const CACHE_FILE = path.join(CACHE_DIR, 'gemini-cache.json');
const GEMINI_CACHE_TTL_SECONDS = Number(process.env.GEMINI_CACHE_TTL_SECONDS || 60 * 60 * 24 * 7);

const PUBLIC_DIR = __dirname;
const geminiCache = loadGeminiCache();
const inFlightRequests = new Map();
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer(async (req, res) => {
  // CORS headers for local development
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    if (req.method === 'POST' && req.url === '/api/gemini') {
      await handleGemini(req, res);
      return;
    }

    if (req.method === 'GET' && req.url === '/api/health') {
      await handleHealth(res);
      return;
    }

    if (req.method === 'GET' && req.url === '/api/clear-cache') {
      clearServerCache();
      sendJson(res, 200, { ok: true, message: 'Cache del servidor limpiada.' });
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res);
      return;
    }

    sendJson(res, 405, { error: 'Metodo no permitido.' });
  } catch (error) {
    console.error('[Server Error]', error.message);
    sendJson(res, 500, {
      error: 'Error interno del servidor.',
      detail: error.message,
    });
  }
});

server.listen(PORT, () => {
  console.log(`IPN Estudio corriendo en http://localhost:${PORT}`);
  console.log(`Modelo Gemini: ${GEMINI_MODEL}`);
  console.log(`API Key configurada: ${GEMINI_API_KEY ? 'Sí (' + GEMINI_API_KEY.slice(0, 10) + '...)' : 'NO — revisa tu .env'}`);
});

// ===== HEALTH CHECK =====
async function handleHealth(res) {
  if (!GEMINI_API_KEY) {
    sendJson(res, 200, { ok: false, code: 'NO_API_KEY', message: 'GEMINI_API_KEY no está configurada.', model: GEMINI_MODEL });
    return;
  }
  try {
    const testRes = await fetch(`${GEMINI_API_URL}?key=${GEMINI_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Responde solo: {"ok":true}' }] }],
        generationConfig: { maxOutputTokens: 20, responseMimeType: 'application/json' },
      }),
    });
    const data = await testRes.json().catch(() => ({}));
    if (!testRes.ok) {
      const norm = normalizeGeminiError(testRes.status, data);
      sendJson(res, 200, { ok: false, ...norm, model: GEMINI_MODEL });
    } else {
      sendJson(res, 200, { ok: true, model: GEMINI_MODEL, message: 'Gemini responde correctamente.' });
    }
  } catch (e) {
    sendJson(res, 200, { ok: false, code: 'NETWORK_ERROR', message: 'No se pudo conectar con Gemini: ' + e.message, model: GEMINI_MODEL });
  }
}

// ===== GEMINI HANDLER =====
async function handleGemini(req, res) {
  if (!GEMINI_API_KEY) {
    sendJson(res, 200, { ok: false, code: 'NO_API_KEY', error: 'GEMINI_API_KEY no esta configurada en el servidor. Agrega tu clave en el archivo .env o en las variables de entorno de Render.' });
    return;
  }

  const body = await readJsonBody(req);
  const {
    prompt,
    jsonMode = true,
    cacheKey,
    cacheTtlSeconds = GEMINI_CACHE_TTL_SECONDS,
    maxOutputTokens = 4096,
    temperature = 0.55,
  } = body || {};

  if (!prompt || typeof prompt !== 'string') {
    sendJson(res, 400, { error: 'El campo prompt es obligatorio.' });
    return;
  }

  const normalizedCacheKey = cacheKey || hashPrompt(prompt, jsonMode);
  const cached = getCachedGemini(normalizedCacheKey);
  if (cached) {
    sendJson(res, 200, { ok: true, text: cached.text, cached: true });
    return;
  }

  if (inFlightRequests.has(normalizedCacheKey)) {
    try {
      const text = await inFlightRequests.get(normalizedCacheKey);
      sendJson(res, 200, { ok: true, text, cached: true });
    } catch (error) {
      sendJson(res, 200, error.normalizedGeminiError || {
        ok: false, status: 500, code: 'GEMINI_PROXY_ERROR',
        error: 'No se pudo generar contenido con Gemini.',
      });
    }
    return;
  }

  const requestPromise = callGemini(prompt, jsonMode, maxOutputTokens, temperature)
    .then(text => {
      setCachedGemini(normalizedCacheKey, text, cacheTtlSeconds);
      return text;
    })
    .finally(() => {
      inFlightRequests.delete(normalizedCacheKey);
    });

  inFlightRequests.set(normalizedCacheKey, requestPromise);

  try {
    const text = await requestPromise;
    sendJson(res, 200, { ok: true, text, cached: false });
  } catch (error) {
    sendJson(res, 200, error.normalizedGeminiError || {
      ok: false, status: 500, code: 'GEMINI_PROXY_ERROR',
      error: 'No se pudo generar contenido con Gemini.',
    });
  }
}

async function callGemini(prompt, jsonMode, maxOutputTokens, temperature) {
  const geminiRes = await fetch(`${GEMINI_API_URL}?key=${GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature,
        maxOutputTokens,
        responseMimeType: jsonMode ? 'application/json' : 'text/plain',
      },
    }),
  });

  const data = await geminiRes.json().catch(async () => ({
    error: await geminiRes.text(),
  }));

  if (!geminiRes.ok) {
    const normalized = normalizeGeminiError(geminiRes.status, data);
    console.error(`[Gemini Error] ${normalized.code}: ${normalized.error}`);
    const error = new Error(normalized.error);
    error.normalizedGeminiError = normalized;
    throw error;
  }

  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    const finishReason = data.candidates?.[0]?.finishReason;
    const errMsg = finishReason === 'MAX_TOKENS'
      ? 'Gemini alcanzó el límite de tokens. Intenta con menos preguntas.'
      : 'Gemini devolvio una respuesta vacia.';
    const error = new Error(errMsg);
    error.normalizedGeminiError = {
      ok: false, status: 502,
      code: finishReason === 'MAX_TOKENS' ? 'MAX_TOKENS' : 'EMPTY_RESPONSE',
      error: errMsg,
    };
    throw error;
  }

  return text;
}

// ===== STATIC FILES =====
function serveStatic(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const decodedPath = decodeURIComponent(url.pathname);
  const cleanPath = decodedPath === '/' ? '/index.html' : decodedPath;
  const requestedPath = path.normalize(path.join(PUBLIC_DIR, cleanPath));

  if (!requestedPath.startsWith(PUBLIC_DIR) || isPrivatePath(requestedPath)) {
    sendJson(res, 403, { error: 'Ruta no permitida.' });
    return;
  }

  const filePath = fs.existsSync(requestedPath) && fs.statSync(requestedPath).isFile()
    ? requestedPath
    : path.join(PUBLIC_DIR, 'index.html');

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  fs.createReadStream(filePath).pipe(res);
}

// ===== HELPERS =====
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        reject(new Error('El body excede 1MB.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(new Error('JSON invalido.')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function isPrivatePath(filePath) {
  const rel = path.relative(PUBLIC_DIR, filePath);
  const parts = rel.split(path.sep);
  return parts.some(part => part.startsWith('.'))
    || ['server.js', 'package.json', 'render.yaml', 'README.md',
        'start-local.bat', 'start-local.ps1'].includes(path.basename(filePath));
}

function normalizeGeminiError(status, data) {
  const rawMessage = data?.error?.message || data?.error || 'Gemini rechazo la solicitud.';
  const retryDelay = data?.error?.details
    ?.find(d => d['@type'] === 'type.googleapis.com/google.rpc.RetryInfo')
    ?.retryDelay;

  if (status === 429 || /quota|RESOURCE_EXHAUSTED/i.test(rawMessage)) {
    return {
      ok: false, status, code: 'QUOTA_EXHAUSTED', retryDelay,
      error: retryDelay
        ? `Cuota de Gemini agotada. Reintenta en ${retryDelay}.`
        : 'Cuota diaria de Gemini agotada. Ve a aistudio.google.com y obtén una nueva API key gratuita.',
    };
  }

  if (status === 400 && /API key/i.test(rawMessage)) {
    return {
      ok: false, status, code: 'INVALID_API_KEY',
      error: 'La API key de Gemini no es válida. Ve a aistudio.google.com y crea una nueva key gratuita.',
    };
  }

  if (status === 404) {
    return {
      ok: false, status, code: 'MODEL_NOT_FOUND',
      error: `El modelo ${GEMINI_MODEL} no está disponible. Actualiza GEMINI_MODEL en tu .env.`,
    };
  }

  return {
    ok: false, status, code: 'GEMINI_ERROR',
    error: 'Gemini no pudo generar contenido en este momento. Inténtalo de nuevo.',
  };
}

function hashPrompt(prompt, jsonMode) {
  return crypto.createHash('sha256').update(`${jsonMode}:${prompt}`).digest('hex');
}

function loadGeminiCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return {};
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch { return {}; }
}

function getCachedGemini(key) {
  const entry = geminiCache[key];
  if (!entry) return null;
  if (entry.expiresAt && entry.expiresAt < Date.now()) {
    delete geminiCache[key];
    saveGeminiCache();
    return null;
  }
  return entry;
}

function setCachedGemini(key, text, ttlSeconds) {
  geminiCache[key] = {
    text,
    savedAt: Date.now(),
    expiresAt: Date.now() + ttlSeconds * 1000,
  };
  saveGeminiCache();
}

function clearServerCache() {
  Object.keys(geminiCache).forEach(k => delete geminiCache[k]);
  saveGeminiCache();
  console.log('[Cache] Cache del servidor limpiada.');
}

function saveGeminiCache() {
  try {
    if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(geminiCache, null, 2));
  } catch (error) {
    console.warn('[Cache] No se pudo guardar:', error.message);
  }
}

function loadEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim().replace(/^["']|["']$/g, '');
    if (!process.env[key]) process.env[key] = value;
  }
}
