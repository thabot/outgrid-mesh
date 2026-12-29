/**
 * OutGrid Mesh Zero-Knowledge Cloudflare Worker Relay
 * Temporarily stores encrypted TOG v1.1 bundles with automatic KV TTL expiration
 */

export interface Env {
  OUTGRID_RELAY_KV: KVNamespace;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept'
};

const MAX_PAYLOAD_BYTES = 65536; // 64 KB cap per bundle
const MAX_TTL_SECONDS = 14 * 24 * 60 * 60; // 14 days (SOS max)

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
      return jsonResponse({ ok: true, service: 'outgrid-cloud-relay' });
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

      if (!body?.bundleId || !body?.recipientShortId || !body?.payloadBase64) {
        return jsonResponse({ error: 'Missing required fields' }, 400);
      }

      const recipient = String(body.recipientShortId).replace(/^#/, '').slice(0, 4).toUpperCase();
      const ttl = Math.min(MAX_TTL_SECONDS, Math.max(60, Number(body.ttlSeconds) || 604800));
      const key = `bundle:${recipient}:${body.bundleId}`;

      await env.OUTGRID_RELAY_KV.put(key, JSON.stringify({ ...body, recipientShortId: recipient }), {
        expirationTtl: ttl
      });

      return jsonResponse({ ok: true, bundleId: body.bundleId }, 201);
    }

    if (path === '/relay/bundles' && request.method === 'GET') {
      const recipient = (url.searchParams.get('recipient') || '').replace(/^#/, '').slice(0, 4).toUpperCase();
      if (!recipient) {
        return jsonResponse({ error: 'Missing recipient query param' }, 400);
      }

      const list = await env.OUTGRID_RELAY_KV.list({ prefix: `bundle:${recipient}:`, limit: 50 });
      const bundles: any[] = [];
      for (const item of list.keys) {
        const value = await env.OUTGRID_RELAY_KV.get(item.name);
        if (value) {
          try {
            bundles.push(JSON.parse(value));
          } catch {}
        }
      }
      return jsonResponse({ bundles });
    }

    if (path.startsWith('/relay/bundles/') && request.method === 'DELETE') {
      const bundleId = decodeURIComponent(path.replace('/relay/bundles/', ''));
      if (!bundleId) {
        return jsonResponse({ error: 'Missing bundleId' }, 400);
      }

      const list = await env.OUTGRID_RELAY_KV.list({ prefix: 'bundle:', limit: 200 });
      let deleted = 0;
      for (const item of list.keys) {
        if (item.name.endsWith(`:${bundleId}`)) {
          await env.OUTGRID_RELAY_KV.delete(item.name);
          deleted++;
        }
      }
      return jsonResponse({ ok: true, deleted });
    }

    return jsonResponse({ error: 'Not Found' }, 404);
  }
};
