/**
 * OutGrid Mesh Zero-Knowledge Cloudflare Worker Relay (Hardened)
 * Temporarily stores encrypted/SOS TOG v1.1 bundles with KV TTL expiration,
 * per-IP rate limiting, strict input validation, and delete-token protection.
 */

export interface Env {
  OUTGRID_RELAY_KV: KVNamespace;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, X-Delete-Token'
};

const MAX_PAYLOAD_BYTES = 16384; // 16 KB cap per bundle
const MAX_TTL_SECONDS = 14 * 24 * 60 * 60; // 14 days (SOS max)
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_REQ_PER_WINDOW = 30;
const RECIPIENT_REGEX = /^[0-9A-F]{4}$/;
const BUNDLE_ID_REGEX = /^[A-Za-z0-9._:-]{4,80}$/;

const ipBuckets = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(request: Request): boolean {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();
  const bucket = ipBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    if (ipBuckets.size > 5000) {
      for (const [k, v] of ipBuckets.entries()) {
        if (now >= v.resetAt) ipBuckets.delete(k);
      }
    }
    ipBuckets.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (bucket.count >= MAX_REQ_PER_WINDOW) {
    return false;
  }
  bucket.count++;
  return true;
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/health' && request.method === 'GET') {
      return jsonResponse({ ok: true, service: 'outgrid-cloud-relay', hardened: true });
    }

    if (!checkRateLimit(request)) {
      return jsonResponse({ error: 'Rate limit exceeded' }, 429);
    }

    if (path === '/relay/bundles' && request.method === 'POST') {
      const raw = await request.text();
      if (raw.length > MAX_PAYLOAD_BYTES) {
        return jsonResponse({ error: 'Bundle too large' }, 413);
      }

      let body: any;
      try {
        body = JSON.parse(raw);
      } catch {
        return jsonResponse({ error: 'Invalid JSON' }, 400);
      }

      const bundleId = String(body?.bundleId || '');
      const recipient = String(body?.recipientShortId || '').replace(/^#/, '').toUpperCase();
      const payloadBase64 = typeof body?.payloadBase64 === 'string' ? body.payloadBase64 : '';

      if (!BUNDLE_ID_REGEX.test(bundleId) || !RECIPIENT_REGEX.test(recipient) || !payloadBase64) {
        return jsonResponse({ error: 'Invalid or missing required fields' }, 400);
      }

      // Optional client-provided deleteToken (otherwise server generates one)
      const clientDeleteToken =
        typeof body?.deleteToken === 'string' && body.deleteToken.length >= 16
          ? body.deleteToken
          : crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
      const deleteTokenHash = await sha256Hex(clientDeleteToken);

      const ttl = Math.min(MAX_TTL_SECONDS, Math.max(60, Number(body.ttlSeconds) || 604800));
      const key = `bundle:${recipient}:${bundleId}`;

      const storedRecord = {
        bundleId,
        recipientShortId: recipient,
        targetH3Index: String(body.targetH3Index || '0'),
        payloadBase64,
        ttlSeconds: ttl,
        isSos: Boolean(body.isSos),
        createdAt: Number(body.createdAt) || Date.now(),
        deleteTokenHash
      };

      await env.OUTGRID_RELAY_KV.put(key, JSON.stringify(storedRecord), {
        expirationTtl: ttl
      });

      return jsonResponse({ ok: true, bundleId, deleteToken: clientDeleteToken }, 201);
    }

    if (path === '/relay/bundles' && request.method === 'GET') {
      const recipient = (url.searchParams.get('recipient') || '').replace(/^#/, '').toUpperCase();
      if (!RECIPIENT_REGEX.test(recipient)) {
        return jsonResponse({ error: 'Invalid recipient query param' }, 400);
      }

      const list = await env.OUTGRID_RELAY_KV.list({ prefix: `bundle:${recipient}:`, limit: 50 });
      const bundles: any[] = [];
      for (const item of list.keys) {
        const value = await env.OUTGRID_RELAY_KV.get(item.name);
        if (value) {
          try {
            const parsed = JSON.parse(value);
            // Never expose deleteTokenHash publicly
            const { deleteTokenHash: _hidden, ...publicFields } = parsed;
            bundles.push(publicFields);
          } catch {}
        }
      }
      return jsonResponse({ bundles });
    }

    if (path.startsWith('/relay/bundles/') && request.method === 'DELETE') {
      const bundleId = decodeURIComponent(path.replace('/relay/bundles/', ''));
      const recipient = (url.searchParams.get('recipient') || '').replace(/^#/, '').toUpperCase();
      const token = request.headers.get('X-Delete-Token') || '';

      if (!BUNDLE_ID_REGEX.test(bundleId) || !RECIPIENT_REGEX.test(recipient)) {
        return jsonResponse({ error: 'Missing or invalid bundleId/recipient' }, 400);
      }
      if (!token) {
        return jsonResponse({ error: 'Missing X-Delete-Token header' }, 401);
      }

      const key = `bundle:${recipient}:${bundleId}`;
      const existingRaw = await env.OUTGRID_RELAY_KV.get(key);
      if (!existingRaw) {
        return jsonResponse({ ok: true, deleted: 0 });
      }

      try {
        const existing = JSON.parse(existingRaw);
        const providedHash = await sha256Hex(token);
        if (!existing.deleteTokenHash || !timingSafeEqual(existing.deleteTokenHash, providedHash)) {
          return jsonResponse({ error: 'Invalid delete token' }, 403);
        }
      } catch {
        return jsonResponse({ error: 'Corrupted bundle record' }, 500);
      }

      await env.OUTGRID_RELAY_KV.delete(key);
      return jsonResponse({ ok: true, deleted: 1 });
    }

    return jsonResponse({ error: 'Not Found' }, 404);
  }
};
