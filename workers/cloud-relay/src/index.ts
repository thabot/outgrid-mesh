/**
 * OutGrid Mesh Zero-Knowledge Cloudflare Worker Relay (Hardened)
 * Temporarily stores encrypted/SOS TOG v1.1 bundles with KV TTL expiration,
 * per-IP rate limiting, strict input validation, and delete-token protection.
 */

export interface Env {
  OUTGRID_RELAY_KV: KVNamespace;
  TURN_KEY_ID?: string;
  TURN_API_TOKEN?: string;
  TURN_URLS?: string; // Comma-separated static TURN URLs (optional fallback)
  TURN_USERNAME?: string;
  TURN_CREDENTIAL?: string;
}

const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' }
];

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, X-Delete-Token'
};

const MAX_PAYLOAD_BYTES = 16384; // 16 KB cap per bundle
const MAX_SIGNAL_BYTES = 16384;  // 16 KB cap per SDP/ICE signal
const MAX_TTL_SECONDS = 14 * 24 * 60 * 60; // 14 days (SOS max)
const PRESENCE_TTL_SECONDS = 60; // 60s online window (minimum KV TTL)
const SIGNAL_TTL_SECONDS = 120;  // 2 min signaling expiry
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_REQ_PER_WINDOW = 60;
const RECIPIENT_REGEX = /^[0-9A-F]{4}$/;
const BUNDLE_ID_REGEX = /^[A-Za-z0-9._:-]{4,80}$/;
const VALID_SIGNAL_TYPES = new Set(['offer', 'answer', 'candidate']);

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

    // --- WebRTC Signaling & ICE/TURN Configuration (Online P2P) ---

    if (path === '/signal/ice-servers' && request.method === 'GET') {
      const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
        ...DEFAULT_STUN_SERVERS
      ];
      let turnConfigured = false;

      // Option 1: Cloudflare Calls TURN API (ephemeral short-lived credentials for Symmetric NAT)
      if (env.TURN_KEY_ID && env.TURN_API_TOKEN) {
        try {
          const turnRes = await fetch(
            `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${env.TURN_API_TOKEN}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({ ttl: 3600 })
            }
          );
          if (turnRes.ok) {
            const data = (await turnRes.json()) as { iceServers?: { urls: string | string[]; username?: string; credential?: string } };
            if (data?.iceServers) {
              iceServers.push(data.iceServers);
              turnConfigured = true;
            }
          }
        } catch {}
      } else if (env.TURN_URLS && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
        // Option 2: Static TURN server credentials from Worker secrets
        const urls = env.TURN_URLS.split(',').map((u) => u.trim()).filter(Boolean);
        if (urls.length > 0) {
          iceServers.push({
            urls,
            username: env.TURN_USERNAME,
            credential: env.TURN_CREDENTIAL
          });
          turnConfigured = true;
        }
      }

      return jsonResponse({ iceServers, turnConfigured });
    }

    if (path === '/signal/presence' && request.method === 'POST') {
      let body: any;
      try {
        body = JSON.parse(await request.text());
      } catch {
        return jsonResponse({ error: 'Invalid JSON' }, 400);
      }

      const nodeId = String(body?.nodeId || '').replace(/^#/, '').toUpperCase();
      if (!RECIPIENT_REGEX.test(nodeId)) {
        return jsonResponse({ error: 'Invalid nodeId' }, 400);
      }

      const record = {
        nodeId,
        h3TileId: String(body?.h3TileId || '0'),
        lastSeen: Date.now()
      };
      await env.OUTGRID_RELAY_KV.put(`presence:${nodeId}`, JSON.stringify(record), {
        expirationTtl: PRESENCE_TTL_SECONDS
      });
      return jsonResponse({ ok: true, nodeId, ttlSeconds: PRESENCE_TTL_SECONDS });
    }

    if (path === '/signal/presence' && request.method === 'GET') {
      const nodeId = (url.searchParams.get('nodeId') || '').replace(/^#/, '').toUpperCase();
      if (!RECIPIENT_REGEX.test(nodeId)) {
        return jsonResponse({ error: 'Invalid nodeId query param' }, 400);
      }

      const raw = await env.OUTGRID_RELAY_KV.get(`presence:${nodeId}`);
      if (!raw) {
        return jsonResponse({ nodeId, online: false });
      }
      try {
        const parsed = JSON.parse(raw);
        return jsonResponse({
          nodeId,
          online: true,
          h3TileId: parsed.h3TileId || '0',
          lastSeen: Number(parsed.lastSeen) || Date.now()
        });
      } catch {
        return jsonResponse({ nodeId, online: false });
      }
    }

    if (path === '/signal/send' && request.method === 'POST') {
      const raw = await request.text();
      if (raw.length > MAX_SIGNAL_BYTES) {
        return jsonResponse({ error: 'Signal payload too large' }, 413);
      }

      let body: any;
      try {
        body = JSON.parse(raw);
      } catch {
        return jsonResponse({ error: 'Invalid JSON' }, 400);
      }

      const fromNodeId = String(body?.fromNodeId || '').replace(/^#/, '').toUpperCase();
      const toNodeId = String(body?.toNodeId || '').replace(/^#/, '').toUpperCase();
      const type = String(body?.type || '');
      const payload = typeof body?.payload === 'string' ? body.payload : '';

      if (!RECIPIENT_REGEX.test(fromNodeId) || !RECIPIENT_REGEX.test(toNodeId) || !VALID_SIGNAL_TYPES.has(type) || !payload) {
        return jsonResponse({ error: 'Invalid signaling fields' }, 400);
      }

      const timestamp = Number(body?.timestamp) || Date.now();
      const signalId = `${timestamp}-${crypto.randomUUID().slice(0, 8)}`;
      const record = {
        signalId,
        fromNodeId,
        toNodeId,
        h3TileId: String(body?.h3TileId || '0'),
        type,
        payload,
        timestamp
      };

      await env.OUTGRID_RELAY_KV.put(`signal:${toNodeId}:${signalId}`, JSON.stringify(record), {
        expirationTtl: SIGNAL_TTL_SECONDS
      });
      return jsonResponse({ ok: true, signalId }, 201);
    }

    if (path === '/signal/poll' && request.method === 'GET') {
      const nodeId = (url.searchParams.get('nodeId') || '').replace(/^#/, '').toUpperCase();
      if (!RECIPIENT_REGEX.test(nodeId)) {
        return jsonResponse({ error: 'Invalid nodeId query param' }, 400);
      }

      const list = await env.OUTGRID_RELAY_KV.list({ prefix: `signal:${nodeId}:`, limit: 50 });
      const signals: any[] = [];
      for (const item of list.keys) {
        const value = await env.OUTGRID_RELAY_KV.get(item.name);
        if (value) {
          try {
            signals.push(JSON.parse(value));
          } catch {}
        }
        await env.OUTGRID_RELAY_KV.delete(item.name);
      }
      signals.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      return jsonResponse({ signals });
    }

    return jsonResponse({ error: 'Not Found' }, 404);
  }
};
