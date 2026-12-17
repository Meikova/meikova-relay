const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { generateQrSvg } = require('./qr_svg');
let WebSocketServer, WebSocket;
try {
  ({ WebSocketServer, WebSocket } = require('ws'));
} catch (_) {
  ({ WebSocketServer, WebSocket } = require('./ws_fallback'));
}

const DB = require('./db');
const { tunnelManager } = require('./tunnel_manager');
tunnelManager.onStateChange = (st) => {
  try {
    broadcastTunnelUpdate(st);
  } catch (_) {}
};
const { securityShield } = require('./security_shield');



// Prevent unhandled rejections from terminating production process

process.on('unhandledRejection', (reason, promise) => {
  console.error('[Process] Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err);
});



const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(__dirname, 'public');
const FALLBACK_DIR = path.join(__dirname, '..', 'web-client');
const WEB_CLIENT_DIR = fs.existsSync(path.join(PUBLIC_DIR, 'index.html')) ? PUBLIC_DIR : FALLBACK_DIR;

let APP_VERSION = '1.14.10';
try {
  const pkgData = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf-8'));
  if (pkgData && pkgData.version) APP_VERSION = pkgData.version;
} catch (_) {}

// 30-second cached resolver for the REAL latest published GitHub Release tag
// Prevents setup.bat from writing APP_VERSION into .installed_version when Render deploys ahead of GitHub Actions binary upload
let _ghReleaseTagCache = { version: null, fetchedAt: 0 };
function resolveLatestPublishedReleaseVersion() {
  if (process.env.MEIKOVA_TEST_MODE === '1' || process.env.NODE_ENV === 'test') {
    return Promise.resolve(APP_VERSION);
  }
  const now = Date.now();
  if (_ghReleaseTagCache.version && (now - _ghReleaseTagCache.fetchedAt) < 30000) {
    return Promise.resolve(_ghReleaseTagCache.version);
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (ver) => {
      if (settled) return;
      settled = true;
      resolve(ver || APP_VERSION);
    };
    try {
      const req = https.request(
        {
          hostname: 'github.com',
          path: '/Meikova/meikova-relay/releases/latest',
          method: 'HEAD',
          headers: { 'User-Agent': `MeikovaRelayServer/${APP_VERSION}` },
          timeout: 1800
        },
        (res) => {
          const loc = String(res.headers.location || '');
          const m = loc.match(/\/releases\/tag\/v(\d+\.\d+\.\d+)/i);
          if (m && m[1]) {
            _ghReleaseTagCache = { version: m[1], fetchedAt: Date.now() };
            res.resume();
            return done(m[1]);
          }
          res.resume();
          done(_ghReleaseTagCache.version || APP_VERSION);
        }
      );
      req.on('timeout', () => { req.destroy(); done(_ghReleaseTagCache.version || APP_VERSION); });
      req.on('error', () => done(_ghReleaseTagCache.version || APP_VERSION));
      req.end();
    } catch (_) {
      done(_ghReleaseTagCache.version || APP_VERSION);
    }
  });
}



const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};



function getNetworkIps() {
  let lanIp = '127.0.0.1';
  let tailscaleIp = null;
  try {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          if (iface.address.startsWith('100.')) {
            tailscaleIp = iface.address;
          } else if (lanIp === '127.0.0.1' && (iface.address.startsWith('192.168.') || iface.address.startsWith('10.') || iface.address.startsWith('172.'))) {
            lanIp = iface.address;
          } else if (lanIp === '127.0.0.1') {
            lanIp = iface.address;
          }
        }
      }
    }
  } catch (_) { }
  return { lanIp, tailscaleIp };
}

function isLoopbackIp(ip) {
  const clean = String(ip || '').replace(/^::ffff:/, '').trim();
  return clean === '127.0.0.1' || clean === '::1' || clean === 'localhost';
}

function getClientIp(req) {
  if (!req) return '127.0.0.1';
  const rawRemote = String(req.socket?.remoteAddress || req.connection?.remoteAddress || '127.0.0.1').replace(/^::ffff:/, '');
  const trustProxy = process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true' || process.env.RENDER === 'true' || isLoopbackIp(rawRemote);
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) {
      const parts = fwd.split(',').map(s => s.trim());
      if (parts.length > 0 && parts[0]) return parts[0].replace(/^::ffff:/, '');
    }
    const realIp = req.headers['x-real-ip'];
    if (realIp) return realIp.replace(/^::ffff:/, '');
  }
  return rawRemote;
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getConfiguredAllowedOrigins() {
  const raw = String(process.env.ALLOWED_ORIGINS || '').trim();
  if (!raw) return [];
  return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function isTrustedOrigin(originHeader, reqHostHeader) {
  if (!originHeader) return true; // Non-browser native clients (Host Agent, Desktop shell, curl)
  let rawOrigin = String(originHeader).trim();
  if (!rawOrigin || rawOrigin === 'null' || rawOrigin.startsWith('file://')) return true;
  // Backward compatibility: older Python websockets Host Agents (<= v1.14.0) emitted duplicate identical Origin headers,
  // which Node.js joins with ", ". Accept ONLY when all comma-separated entries are strictly identical (blocks header smuggling).
  if (rawOrigin.includes(',')) {
    const parts = rawOrigin.split(',').map(s => s.trim()).filter(Boolean);
    const unique = new Set(parts);
    if (unique.size !== 1) return false;
    rawOrigin = parts[0];
  }
  let parsed;
  try {
    parsed = new URL(rawOrigin);
  } catch (_) {
    return false;
  }
  const origHost = (parsed.host || '').toLowerCase();
  const origHostname = (parsed.hostname || '').toLowerCase();
  const reqHost = String(reqHostHeader || '').trim().toLowerCase();
  if (reqHost && origHost === reqHost) return true;
  if (isLoopbackIp(origHostname) || origHostname.startsWith('192.168.') || origHostname.startsWith('10.') || origHostname.startsWith('100.')) {
    return true;
  }
  const allowed = getConfiguredAllowedOrigins();
  if (allowed.includes(rawOrigin.toLowerCase()) || allowed.includes(origHost)) return true;
  return false;
}

function resolveCorsOrigin(req) {
  const origin = req && req.headers ? req.headers.origin : null;
  if (!origin) return '*';
  const reqHost = req && req.headers ? (req.headers['x-forwarded-host'] || req.headers.host || '') : '';
  return isTrustedOrigin(origin, reqHost) ? origin : 'null';
}

function buildSecurityHeaders(req) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-XSS-Protection': '1; mode=block',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://accounts.google.com https://apis.google.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; media-src 'self' blob: mediastream:; worker-src 'self' blob:; connect-src 'self' ws: wss: https:; frame-src 'self' https://accounts.google.com; object-src 'none'; base-uri 'self'; frame-ancestors 'self'"
  };
  if (req && req.headers && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https') {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains; preload';
  }
  return headers;
}

function isAuthorizedAdminOrLocal(req, session) {
  if (session) return true;
  const syncSecret = (process.env.GATEWAY_SYNC_SECRET || '').trim();
  if (syncSecret && req.headers['x-gateway-sync-key'] === syncSecret) return true;
  const rawRemote = String(req.socket?.remoteAddress || req.connection?.remoteAddress || '').replace(/^::ffff:/, '');
  if (isLoopbackIp(rawRemote) && !req.headers['x-forwarded-for'] && !req.headers['cf-connecting-ip']) return true;
  return false;
}

// --- Cached Cloudflare Calls TURN / Generic TURN ICE Config Resolver ---
let _cachedIceConfig = { expiresAt: 0, iceServers: null };

async function resolveIceServers() {
  const now = Date.now();
  if (_cachedIceConfig.iceServers && now < _cachedIceConfig.expiresAt) {
    return _cachedIceConfig.iceServers;
  }
  const baseStun = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: ['stun:stun.cloudflare.com:3478'] }
  ];
  const result = [...baseStun];

  // 1. Optional Cloudflare Calls Global Anycast TURN (1,000 GB/month free, routes via SIN/HKG PoPs)
  const cfTurnId = (process.env.CF_TURN_TOKEN_ID || process.env.CF_TURN_KEY_ID || '').trim();
  const cfTurnToken = (process.env.CF_TURN_API_TOKEN || '').trim();
  let cfTurnFailed = false;
  if (cfTurnId && cfTurnToken) {
    try {
      const cfResp = await new Promise((resolve, reject) => {
        const payload = JSON.stringify({ ttl: 3600 });
        const r = https.request({
          hostname: 'rtc.live.cloudflare.com',
          path: `/v1/turn/keys/${encodeURIComponent(cfTurnId)}/credentials/generate`,
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${cfTurnToken}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
          },
          timeout: 4000
        }, (resp) => {
          const chunks = [];
          resp.on('data', (c) => chunks.push(c));
          resp.on('end', () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch (e) { reject(e); }
          });
        });
        r.on('error', reject);
        r.on('timeout', () => { r.destroy(); reject(new Error('CF_TURN_TIMEOUT')); });
        r.write(payload);
        r.end();
      });
      if (cfResp && cfResp.iceServers) {
        if (Array.isArray(cfResp.iceServers)) result.push(...cfResp.iceServers);
        else result.push(cfResp.iceServers);
      } else {
        cfTurnFailed = true;
      }
    } catch (err) {
      cfTurnFailed = true;
      console.warn('[ICE] Cloudflare TURN minting skipped:', err.message);
    }
  }

  // 2. Optional Static / Self-Hosted coturn Server
  const turnUrlsRaw = (process.env.TURN_URLS || '').trim();
  if (turnUrlsRaw) {
    const urls = turnUrlsRaw.split(',').map(s => s.trim()).filter(Boolean);
    if (urls.length > 0) {
      const entry = { urls };
      if (process.env.TURN_USERNAME) entry.username = process.env.TURN_USERNAME.trim();
      if (process.env.TURN_CREDENTIAL) entry.credential = process.env.TURN_CREDENTIAL.trim();
      result.push(entry);
    }
  }

  _cachedIceConfig = { expiresAt: now + (cfTurnFailed ? 20000 : 5 * 60 * 1000), iceServers: result };
  return result;
}

// --- Google JWKS Cryptographic ID Token Verifier (OWASP A07) ---
let _googleJwksCache = { expiresAt: 0, keys: [] };

async function fetchGoogleJwks() {
  if (process.env.GOOGLE_JWKS_JSON) {
    const parsed = JSON.parse(process.env.GOOGLE_JWKS_JSON);
    return Array.isArray(parsed?.keys) ? parsed.keys : [];
  }
  const now = Date.now();
  if (_googleJwksCache.keys.length > 0 && now < _googleJwksCache.expiresAt) {
    return _googleJwksCache.keys;
  }
  const jwks = await new Promise((resolve, reject) => {
    const r = https.get('https://www.googleapis.com/oauth2/v3/certs', { timeout: 5000 }, (resp) => {
      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
      });
    });
    r.on('error', reject);
    r.on('timeout', () => { r.destroy(); reject(new Error('JWKS_TIMEOUT')); });
  });
  const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
  _googleJwksCache = { expiresAt: now + 60 * 60 * 1000, keys };
  return keys;
}

async function verifyGoogleIdToken(idToken) {
  const parts = String(idToken || '').trim().split('.');
  if (parts.length !== 3) throw new Error('MALFORMED_JWT');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  if (!header || header.alg !== 'RS256' || !header.kid) throw new Error('UNSUPPORTED_JWT_ALG');
  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload.exp || Number(payload.exp) < nowSec) throw new Error('JWT_EXPIRED');
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss)) throw new Error('INVALID_ISSUER');
  if (payload.email_verified === false) throw new Error('EMAIL_NOT_VERIFIED');
  const creds = getGoogleCredentials();
  if (creds && creds.clientId && payload.aud && payload.aud !== creds.clientId) throw new Error('INVALID_AUDIENCE');

  let keys = await fetchGoogleJwks();
  let jwk = keys.find(k => k.kid === header.kid);
  if (!jwk && !process.env.GOOGLE_JWKS_JSON) {
    // Handle live Google JWKS key rotation without waiting for the 60-minute cache TTL
    _googleJwksCache.expiresAt = 0;
    keys = await fetchGoogleJwks();
    jwk = keys.find(k => k.kid === header.kid);
  }
  if (!jwk) throw new Error('UNKNOWN_SIGNING_KEY');
  const pubKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
  const sig = Buffer.from(parts[2], 'base64url');
  const verified = crypto.verify('RSA-SHA256', signingInput, pubKey, sig);
  if (!verified) throw new Error('INVALID_JWT_SIGNATURE');
  return payload;
}



function parseClientDevice(ua) {
  if (!ua) return 'Không xác định';
  let os = 'Khác';
  if (/windows nt 10/i.test(ua)) os = 'Windows 10/11';
  else if (/windows nt 6\.3/i.test(ua)) os = 'Windows 8.1';
  else if (/windows nt 6\.1/i.test(ua)) os = 'Windows 7';
  else if (/windows/i.test(ua)) os = 'Windows';
  else if (/iphone/i.test(ua)) os = 'iPhone iOS';
  else if (/ipad/i.test(ua)) os = 'iPadOS';
  else if (/macintosh|mac os x/i.test(ua)) os = 'macOS';
  else if (/android/i.test(ua)) os = 'Android';
  else if (/linux/i.test(ua)) os = 'Linux';



  let browser = 'Browser';
  if (/edg/i.test(ua)) browser = 'Edge';
  else if (/opr|opera/i.test(ua)) browser = 'Opera';
  else if (/chrome|crios/i.test(ua)) browser = 'Chrome';
  else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
  else if (/safari/i.test(ua)) browser = 'Safari';



  return `${os} // ${browser}`;
}



function getGoogleCredentials() {
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    return {
      clientId: process.env.GOOGLE_CLIENT_ID.trim(),
      clientSecret: process.env.GOOGLE_CLIENT_SECRET.trim()
    };
  }

  // Read local data/client_secret.json (gitignored) — zero hardcoded OAuth secrets in source code
  const secretPath = process.env.GOOGLE_CLIENT_SECRET_PATH || path.join(__dirname, '..', 'data', 'client_secret.json');
  try {
    if (fs.existsSync(secretPath)) {
      const raw = fs.readFileSync(secretPath, 'utf-8');
      const data = JSON.parse(raw);
      const conf = data.web || data.installed || {};
      if (conf.client_id && conf.client_secret) {
        return {
          clientId: conf.client_id.trim(),
          clientSecret: conf.client_secret.trim()
        };
      }
    }
  } catch (_) { }

  return null;
}

function parseBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytesReceived = 0;
    let rejected = false;

    function onData(chunk) {
      if (rejected) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytesReceived += buf.length;
      if (bytesReceived > maxBytes) {
        rejected = true;
        req.removeListener('data', onData);
        req.pause();
        const payloadErr = new Error('PAYLOAD_TOO_LARGE');
        payloadErr.statusCode = 413;
        reject(payloadErr);
        return;
      }
      chunks.push(buf);
    }

    req.on('data', onData);
    req.on('end', () => {
      if (rejected) return;
      try {
        const bodyStr = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
        resolve(JSON.parse(bodyStr || '{}'));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => {
      if (!rejected) resolve({});
    });
  });
}

function jsonResponse(res, status, data, isHead = false, extraHeaders = null) {
  const body = JSON.stringify(data);
  const corsOrigin = resolveCorsOrigin(res.req);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': corsOrigin,
    'Vary': 'Origin',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Machine-Id',
    ...buildSecurityHeaders(res.req),
    ...(extraHeaders || {})
  };
  res.writeHead(status, headers);
  if (isHead) return res.end();
  res.end(body);
}

// HTTP Server: Serves REST API and Web Client files

const server = http.createServer(async (req, res) => {
  try {
  // CORS Preflight

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': resolveCorsOrigin(req),
      'Vary': 'Origin',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Machine-Id',
      ...buildSecurityHeaders(req)
    });
    res.end();
    return;
  }



  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;



  // --- REST API ROUTES ---

  if (pathname.startsWith('/api/')) {
    // 0. Public Health Check & Live Latency Probe

    if (pathname === '/api/health' && req.method === 'GET') {
      return jsonResponse(res, 200, {
        status: 'ok',
        relay: 'online',
        timestamp: Date.now(),
        activeRooms: rooms.size
      });
    }



    // 0.0 System & Agent Version API (For Live Auto-Updater)
    if ((pathname === '/api/version' || pathname === '/api/system/version') && (req.method === 'GET' || req.method === 'HEAD')) {
      const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`;
      const latestVer = await resolveLatestPublishedReleaseVersion();
      const ua = String(req.headers['user-agent'] || '').toLowerCase();
      const reqPlat = String(url.searchParams.get('platform') || '').toLowerCase();
      const tagQ = `?tag=v${latestVer}`;
      let dlUrl = `${origin}/api/download/MeikovaRelayHost.exe${tagQ}`;
      if (reqPlat === 'linux' || (!reqPlat && ua.includes('linux') && !ua.includes('windows'))) {
        dlUrl = `${origin}/api/download/meikova-relay-host${tagQ}`;
      } else if (reqPlat === 'darwin' || reqPlat === 'macos' || (!reqPlat && (ua.includes('darwin') || ua.includes('macintosh') || ua.includes('mac os')) && !ua.includes('windows'))) {
        dlUrl = `${origin}/api/download/MeikovaRelayHost${tagQ}`;
      }
      return jsonResponse(res, 200, {
        name: 'Meikova Relay',
        version: latestVer,
        server_version: APP_VERSION,
        min_host_version: latestVer,
        download_url: dlUrl,
        download_urls: {
          win32: `${origin}/api/download/MeikovaRelayHost.exe${tagQ}`,
          linux: `${origin}/api/download/meikova-relay-host${tagQ}`,
          darwin: `${origin}/api/download/MeikovaRelayHost${tagQ}`
        },
        setup_bat_url: `${origin}/api/download/setup.bat`,
        timestamp: Date.now()
      }, req.method === 'HEAD');
    }

    // 0.1 Host Network Info (Tailscale, LAN IP, Active Origin)

    if ((pathname === '/api/host-info' || pathname === '/api/network/host-info') && (req.method === 'GET' || req.method === 'HEAD')) {
      const { lanIp, tailscaleIp } = getNetworkIps();
      const hostHeader = req.headers['x-forwarded-host'] || req.headers['host'] || `127.0.0.1:${PORT}`;
      let port = '';
      if (hostHeader.includes(':')) {
        port = hostHeader.split(':').pop();
      } else {
        port = String(PORT || 8080);
      }

      const proto = req.headers['x-forwarded-proto'] || 'http';
      const isStandardPort = port === '80' || port === '443';
      const lanUrl = (!isStandardPort && port) ? `${proto}://${lanIp}:${port}` : `${proto}://${lanIp}`;
      const tailscaleUrl = tailscaleIp ? ((!isStandardPort && port) ? `${proto}://${tailscaleIp}:${port}` : `${proto}://${tailscaleIp}`) : null;
      let activeUrl = `${proto}://${hostHeader}`.replace(/\/+$/, '');
      const isLocal = hostHeader.startsWith('localhost') || hostHeader.startsWith('127.0.0.1');
      const tunnelStatus = tunnelManager.getStatus();
      if (tunnelStatus.running && tunnelStatus.url) {
        activeUrl = tunnelStatus.url;
      }

      return jsonResponse(res, 200, {
        lan_ip: lanIp,
        lan_url: lanUrl,
        lan_origin: lanUrl,
        tailscale_ip: tailscaleIp,
        tailscale_url: tailscaleUrl,
        host: hostHeader,
        active_url: activeUrl,
        public_origin: activeUrl,
        is_local: isLocal,
        tunnel: tunnelStatus
      }, req.method === 'HEAD');
    }



    // 0.14 ICE / TURN Configuration (STUN + Cloudflare Calls Anycast TURN / coturn)
    if (pathname === '/api/ice-config' && (req.method === 'GET' || req.method === 'HEAD')) {
      const iceServers = await resolveIceServers();
      return jsonResponse(res, 200, {
        ok: true,
        iceServers,
        hasTurn: iceServers.some(s => {
          const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
          return urls.some(u => /^turns?:/i.test(String(u || '')));
        })
      }, req.method === 'HEAD', { 'Cache-Control': 'private, max-age=120' });
    }

    // 0.145 Centralized Token Revocation List (OWASP A01, max-age 60s)
    if (pathname === '/api/auth/crl' && (req.method === 'GET' || req.method === 'HEAD')) {
      const { getRevokedTokens } = require('./universal_sso');
      return jsonResponse(res, 200, {
        ok: true,
        revoked: getRevokedTokens(),
        generated_at: Date.now()
      }, req.method === 'HEAD', { 'Cache-Control': 'public, max-age=60' });
    }

    // 0.15 Cloudflare Quick Tunnel API (Multi-Platform One-Click WAN)

    if (pathname === '/api/tunnel/status' && (req.method === 'GET' || req.method === 'HEAD')) {
      return jsonResponse(res, 200, tunnelManager.getStatus(), req.method === 'HEAD');
    }

    if ((pathname === '/api/tunnel/start' || pathname === '/api/tunnel/stop' || pathname === '/api/tunnel/toggle' || pathname === '/api/tunnel/restart') && req.method === 'POST') {
      const tunnelAuthHeader = req.headers['authorization'];
      const tunnelToken = (tunnelAuthHeader && tunnelAuthHeader.startsWith('Bearer ')) ? tunnelAuthHeader.slice(7).trim() : null;
      const tunnelSession = tunnelToken ? await DB.validateSession(tunnelToken) : null;
      if (!isAuthorizedAdminOrLocal(req, tunnelSession)) {
        return jsonResponse(res, 401, { ok: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu xác thực để điều khiển Tunnel' });
      }
      if (pathname === '/api/tunnel/stop') {
        const st = tunnelManager.stop();
        broadcastTunnelUpdate(st);
        return jsonResponse(res, 200, { ok: true, ...st });
      }
      try {
        let ipVersion = url.searchParams.get('ipVersion') || 'auto';
        let token = url.searchParams.get('token') || null;
        let hostname = url.searchParams.get('hostname') || null;
        let protocol = url.searchParams.get('protocol') || 'http2';
        try {
          const body = await parseBody(req);
          if (body) {
            if (body.ipVersion) ipVersion = body.ipVersion;
            if (body.token) token = body.token;
            if (body.hostname) hostname = body.hostname;
            if (body.protocol) protocol = body.protocol;
          }
        } catch (_) {}
        let st;
        if (pathname === '/api/tunnel/restart') {
          tunnelManager.stop();
          st = await tunnelManager.start(PORT, ipVersion, token, hostname, protocol);
        } else if (pathname === '/api/tunnel/toggle' && tunnelManager.status === 'running') {
          st = tunnelManager.stop();
        } else {
          st = await tunnelManager.start(PORT, ipVersion, token, hostname, protocol);
        }
        broadcastTunnelUpdate(st);
        return jsonResponse(res, 200, { ok: true, ...st });
      } catch (err) {
        return jsonResponse(res, 500, { ok: false, code: 'TUNNEL_OPERATION_FAILED', error: err.message, ...tunnelManager.getStatus() });
      }
    }

    // 0.2 Offline Vector SVG QR Code Generator (Zero external API dependency, Air-gapped & OWASP A10)

    if (pathname === '/api/qr' && req.method === 'GET') {
      let data = (url.searchParams.get('data') || '').trim();
      const hostHeader = req.headers['x-forwarded-host'] || req.headers['host'] || `127.0.0.1:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || 'http';
      if (!data) {
        data = `${proto}://${hostHeader}`.replace(/\/+$/, '');
      }

      if (Buffer.byteLength(data, 'utf8') > 367) {
        return jsonResponse(res, 400, { code: 'QR_DATA_TOO_LONG', error: 'data exceeds QR Version 12 capacity (367 bytes)' });
      }

      const svg = generateQrSvg(data, 180);
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Length': Buffer.byteLength(svg),
        'Cache-Control': 'public, max-age=300',
        ...buildSecurityHeaders(req)
      });
      return res.end(svg);
    }



    // 1. Auth: Register

    if (pathname === '/api/auth/register' && req.method === 'POST') {
      const { username, password, email } = await parseBody(req);
      const clientIp = getClientIp(req);
      const clientDevice = parseClientDevice(req.headers['user-agent']);
      try {
        const user = await DB.registerUser(username, password, email);
        const auth = await DB.authenticateUser(username, password);
        await DB.logAudit({
          action: 'AUTH_REGISTER',
          userId: user.id,
          username: user.username,
          clientIp,
          clientDevice,
          details: { status: 'success' }
        });
        return jsonResponse(res, 201, { success: true, token: auth.token, user: auth.user });
      } catch (err) {
        await DB.logAudit({
          action: 'AUTH_REGISTER_FAILED',
          username: username || 'Unknown',
          clientIp,
          clientDevice,
          details: { status: 'failed', reason: err.message }
        });
        return jsonResponse(res, 400, { success: false, message: err.message });
      }
    }



    // 2. Auth: Login (with 5-Strike Lockout & Progressive Delay — OWASP A04/A07)

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const { username, password } = await parseBody(req);
      const clientIp = getClientIp(req);
      const clientDevice = parseClientDevice(req.headers['user-agent']);
      const lockKey = securityShield.getLockoutKey(clientIp, `login:${String(username || '').trim().toLowerCase()}`);
      const lockState = securityShield.isLockedOut(lockKey);
      if (lockState.locked) {
        return jsonResponse(
          res,
          429,
          { success: false, code: 'AUTH_RATE_LIMITED', params: { retryAfter: lockState.remainingSec }, message: 'Quá nhiều lần đăng nhập sai. Vui lòng thử lại sau.' },
          false,
          { 'Retry-After': String(lockState.remainingSec) }
        );
      }

      const auth = await DB.authenticateUser(username, password);
      if (!auth) {
        const strike = securityShield.recordFailedAttempt(lockKey);
        await securityShield.progressiveDelay(strike.count);
        await DB.logAudit({
          action: strike.locked ? 'SECURITY_ALERT' : 'AUTH_LOGIN_FAILED',
          username: username || 'Unknown',
          clientIp,
          clientDevice,
          details: { status: 'failed', strikes: strike.count, locked: strike.locked }
        });
        if (strike.locked) {
          return jsonResponse(
            res,
            429,
            { success: false, code: 'AUTH_RATE_LIMITED', params: { retryAfter: strike.remainingSec }, message: 'Tài khoản tạm khóa 15 phút do nhập sai nhiều lần.' },
            false,
            { 'Retry-After': String(strike.remainingSec) }
          );
        }
        return jsonResponse(res, 401, { success: false, code: 'AUTH_INVALID_CREDENTIALS', message: 'Sai tên đăng nhập hoặc mật khẩu' });
      }

      securityShield.clearFailedAttempts(lockKey);
      await DB.logAudit({
        action: 'AUTH_LOGIN',
        userId: auth.user.id,
        username: auth.user.username,
        clientIp,
        clientDevice,
        details: { status: 'success', method: 'password' }
      });
      return jsonResponse(res, 200, { success: true, token: auth.token, user: auth.user });
    }



    // 2.45 Auth: Universal SSO Callback

    if (pathname === '/api/auth/sso/callback' && req.method === 'POST') {
      const { token } = await parseBody(req);
      const clientIp = getClientIp(req);
      const clientDevice = parseClientDevice(req.headers['user-agent']);
      if (!token) {
        return jsonResponse(res, 400, { success: false, code: 'AUTH_TOKEN_MISSING', message: 'Missing SSO token' });
      }

      let ssoUser = null;
      try {
        const { verifyUniversalToken } = require('./universal_sso');
        const ver = verifyUniversalToken(token);
        if (ver && (ver.sub || (ver.valid && ver.payload))) {
          ssoUser = ver.payload || ver;
        }
      } catch (_) { }

      if (!ssoUser) {
        const session = await DB.validateSession(token);
        if (session) {
          ssoUser = { sub: session.id, username: session.username, email: session.email, display_name: session.display_name };
        }
      }

      if (!ssoUser) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_TOKEN_INVALID', message: 'SSO token không hợp lệ hoặc đã hết hạn' });
      }

      const localUser = await DB.upsertLocalUserFromSSO({
        sub: ssoUser.sub || ssoUser.userId || ssoUser.id,
        username: ssoUser.username,
        email: ssoUser.email,
        display_name: ssoUser.displayName || ssoUser.display_name || ssoUser.username
      });
      const newSession = await DB.createSession(localUser.id);
      await DB.logAudit({
        action: 'AUTH_SSO_LOGIN',
        userId: localUser.id,
        username: localUser.username,
        clientIp,
        clientDevice,
        details: { status: 'success', method: 'universal_sso' }
      });
      return jsonResponse(res, 200, {
        success: true,
        token: newSession.token,
        user: { id: localUser.id, username: localUser.username, email: localUser.email, role: localUser.role }
      });
    }



    // 2.5 Auth: Google Sign-In (Cryptographic RS256 JWKS Verification)

    if (pathname === '/api/auth/google' && req.method === 'POST') {
      const { credential } = await parseBody(req);
      const clientIp = getClientIp(req);
      const clientDevice = parseClientDevice(req.headers['user-agent']);
      if (!credential) {
        return jsonResponse(res, 400, { success: false, code: 'AUTH_GOOGLE_CREDENTIAL_MISSING', message: 'Missing Google credential' });
      }

      try {
        const payload = await verifyGoogleIdToken(credential);
        const email = payload.email;
        const name = payload.name || (email ? email.split('@')[0] : 'Google User');

        if (!email) {
          return jsonResponse(res, 401, { success: false, code: 'AUTH_TOKEN_INVALID', message: 'Token không hợp lệ' });
        }

        const auth = await DB.googleAuth(email, name);
        await DB.logAudit({
          action: 'AUTH_GOOGLE',
          userId: auth.user.id,
          username: auth.user.username,
          clientIp,
          clientDevice,
          details: { status: 'success', email }
        });
        return jsonResponse(res, 200, { success: true, token: auth.token, user: auth.user });
      } catch (err) {
        await DB.logAudit({
          action: 'SECURITY_ALERT',
          username: 'GoogleOAuth',
          clientIp,
          clientDevice,
          details: { status: 'failed', reason: err.message }
        });
        return jsonResponse(res, 401, { success: false, code: 'AUTH_GOOGLE_INVALID', message: 'Xác thực Google ID token thất bại' });
      }
    }



    // 2.6 Auth: Google Configuration & Desktop Flow (RFC 8252)

    if (pathname === '/api/auth/google/config' && req.method === 'GET') {
      const creds = getGoogleCredentials();
      if (!creds) {
        return jsonResponse(res, 200, { success: false, configured: false });
      }

      return jsonResponse(res, 200, { success: true, configured: true, client_id: creds.clientId });
    }



    if ((pathname === '/api/auth/google/start' || pathname === '/api/auth/google/url') && req.method === 'GET') {
      const creds = getGoogleCredentials();
      if (!creds) {
        return jsonResponse(res, 500, {
          success: false,
          error: 'Chưa cấu hình Google OAuth. Đặt file client_secret.json vào thư mục data/'
        });
      }



      const sourceParam = url.searchParams.get('source') || url.searchParams.get('client') || 'desktop';
      const prefix = sourceParam.startsWith('mobile') ? 'mobile' : (sourceParam.startsWith('web') ? 'web' : 'desktop');
      const ticket = `${prefix}_${crypto.randomBytes(16).toString('hex')}`;



      if (!global.desktopAuthTickets) global.desktopAuthTickets = new Map();
      const nowTicketTs = Date.now();
      for (const [k, v] of global.desktopAuthTickets.entries()) {
        if (v && v.expiresAt && nowTicketTs > v.expiresAt) global.desktopAuthTickets.delete(k);
      }
      global.desktopAuthTickets.set(ticket, { status: 'pending', expiresAt: nowTicketTs + 300000 });



      const hostHeader = req.headers['host'] || `127.0.0.1:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const redirectUri = `${proto}://${hostHeader}/api/auth/google/callback`;



      const params = new URLSearchParams({
        client_id: creds.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        access_type: 'offline',
        prompt: 'consent select_account',
        state: ticket
      });
      const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
      return jsonResponse(res, 200, { success: true, auth_url: authUrl, ticket, redirect_uri: redirectUri });
    }



    if (pathname === '/api/auth/google/callback' && req.method === 'GET') {
      const code = url.searchParams.get('code');
      const ticket = url.searchParams.get('state');
      const error = url.searchParams.get('error');



      if (error || !code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', ...buildSecurityHeaders(req) });

        res.end(`<div style="background:#070D17;color:#EF4444;padding:32px;font-family:sans-serif;text-align:center;">

          <h2>Lỗi xác thực Google</h2>

          <p>${escapeHtml(error || 'Không nhận được mã ủy quyền từ Google')}</p>

        </div>`);
        return;
      }



      try {
        const creds = getGoogleCredentials();
        if (!creds) {
          throw new Error('Chưa cấu hình Google OAuth trong thư mục data/client_secret.json');
        }

        const hostHeader = req.headers['host'] || `127.0.0.1:${PORT}`;
        const proto = req.headers['x-forwarded-proto'] || 'http';
        const redirectUri = `${proto}://${hostHeader}/api/auth/google/callback`;



        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id: creds.clientId,
            client_secret: creds.clientSecret,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code'
          })
        });



        const tokenData = await tokenRes.json();
        if (!tokenData.id_token) {
          throw new Error(tokenData.error_description || 'Không thể đổi ID Token');
        }



        const parts = tokenData.id_token.split('.');
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
        const email = payload.email;
        const name = payload.name || email.split('@')[0];
        const auth = await DB.googleAuth(email, name);



        const state = ticket || '';
        const is_desktop = state.startsWith('desktop') || state === 'desktop';
        const is_mobile = state.startsWith('mobile') || state === 'mobile';
        const is_web = !is_desktop && !is_mobile;



        if (state && global.desktopAuthTickets && global.desktopAuthTickets.has(state)) {
          global.desktopAuthTickets.set(state, {
            status: 'success',
            token: auth.token,
            user: auth.user,
            expiresAt: Date.now() + 60000
          });
        }



        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });



        if (is_mobile) {
          const appScheme = 'meikovarelay';
          const deepLinkUrl = `${appScheme}://auth-success?token=${auth.token}&email=${encodeURIComponent(email)}`;

          res.end(`<!DOCTYPE html>

<html lang="vi">

<head>

  <meta charset="utf-8">

  <meta name="viewport" content="width=device-width, initial-scale=1">

  <title>Meikova Relay // Đã xác thực cho Mobile App</title>

  <style>

    body { background: #070D17; color: #22C55E; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 16px; box-sizing: border-box; text-align: center; }

    .card { background: rgba(15, 23, 42, 0.95); border: 1px solid rgba(34, 197, 94, 0.4); border-radius: 16px; padding: 32px 24px; box-shadow: 0 0 30px rgba(34, 197, 94, 0.2); max-width: 380px; width: 100%; }

    .badge { display: inline-block; padding: 4px 12px; border-radius: 9999px; background: rgba(34, 197, 94, 0.1); border: 1px solid rgba(34, 197, 94, 0.3); font-size: 0.75rem; color: #22C55E; margin-bottom: 14px; font-weight: 600; letter-spacing: 0.05em; }

    h2 { margin: 0 0 10px; font-size: 1.15rem; color: #F8FAFC; }

    p { color: #94A3B8; font-size: 0.875rem; line-height: 1.5; margin: 0 0 20px; }

    .actions { display: flex; flex-direction: column; gap: 10px; align-items: center; }

    .btn { display: inline-block; background: #22C55E; color: #070D17; font-weight: 700; font-size: 0.875rem; padding: 12px 28px; border-radius: 9999px; text-decoration: none; border: none; cursor: pointer; width: 85%; box-sizing: border-box; box-shadow: 0 0 16px rgba(34, 197, 94, 0.4); }

    .btn-ghost { background: rgba(255, 255, 255, 0.06); color: #94A3B8; box-shadow: none; border: 1px solid rgba(255, 255, 255, 0.1); }

  </style>

</head>

<body>

  <div class="card">

    <div class="badge">MOBILE APP // KẾT NỐI THÀNH CÔNG</div>

    <h2>ĐÃ ĐĂNG NHẬP GOOGLE</h2>

    <p>Chào mừng <strong>${escapeHtml(name)}</strong> (${escapeHtml(email)}).<br>Đã cấp phiên đăng nhập cho Meikova Relay Mobile.<br>Nhấn nút bên dưới để quay lại app.</p>

    <div class="actions">

      <a href="${deepLinkUrl}" class="btn">Mở lại Meikova Relay</a>

      <button class="btn btn-ghost" onclick="window.close()">Đóng tab</button>

    </div>

  </div>

  <script>

    setTimeout(() => { window.location.href = "${deepLinkUrl}"; }, 300);
    setTimeout(() => { try { window.close(); } catch(e) {} }, 2500);

  </script>

</body>

</html>`);

          return;
        }



        if (is_desktop) {
          // Ponytail: Desktop app retrieves token via poll. Do NOT set localStorage or cookie, and do NOT redirect to web app!

          res.end(`<!DOCTYPE html>

<html lang="vi">

<head>

  <meta charset="utf-8">

  <title>Xác thực thành công // Meikova Relay Desktop</title>

  <style>

    body { background: #070D17; color: #22C55E; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; text-align: center; }

    .card { background: rgba(15, 23, 42, 0.95); border: 1px solid rgba(34, 197, 94, 0.4); border-radius: 16px; padding: 36px 40px; box-shadow: 0 0 40px rgba(34, 197, 94, 0.2); max-width: 440px; }

    .badge { display: inline-block; padding: 5px 14px; border-radius: 9999px; background: rgba(34, 197, 94, 0.1); border: 1px solid rgba(34, 197, 94, 0.3); font-size: 0.75rem; color: #22C55E; margin-bottom: 14px; font-weight: 600; letter-spacing: 0.05em; }

    h2 { margin: 0 0 12px; font-size: 1.15rem; color: #F8FAFC; }

    p { color: #94A3B8; font-size: 0.85rem; line-height: 1.5; margin: 0 0 20px; }

    .btn-close { display: inline-block; background: #22C55E; color: #070D17; font-weight: 700; font-size: 0.8125rem; padding: 10px 26px; border-radius: 9999px; border: none; cursor: pointer; text-decoration: none; transition: all 0.2s ease; }

    .btn-close:hover { box-shadow: 0 0 16px rgba(34, 197, 94, 0.6); transform: scale(1.02); }

    .tip { margin-top: 14px; font-size: 0.75rem; color: #64748B; line-height: 1.5; }

    kbd { background: #1E293B; border: 1px solid rgba(255, 255, 255, 0.1); padding: 2px 6px; border-radius: 4px; color: #94A3B8; font-family: inherit; font-size: 0.6875rem; }

  </style>

</head>

<body>

  <div class="card">

    <div class="badge">DESKTOP APP // KẾT NỐI THÀNH CÔNG</div>

    <h2>ĐÃ ĐĂNG NHẬP GOOGLE</h2>

    <p>Tài khoản <strong>${escapeHtml(email)}</strong> đã kết nối với ứng dụng Desktop.<br>Bạn có thể đóng tab này và quay lại Meikova Relay.</p>

    <button type="button" id="close-btn" class="btn-close" onclick="attemptClose()">Đóng tab này</button>

    <div id="close-tip" class="tip">(Nếu trình duyệt chặn script đóng, hãy bấm <kbd>Ctrl + W</kbd>)</div>

  </div>

  <script>

    function attemptClose() {
      try { window.open('', '_self', ''); window.close(); } catch(e) {}

      try { window.close(); } catch(e) {}

      setTimeout(() => {
        const btn = document.getElementById("close-btn");
        if (btn) {
          btn.textContent = "Nhấn Ctrl + W để đóng tab";
          btn.style.background = "rgba(34, 197, 94, 0.12)";
          btn.style.color = "#22C55E";
          btn.style.border = "1px solid rgba(34, 197, 94, 0.3)";
        }
      }, 200);
    }

    setTimeout(attemptClose, 1500);

  </script>

</body>

</html>`);

          return;
        }



        // Web Browser Flow: set localStorage and redirect to '/'

        res.end(`<!DOCTYPE html>

<html lang="vi">

<head>

  <meta charset="utf-8">

  <title>Meikova Relay // Đăng nhập Google thành công</title>

  <style>

    body { background: #070D17; color: #F8FAFC; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }

    .card { background: #0F172A; border: 1px solid #1E293B; border-radius: 16px; padding: 36px 32px; text-align: center; max-width: 440px; box-shadow: 0 24px 60px rgba(0,0,0,0.8); }

    .badge { display: inline-flex; align-items: center; gap: 8px; color: #22C55E; font-size: 13px; font-weight: 600; letter-spacing: 0.05em; margin-bottom: 16px; background: rgba(34, 197, 94, 0.12); padding: 6px 14px; border-radius: 999px; }

    h2 { margin: 0 0 10px; font-size: 22px; font-weight: 600; }

    p { color: #94A3B8; font-size: 14px; line-height: 1.5; margin: 0 0 24px; }

    .dot { width: 8px; height: 8px; border-radius: 50%; background: #22C55E; display: inline-block; animation: pulse 1.5s infinite; }

    @keyframes pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.4; transform: scale(0.85); } }

  </style>

</head>

<body>

  <div class="card">

    <div class="badge"><span class="dot"></span> XÁC THỰC GOOGLE THÀNH CÔNG</div>

    <h2>Xin chào, ${escapeHtml(name)}</h2>

    <p>Đang chuyển hướng về bảng điều khiển Meikova Relay...</p>

  </div>

  <script>

    try { localStorage.setItem('meikova_relay_token', ${JSON.stringify(auth.token)}); } catch(e){}

    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage({ type: 'GOOGLE_AUTH_SUCCESS', token: ${JSON.stringify(auth.token)}, user: ${JSON.stringify(auth.user)} }, window.location.origin);
        setTimeout(function() { window.close(); }, 600);
      }
    } catch(e){}

    setTimeout(function() { window.location.href = '/'; }, 1500);

  </script>

</body>

</html>`);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });

        res.end(`<div style="background:#070D17;color:#EF4444;padding:32px;font-family:sans-serif;text-align:center;">

          <h2>Lỗi trao đổi mã với Google</h2>

          <p>${escapeHtml(err && err.message ? err.message : 'Unknown error')}</p>

        </div>`);
      }

      return;
    }



    if (pathname === '/api/auth/google/poll' && req.method === 'GET') {
      const ticket = url.searchParams.get('ticket');
      if (!ticket || !global.desktopAuthTickets || !global.desktopAuthTickets.has(ticket)) {
        return jsonResponse(res, 404, { success: false, message: 'Ticket không tồn tại hoặc đã hết hạn' });
      }

      const entry = global.desktopAuthTickets.get(ticket);
      if (entry.expiresAt && Date.now() > entry.expiresAt) {
        global.desktopAuthTickets.delete(ticket);
        return jsonResponse(res, 404, { success: false, message: 'Ticket không tồn tại hoặc đã hết hạn' });
      }
      if (entry.status === 'success') {
        global.desktopAuthTickets.delete(ticket);
        return jsonResponse(res, 200, { success: true, token: entry.token, user: entry.user });
      }

      return jsonResponse(res, 200, { success: false, status: 'pending' });
    }



    // Auth Middleware for protected endpoints

    const authHeader = req.headers['authorization'] || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const session = await DB.validateSession(token);



    // 3. Auth: Current User

    if (pathname === '/api/auth/me' && req.method === 'GET') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Chưa đăng nhập' });
      }

      return jsonResponse(res, 200, { success: true, user: session });
    }



    // 3.1 Auth: Refresh Token on User Activity (Sliding Session)

    if (pathname === '/api/auth/refresh' && req.method === 'POST') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_SESSION_EXPIRED', message: 'Phiên đăng nhập đã hết hạn' });
      }

      const refreshed = await DB.refreshSession(token);
      if (!refreshed) {
        return jsonResponse(res, 401, { success: false, message: 'Không thể làm mới phiên' });
      }

      return jsonResponse(res, 200, { success: true, token: refreshed.token, user: refreshed.user });
    }



    // 3.2 Auth: Logout

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      if (token) {
        try { require('./universal_sso').revokeUniversalToken(token); } catch (_) { }
        await DB.deleteSession(token);
        if (session) {
          await DB.logAudit({
            action: 'AUTH_LOGOUT',
            userId: session.id,
            username: session.username,
            clientIp: getClientIp(req),
            clientDevice: parseClientDevice(req.headers['user-agent'])
          });
        }
      }

      return jsonResponse(res, 200, { success: true });
    }



    // --- OFFLINE-FIRST SYNC ENDPOINTS ---

    // 3.1 Sync: Status check

    if (pathname === '/api/sync/status' && req.method === 'GET') {
      return jsonResponse(res, 200, {
        status: 'online',
        timestamp: Date.now(),
        is_authenticated: Boolean(session),
        user: session || null
      });
    }



    // 3.2 Sync: Pull latest cloud user configs & bookmarks

    if (pathname === '/api/sync/pull' && req.method === 'GET') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }

      const syncData = await DB.getUserSync(session.id);
      return jsonResponse(res, 200, {
        status: 'success',
        data: syncData
      });
    }



    // 3.3 Sync: Push pending local changes to cloud

    if (pathname === '/api/sync/push' && req.method === 'POST') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }

      const body = await parseBody(req);
      const result = await DB.saveUserSync(session.id, body || {});
      return jsonResponse(res, 200, {
        status: 'success',
        updated_at: result ? result.updated_at : Date.now(),
        data: result
      });
    }



    // 3.4 Auth Sync: Status check

    if (pathname === '/api/auth/sync/status' && req.method === 'GET') {
      const stats = await DB.getSyncStatus();
      return jsonResponse(res, 200, {
        success: true,
        status: 'online',
        ...stats,
        timestamp: Date.now()
      });
    }



    // 3.5 Auth Sync: Push local offline registrations to gateway

    if (pathname === '/api/auth/sync/push' && req.method === 'POST') {
      if (!isAuthorizedAdminOrLocal(req, session)) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu xác thực đồng bộ' });
      }
      const pendingQueue = await DB.getAuthSyncQueue('PENDING');
      const processed = [];
      for (const item of pendingQueue) {
        await DB.markAuthSyncStatus(item.id, 'SYNCED');
        processed.push(item.id);
      }

      return jsonResponse(res, 200, {
        success: true,
        synced_count: processed.length,
        processed_ids: processed
      });
    }



    // 3.6 Auth Sync: Pull/Link accounts from Gateway into Local

    if (pathname === '/api/auth/sync/gateway' && req.method === 'POST') {
      if (!isAuthorizedAdminOrLocal(req, session)) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu xác thực đồng bộ' });
      }
      const body = await parseBody(req);
      const accounts = Array.isArray(body?.accounts) ? body.accounts : (body?.account ? [body.account] : []);
      const results = [];
      for (const acc of accounts) {
        const resLink = await DB.linkGatewayAccount({
          email: acc.email,
          gatewayUserId: acc.gateway_user_id || acc.id || acc.sub,
          username: acc.username,
          displayName: acc.display_name || acc.name
        });
        results.push(resLink);
      }

      return jsonResponse(res, 200, {
        success: true,
        count: results.length,
        results
      });
    }



    // 4. Devices: List for logged-in user (or ALL hosts across all users for Superuser) with live active sessions

    if (pathname === '/api/devices' && req.method === 'GET') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }

      const isSuper = DB.isSuperuser(session);
      const rawDevices = await DB.getDevices(session.id, { includeAll: isSuper });
      const seenRoomIds = new Set();
      const devices = rawDevices.map(d => {
        seenRoomIds.add(d.room_id);
        const room = rooms.get(d.room_id);
        const isOnline = !!(room && room.hostWs && room.hostWs.readyState === WebSocket.OPEN);
        const activeSessions = (room && room.clients) ? Array.from(room.clients.values()).map(c => ({
          id: c.id,
          username: c.username || 'Khách (Ẩn danh)',
          clientIp: c.clientIp || '127.0.0.1',
          clientDevice: c.clientDevice || 'Trình duyệt Web',
          connectedAt: c.connectTime || Date.now()
        })) : [];

        // If DB had device marked online but host is absent or disconnected in memory, sync DB to offline
        if (!isOnline && d.is_online === 1) {
          DB.setDeviceOnlineStatus(d.room_id, false).catch(() => { });
        }

        return {
          ...d,
          is_online: isOnline ? 1 : 0,
          is_admin: (room && room.hostMeta && room.hostMeta.isAdmin !== undefined) ? Boolean(room.hostMeta.isAdmin) : Boolean(d.is_admin),
          host_config: (room && room.hostMeta && room.hostMeta.hostConfig) ? room.hostMeta.hostConfig : (d.host_config || {}),
          last_accessed: (room && room.lastAccessed) ? Math.max(Number(d.last_accessed || 0), room.lastAccessed) : Number(d.last_accessed || 0),
          group_name: d.group_name || 'Default',
          tags: Array.isArray(d.tags) ? d.tags : [],
          active_sessions: activeSessions,
          session_count: activeSessions.length
        };
      });

      // Superuser also sees any live connected host rooms in memory not yet persisted/linked in devices table
      if (isSuper) {
        for (const [liveRoomId, room] of rooms.entries()) {
          if (seenRoomIds.has(liveRoomId)) continue;
          const isOnline = !!(room && room.hostWs && room.hostWs.readyState === WebSocket.OPEN);
          if (!isOnline) continue;
          const activeSessions = (room && room.clients) ? Array.from(room.clients.values()).map(c => ({
            id: c.id,
            username: c.username || 'Khách (Ẩn danh)',
            clientIp: c.clientIp || '127.0.0.1',
            clientDevice: c.clientDevice || 'Trình duyệt Web',
            connectedAt: c.connectTime || Date.now()
          })) : [];
          const meta = room.hostMeta || {};
          devices.unshift({
            id: `live_${liveRoomId}`,
            user_id: null,
            machine_id: meta.machineId || null,
            device_name: meta.deviceName || `Host ${liveRoomId}`,
            room_id: liveRoomId,
            pin: room.pin || '',
            is_online: 1,
            last_seen: Date.now(),
            last_accessed: room.lastAccessed || Date.now(),
            os_info: meta.osInfo || 'Windows 64-bit',
            resolution: (meta.width && meta.height) ? `${meta.width}x${meta.height}` : '1920x1080',
            group_name: 'Live Unlinked',
            tags: [],
            is_admin: Boolean(meta.isAdmin),
            host_config: meta.hostConfig || {},
            notes: '',
            owner_username: null,
            owner_email: null,
            owner_display_name: null,
            active_sessions: activeSessions,
            session_count: activeSessions.length
          });
        }
      }

      return jsonResponse(res, 200, { success: true, is_superuser: isSuper, devices });
    }

    // 4.02 Per-(User, Device) Remembered Remote Session Settings
    if (pathname === '/api/user/device-settings' && req.method === 'GET') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }
      const roomId = (url.searchParams.get('roomId') || url.searchParams.get('room_id') || '').trim() || null;
      const machineId = (url.searchParams.get('machineId') || url.searchParams.get('machine_id') || '').trim() || null;
      if (!roomId && !machineId) {
        return jsonResponse(res, 400, { success: false, code: 'VALIDATION_FAILED', message: 'Thiếu roomId hoặc machineId' });
      }
      const record = await DB.getUserDeviceSettings(session.id, { roomId, machineId });
      return jsonResponse(res, 200, {
        success: true,
        found: Boolean(record),
        device_key: record ? record.device_key : (machineId || roomId),
        settings: record ? record.settings : {},
        updated_at: record ? record.updated_at : 0
      });
    }

    if (pathname === '/api/user/device-settings' && (req.method === 'PUT' || req.method === 'POST')) {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }
      const body = await parseBody(req);
      const roomId = String(body.roomId || body.room_id || '').trim() || null;
      const machineId = String(body.machineId || body.machine_id || '').trim() || null;
      const settings = (body.settings && typeof body.settings === 'object') ? body.settings : body;
      if (!roomId && !machineId) {
        return jsonResponse(res, 400, { success: false, code: 'VALIDATION_FAILED', message: 'Thiếu roomId hoặc machineId' });
      }
      const saved = await DB.saveUserDeviceSettings(session.id, { roomId, machineId, settings });
      return jsonResponse(res, 200, {
        success: Boolean(saved),
        device_key: saved ? saved.device_key : (machineId || roomId),
        settings: saved ? saved.settings : {},
        updated_at: saved ? saved.updated_at : Date.now()
      });
    }

    // 4.05 Devices: Update Group, Tags, Display Name, Notes & Metadata
    if ((pathname === '/api/devices/meta' || (pathname.startsWith('/api/devices/') && pathname.endsWith('/meta'))) && (req.method === 'POST' || req.method === 'PUT')) {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }
      const body = await parseBody(req);
      const targetId = body.deviceId || body.id || body.roomId || pathname.split('/')[3];
      if (!targetId) {
        return jsonResponse(res, 400, { success: false, code: 'VALIDATION_FAILED', message: 'Thiếu ID hoặc Room ID thiết bị' });
      }
      const ok = await DB.updateDeviceMeta(targetId, session.id, {
        deviceName: body.deviceName ?? body.device_name,
        groupName: body.groupName ?? body.group_name,
        tags: body.tags,
        notes: body.notes,
        hostConfig: body.hostConfig ?? body.host_config,
        allowAnyOwner: DB.isSuperuser(session)
      });
      await DB.logAudit({
        action: 'DEVICE_META_UPDATED',
        userId: session.id,
        username: session.username,
        clientIp: getClientIp(req),
        clientDevice: parseClientDevice(req.headers['user-agent']),
        roomId: body.roomId || targetId,
        targetDevice: body.deviceName || targetId,
        details: { groupName: body.groupName ?? body.group_name, tags: body.tags }
      });
      return jsonResponse(res, 200, { success: ok, message: ok ? 'Đã cập nhật thông tin nhóm & thẻ máy trạm' : 'Đã lưu nhãn cục bộ' });
    }



    // 4.1 Sessions: List active sessions for a specific room

    if (pathname.startsWith('/api/rooms/') && pathname.endsWith('/sessions') && req.method === 'GET') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }

      const parts = pathname.split('/');
      const roomId = parts[3];
      const room = rooms.get(roomId);
      const reqMachineId = req.headers['x-machine-id'] || null;
      const activeSessions = (room && room.clients) ? Array.from(room.clients.values()).map(c => ({
        id: c.id,
        username: c.username || 'Khách (Ẩn danh)',
        machineId: c.machineId || null,
        clientIp: c.clientIp || '127.0.0.1',
        clientDevice: c.clientDevice || 'Trình duyệt Web',
        connectedAt: c.connectTime || Date.now(),
        isSelf: Boolean(reqMachineId && c.machineId && c.machineId === reqMachineId)
      })) : [];
      return jsonResponse(res, 200, {
        success: true,
        roomId,
        sessions: activeSessions,
        count: activeSessions.length,
        isOnline: !!(room && room.hostWs && room.hostWs.readyState === WebSocket.OPEN)
      });
    }



    // 4.2 Sessions: Kill an active session

    if (pathname === '/api/sessions/kill' && req.method === 'POST') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }

      const body = await parseBody(req);
      const { roomId, sessionId } = body;
      if (!roomId || !sessionId) {
        return jsonResponse(res, 400, { success: false, code: 'VALIDATION_FAILED', message: 'Thiếu roomId hoặc sessionId' });
      }

      const room = rooms.get(roomId);
      if (!room || !room.clients || !room.clients.has(sessionId)) {
        return jsonResponse(res, 404, { success: false, code: 'RELAY_SESSION_NOT_FOUND', message: 'Phiên không tồn tại hoặc đã ngắt kết nối' });
      }

      const target = room.clients.get(sessionId);
      // Perform synchronous state eviction BEFORE async DB audit to avoid TOCTOU with reconnecting sessions
      clearClientDrain(target);
      const targetMachine = target.machineId || target.ws?.machineId;
      const hostMachine = room.hostMeta?.machineId;
      if (targetMachine && hostMachine) {
        removeRemoteEdge(targetMachine, hostMachine, sessionId);
      }
      room.clients.delete(sessionId);
      if (room.clientWs === target.ws) room.clientWs = null;
      if (room.clients.size === 0) room.isStreaming = false;
      if (target.ws && target.ws.readyState === WebSocket.OPEN) {
        try {
          target.ws.send(JSON.stringify({
            type: 'session_killed',
            message: `Phiên làm việc của bạn đã bị ngắt bởi ${session.username || session.email || 'người điều khiển khác'}.`
          }));
          target.ws.close(1000, 'Session terminated by admin');
        } catch (_) { }
      }
      broadcastSessionList(room);
      if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
        try {
          room.hostWs.send(JSON.stringify({
            type: 'client_disconnected',
            clientCount: room.clients.size,
            sessionId: sessionId,
            username: target.username
          }));
        } catch (_) { }
      }
      DB.logAudit({
        action: 'SESSION_KILLED',
        userId: session.id,
        username: session.username || session.email,
        clientIp: getClientIp(req),
        clientDevice: parseClientDevice(req.headers['user-agent']),
        roomId,
        targetDevice: room.hostMeta?.deviceName,
        targetOs: room.hostMeta?.osInfo,
        details: { killedSessionId: sessionId, killedUser: target.username, killedIp: target.clientIp }
      }).catch(() => { });

      return jsonResponse(res, 200, { success: true, message: 'Đã ngắt phiên kết nối thành công' });
    }



    // 5. Devices: Link a device to account

    if (pathname === '/api/devices/link' && req.method === 'POST') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }

      const { roomId, pin, deviceName, machineId, machine_id } = await parseBody(req);
      if (!roomId || !pin) {
        return jsonResponse(res, 400, { success: false, code: 'VALIDATION_FAILED', message: 'Thiếu Room ID hoặc PIN' });
      }

      await DB.upsertDevice({
        userId: session.id,
        machineId: machineId || machine_id || null,
        roomId,
        pin,
        deviceName: deviceName || 'Workstation'
      });
      await DB.logAudit({
        action: 'DEVICE_LINKED',
        userId: session.id,
        username: session.username,
        clientIp: getClientIp(req),
        clientDevice: parseClientDevice(req.headers['user-agent']),
        roomId,
        targetDevice: deviceName,
        details: { roomId, deviceName }
      });
      return jsonResponse(res, 200, { success: true, message: 'Đã liên kết thiết bị thành công' });
    }



    // 5.1 Devices: Delete a device

    if ((pathname.startsWith('/api/devices/') && req.method === 'DELETE') || (pathname === '/api/devices/delete' && req.method === 'POST')) {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }

      let deviceId = null;
      if (req.method === 'DELETE') {
        deviceId = pathname.replace('/api/devices/', '');
      } else {
        const body = await parseBody(req);
        deviceId = body.deviceId || body.id;
      }

      if (!deviceId) {
        return jsonResponse(res, 400, { success: false, code: 'VALIDATION_FAILED', message: 'Thiếu ID thiết bị' });
      }

      const ok = await DB.deleteDevice(deviceId, session.id, { allowAnyOwner: DB.isSuperuser(session) });
      if (ok) {
        await DB.logAudit({
          action: 'DEVICE_DELETED',
          userId: session.id,
          username: session.username,
          clientIp: getClientIp(req),
          clientDevice: parseClientDevice(req.headers['user-agent']),
          details: { deviceId }
        });
        return jsonResponse(res, 200, { success: true, message: 'Đã xóa máy trạm khỏi danh sách' });
      }

      return jsonResponse(res, 404, { success: false, code: 'RESOURCE_NOT_FOUND', message: 'Không tìm thấy máy trạm hoặc không có quyền xóa' });
    }



    // 5.5 Audit Logs: Query

    if (pathname === '/api/audit-logs' && req.method === 'GET') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }

      const limit = parseInt(url.searchParams.get('limit') || '50', 10);
      const offset = parseInt(url.searchParams.get('offset') || '0', 10);
      const action = url.searchParams.get('action') || null;
      const roomId = url.searchParams.get('roomId') || null;
      const search = url.searchParams.get('search') || null;



      const result = await DB.getAuditLogs({ limit, offset, action, roomId, search });
      return jsonResponse(res, 200, { success: true, ...result });
    }

    if (pathname === '/api/audit-logs/record' && req.method === 'POST') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }
      const body = await parseBody(req);
      const id = await DB.logAudit({
        action: String(body.action || 'CLIENT_ACTION').slice(0, 64),
        userId: session.id,
        username: session.username,
        clientIp: getClientIp(req),
        clientDevice: parseClientDevice(req.headers['user-agent']),
        roomId: body.roomId || null,
        targetDevice: body.targetDevice || null,
        targetOs: body.targetOs || null,
        details: body.details || {}
      });
      return jsonResponse(res, 200, { success: true, id });
    }



    // 5.6 Audit Logs: Export

    if (pathname === '/api/audit-logs/export' && req.method === 'GET') {
      if (!session) {
        return jsonResponse(res, 401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Yêu cầu đăng nhập' });
      }

      const format = url.searchParams.get('format') || 'csv';
      const action = url.searchParams.get('action') || null;
      const roomId = url.searchParams.get('roomId') || null;
      const search = url.searchParams.get('search') || null;
      const { logs } = await DB.getAuditLogs({ limit: 5000, offset: 0, action, roomId, search });



      if (format === 'json') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="meikova-relay-audit-logs.json"'
        });
        return res.end(JSON.stringify(logs, null, 2));
      }



      const headers = ['ID', 'Thời gian', 'Hành động', 'Người dùng', 'IP Nguồn', 'Thiết bị Nguồn', 'Room ID', 'Máy đích', 'HĐH Đích', 'Chi tiết'];
      const rows = logs.map(l => [
        l.id,
        new Date(l.timestamp).toLocaleString('vi-VN'),
        `"${(l.action || '').replace(/"/g, '""')}"`,
        `"${(l.username || '').replace(/"/g, '""')}"`,
        l.client_ip,
        `"${(l.client_device || '').replace(/"/g, '""')}"`,
        l.room_id || '',
        `"${(l.target_device || '').replace(/"/g, '""')}"`,
        `"${(l.target_os || '').replace(/"/g, '""')}"`,
        `"${(l.details || '').replace(/"/g, '""')}"`
      ].join(','));
      const csvContent = '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="meikova-relay-audit-logs.csv"'
      });
      return res.end(csvContent);
    }



    // 5.9 Download: Host Configuration (Dynamic SSOT with full 28-parameter support)
    function extractHostConfigFromUrl(targetUrl, currentSession, request) {
      const origin = `${request.headers['x-forwarded-proto'] || 'http'}://${request.headers.host}`;
      const account = targetUrl.searchParams.get('account') || (currentSession ? currentSession.username : 'User');
      const userIdParam = targetUrl.searchParams.get('userId') || targetUrl.searchParams.get('user_id') || (currentSession ? currentSession.id : '');
      const relayWs = targetUrl.searchParams.get('relay') || origin.replace(/^http/, 'ws');
      const deviceName = targetUrl.searchParams.get('name') || targetUrl.searchParams.get('deviceName') || targetUrl.searchParams.get('device_name') || '';
      const sanitizeToken = (val, maxLen = 64) => String(val || '').replace(/[^A-Za-z0-9._:@/-]/g, '').slice(0, maxLen);
      const roomId = sanitizeToken(targetUrl.searchParams.get('room') || targetUrl.searchParams.get('roomId') || targetUrl.searchParams.get('room_id') || '', 48);
      const pin = sanitizeToken(targetUrl.searchParams.get('pin') || '', 32);
      const permPin = sanitizeToken(targetUrl.searchParams.get('permPin') || targetUrl.searchParams.get('perm_pin') || '', 32);

      let fps = 0;
      if (targetUrl.searchParams.has('fps')) {
        fps = parseInt(targetUrl.searchParams.get('fps'), 10) || 0;
      } else if (targetUrl.searchParams.has('fpsLimit')) {
        fps = parseInt(targetUrl.searchParams.get('fpsLimit'), 10) || 0;
      } else if (targetUrl.searchParams.has('fps_limit')) {
        fps = parseInt(targetUrl.searchParams.get('fps_limit'), 10) || 0;
      }

      let quality = 75;
      const rawQuality = targetUrl.searchParams.get('quality');
      if (rawQuality) {
        if (rawQuality === 'auto_sync' || rawQuality === 'balanced') quality = 75;
        else if (rawQuality === 'native_1to1' || rawQuality === 'crisp_2k_4k') quality = 95;
        else if (rawQuality === 'ultra_120') quality = 80;
        else {
          const qNum = parseInt(rawQuality, 10);
          if (!isNaN(qNum) && qNum >= 10 && qNum <= 100) quality = qNum;
        }
      }

      const preset = targetUrl.searchParams.get('preset') || 'balanced';
      const streamMode = targetUrl.searchParams.get('streamMode') || targetUrl.searchParams.get('stream_mode') || 'adaptive_vfr';
      const resolution = targetUrl.searchParams.get('resolution') || '0x0';
      const colorFilter = targetUrl.searchParams.get('colorFilter') || targetUrl.searchParams.get('color_filter') || 'normal';
      const uncapped = targetUrl.searchParams.get('uncapped') === '1' || targetUrl.searchParams.get('uncappedFps') === '1' || targetUrl.searchParams.get('uncapped_fps') === '1' || fps === 0;
      const dpiAware = targetUrl.searchParams.get('dpiAware') !== '0' && targetUrl.searchParams.get('dpi_aware') !== '0';
      const keepAwake = targetUrl.searchParams.get('keepAwake') !== '0' && targetUrl.searchParams.get('antiSleep') !== '0' && targetUrl.searchParams.get('keep_awake') !== '0';
      const autoWakeup = targetUrl.searchParams.get('autoWakeup') === '1' || targetUrl.searchParams.get('auto_wakeup') === '1' || (Boolean(targetUrl.searchParams.get('autoWakeup')) && targetUrl.searchParams.get('autoWakeup') !== '0');
      const autoWakeupTime = targetUrl.searchParams.get('autoWakeupTime') || targetUrl.searchParams.get('auto_wakeup_time') || (targetUrl.searchParams.get('autoWakeup') && targetUrl.searchParams.get('autoWakeup').includes(':') ? targetUrl.searchParams.get('autoWakeup') : '08:00');
      const autoLock = targetUrl.searchParams.get('autoLockDisconnect') === '1' || targetUrl.searchParams.get('autoLock') === '1' || targetUrl.searchParams.get('auto_lock_on_disconnect') === '1';
      const idleSaver = targetUrl.searchParams.get('idleFpsSaver') === '1' || targetUrl.searchParams.get('idleSaver') === '1' || targetUrl.searchParams.get('idle_fps_saver') === '1';
      const blockInput = targetUrl.searchParams.get('blockInput') === '1' || targetUrl.searchParams.get('block_input') === '1';
      const curtain = targetUrl.searchParams.get('curtain') === '1' || targetUrl.searchParams.get('privacyCurtain') === '1' || targetUrl.searchParams.get('privacy_curtain') === '1';
      const stealth = targetUrl.searchParams.get('stealth') === '1' || targetUrl.searchParams.get('stealthMode') === '1' || targetUrl.searchParams.get('stealth_mode') === '1';
      const service = targetUrl.searchParams.get('service') === '1' || targetUrl.searchParams.get('serviceMode') === '1' || targetUrl.searchParams.get('service_mode') === '1';
      const admin = targetUrl.searchParams.get('admin') === '1' || targetUrl.searchParams.get('requireAdmin') === '1' || targetUrl.searchParams.get('admin_elevated') === '1';
      const autostart = targetUrl.searchParams.get('autostart') !== '0';
      const autoUpdate = targetUrl.searchParams.get('autoUpdate') !== '0' && targetUrl.searchParams.get('auto_update') !== '0';
      const virtualAudio = targetUrl.searchParams.get('virtualAudio') !== '0' && targetUrl.searchParams.get('virtual_audio') !== '0';
      const imageClipboard = targetUrl.searchParams.get('imageClipboard') !== '0' && targetUrl.searchParams.get('image_clipboard') !== '0';
      const networkQos = targetUrl.searchParams.get('networkQos') !== '0' && targetUrl.searchParams.get('network_qos') !== '0';
      const qosLevelRaw = sanitizeToken(targetUrl.searchParams.get('qosLevel') || targetUrl.searchParams.get('qos_priority_level') || (networkQos ? 'max' : 'off'), 16).toLowerCase();
      const qosPriorityLevel = ['off', 'balanced', 'max'].includes(qosLevelRaw) ? qosLevelRaw : (networkQos ? 'max' : 'off');
      const closeToTray = targetUrl.searchParams.get('closeToTray') !== '0';
      const audioEnabled = targetUrl.searchParams.get('audio') !== '0';
      const headless = targetUrl.searchParams.get('headless') === '1' || targetUrl.searchParams.get('silent') === '1' || targetUrl.searchParams.get('mode') === 'headless' || targetUrl.searchParams.get('tray') === '0' || stealth || service;

      return {
        origin,
        relay: relayWs,
        account,
        user_id: userIdParam,
        device_name: deviceName,
        room_id: roomId,
        pin: permPin || pin,
        perm_pin: permPin,
        fps: fps,
        quality: quality,
        preset: preset,
        stream_mode: streamMode,
        resolution: resolution,
        color_filter: colorFilter,
        uncapped: uncapped,
        dpi_aware: dpiAware,
        keep_awake: keepAwake,
        auto_wakeup: autoWakeup,
        auto_wakeup_time: autoWakeupTime,
        auto_lock_on_disconnect: autoLock,
        idle_fps_saver: idleSaver,
        block_input: blockInput,
        privacy_curtain: curtain,
        stealth_mode: stealth,
        service_mode: service,
        admin_elevated: admin,
        autostart: autostart,
        auto_update: autoUpdate,
        virtual_audio: virtualAudio,
        image_clipboard: imageClipboard,
        network_qos: networkQos && qosPriorityLevel !== 'off',
        qos_priority_level: networkQos ? qosPriorityLevel : 'off',
        close_to_tray: closeToTray,
        audio_enabled: audioEnabled,
        headless: headless
      };
    }

    if ((pathname === '/api/download/custom-config.json' || pathname === '/api/download/config.json') && req.method === 'GET') {
      const cfg = extractHostConfigFromUrl(url, session, req);
      const outputCfg = {
        relay: cfg.relay,
        account: cfg.account,
        user_id: cfg.user_id,
        device_name: cfg.device_name || 'Workstation',
        room_id: cfg.room_id || `RD-${crypto.randomInt(1000, 10000)}`,
        pin: cfg.pin || String(crypto.randomInt(100000, 1000000)),
        perm_pin: cfg.perm_pin || '',
        fps: cfg.fps,
        quality: cfg.quality,
        preset: cfg.preset,
        stream_mode: cfg.stream_mode,
        resolution: cfg.resolution,
        color_filter: cfg.color_filter,
        uncapped: cfg.uncapped,
        dpi_aware: cfg.dpi_aware,
        keep_awake: cfg.keep_awake,
        auto_wakeup: cfg.auto_wakeup,
        auto_wakeup_time: cfg.auto_wakeup_time,
        auto_lock_on_disconnect: cfg.auto_lock_on_disconnect,
        idle_fps_saver: cfg.idle_fps_saver,
        block_input: cfg.block_input,
        privacy_curtain: cfg.privacy_curtain,
        stealth_mode: cfg.stealth_mode,
        service_mode: cfg.service_mode,
        admin_elevated: cfg.admin_elevated,
        autostart: cfg.autostart,
        auto_update: cfg.auto_update,
        virtual_audio: cfg.virtual_audio,
        image_clipboard: cfg.image_clipboard,
        network_qos: cfg.network_qos,
        qos_priority_level: cfg.qos_priority_level,
        close_to_tray: cfg.close_to_tray,
        audio_enabled: cfg.audio_enabled,
        headless: cfg.headless
      };
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="config.json"',
        'Cache-Control': 'no-cache'
      });
      return res.end(JSON.stringify(outputCfg, null, 2));
    }

    // 6. Download: Pre-configured Setup Batch Script (SSOT 28-param with CLI parser %*)
    if (pathname === '/api/download/setup.bat' && req.method === 'GET') {
      const cfg = extractHostConfigFromUrl(url, session, req);
      const setupTargetVer = await resolveLatestPublishedReleaseVersion();
      const pendingBuildNotice = (setupTargetVer !== APP_VERSION)
        ? `echo [i] Ban v${APP_VERSION} dang duoc GitHub dong goi - se cai ban moi nhat hien co v${setupTargetVer} (tu cap nhat khi xong).\r\n`
        : '';
      const batContent = `@echo off
setlocal DisableDelayedExpansion
title Meikova Relay Host - Cai dat may tram tu dong
chcp 65001 >nul 2>&1

set "SCRIPT_DIR=%~dp0"
set "ADMIN_BASE=%ProgramData%"
if "%ADMIN_BASE%"=="" set "ADMIN_BASE=C:\\ProgramData"
set "ADMIN_DIR=%ADMIN_BASE%\\MeikovaRelayHost"
set "TARGET_DIR=%LOCALAPPDATA%\\MeikovaRelayHost"
set "HEADLESS_MODE=${cfg.headless ? '1' : '0'}"
set "DO_UNINSTALL=0"
set "SKIP_DOWNLOAD=0"
for %%A in (%*) do (
    if /i "%%~A"=="/gui" set "HEADLESS_MODE=0"
    if /i "%%~A"=="--gui" set "HEADLESS_MODE=0"
    if /i "%%~A"=="/tray" set "HEADLESS_MODE=0"
    if /i "%%~A"=="--tray" set "HEADLESS_MODE=0"
    if /i "%%~A"=="/silent" set "HEADLESS_MODE=1"
    if /i "%%~A"=="-s" set "HEADLESS_MODE=1"
    if /i "%%~A"=="/s" set "HEADLESS_MODE=1"
    if /i "%%~A"=="--headless" set "HEADLESS_MODE=1"
    if /i "%%~A"=="/headless" set "HEADLESS_MODE=1"
    if /i "%%~A"=="--service" set "HEADLESS_MODE=1"
    if /i "%%~A"=="/service" set "HEADLESS_MODE=1"
    if /i "%%~A"=="--no-tray" set "HEADLESS_MODE=1"
    if /i "%%~A"=="/no-tray" set "HEADLESS_MODE=1"
    if /i "%%~A"=="--uninstall" set "DO_UNINSTALL=1"
    if /i "%%~A"=="/uninstall" set "DO_UNINSTALL=1"
    if /i "%%~A"=="--offline" set "SKIP_DOWNLOAD=1"
    if /i "%%~A"=="--no-download" set "SKIP_DOWNLOAD=1"
    if /i "%%~A"=="--skip-download" set "SKIP_DOWNLOAD=1"
)

if "%DO_UNINSTALL%"=="1" goto :DO_UNINSTALL_FLOW

set "APP_FLAGS="
set "HEADLESS_BOOL=false"
if "%HEADLESS_MODE%"=="1" (
    set "APP_FLAGS=--service"
    set "HEADLESS_BOOL=true"
) else (
    set "APP_FLAGS=--gui"
    set "HEADLESS_BOOL=false"
)

if not exist "%TARGET_DIR%" mkdir "%TARGET_DIR%"
cd /d "%TARGET_DIR%"

echo ==============================================================
echo        MEIKOVA RELAY ENTERPRISE - TU DONG LIEN KET MAY TRAM
echo ==============================================================
echo Tai khoan lien ket: ${cfg.account}
echo Relay Server:       ${cfg.relay}
echo.

echo [1/4] Don dep ma nguon legacy va tam dung dich vu cu (neu co)...
sc.exe query MeikovaRelayService >nul 2>&1
if not errorlevel 1 (
    net session >nul 2>&1
    if not errorlevel 1 (
        echo [*] Phat hien MeikovaRelayService dang cai dat - tam dung dich vu truoc khi cap nhat...
        sc.exe failure MeikovaRelayService reset= 0 actions= "" >nul 2>&1
        sc.exe stop MeikovaRelayService >nul 2>&1
        powershell -ExecutionPolicy Bypass -Command "Stop-Service -Name MeikovaRelayService -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 600"
        taskkill.exe /F /IM MeikovaRelayService.exe /T >nul 2>&1
        taskkill.exe /F /IM MeikovaRelayHost.exe /T >nul 2>&1
    )
)
powershell -ExecutionPolicy Bypass -Command "Get-ChildItem -Path '%TARGET_DIR%' -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in '.py','.pyc','.pyw' } | Remove-Item -Force -ErrorAction SilentlyContinue; if (Test-Path '%TARGET_DIR%\\__pycache__') { Remove-Item -Path '%TARGET_DIR%\\__pycache__' -Recurse -Force -ErrorAction SilentlyContinue }"

echo [2/4] Kiem tra va cap nhat ban Standalone Desktop (v${setupTargetVer})...
${pendingBuildNotice}powershell -ExecutionPolicy Bypass -Command "Stop-Process -Name MeikovaRelayHost -Force -ErrorAction SilentlyContinue; Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'gui_agent\\.py' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 600"

set "NEED_DL=1"
set "CUR_VER="
if exist "%TARGET_DIR%\\.installed_version" set /p CUR_VER=<"%TARGET_DIR%\\.installed_version"
if not exist "%TARGET_DIR%\\MeikovaRelayHost.exe" goto :CHECK_EXISTING_DONE
set "CHK_TARGET=%TARGET_DIR%\\MeikovaRelayHost.exe"
call :CHECK_PYINSTALLER_EXE
if not errorlevel 1 goto :EXISTING_EXE_OK
echo [!] Phat hien file MeikovaRelayHost.exe hien tai bi hong hoac tai do. Se tai lai...
del /f /q "%TARGET_DIR%\\MeikovaRelayHost.exe" >nul 2>&1
del /f /q "%TARGET_DIR%\\.installed_version" >nul 2>&1
goto :CHECK_EXISTING_DONE

:EXISTING_EXE_OK
if "%CUR_VER%"=="${setupTargetVer}" set "NEED_DL=0"
:CHECK_EXISTING_DONE

if "%SKIP_DOWNLOAD%"=="1" (
    echo [i] Che do offline --skip-download - Bo qua tai mang, su dung file .exe dang co.
    goto :AFTER_EXE_DL
)

if "%NEED_DL%"=="0" (
    echo [OK] Da co san phien ban moi nhat v${setupTargetVer} - Bo qua tai lai!
    goto :AFTER_EXE_DL
)

if not "%HTTPS_PROXY%"=="" goto :SKIP_AUTO_PROXY
for /f "usebackq delims=" %%P in (\`powershell -NoProfile -ExecutionPolicy Bypass -Command "$found=''; Get-ChildItem 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -like 'S-1-5-21-*' -and $_.PSChildName -notlike '*_Classes' } | ForEach-Object { if (-not $found) { $v = Get-ItemProperty (Join-Path $_.PSPath 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings') -ErrorAction SilentlyContinue; if ($v -and $v.ProxyEnable -eq 1 -and $v.ProxyServer) { $p = [string]$v.ProxyServer; if ($p -match 'https=([^;]+)') { $p = $Matches[1] } elseif ($p -match 'http=([^;]+)') { $p = $Matches[1] }; $p = $p.Trim(); if ($p -and $p -notmatch '://') { $p = 'http://' + $p }; $found = $p } } }; if ($found) { Write-Output $found }"\`) do (
    set "HTTP_PROXY=%%P"
    set "HTTPS_PROXY=%%P"
    echo [i] Tu dong ke thua Proxy cong ty tu tai khoan dang nhap: %%P
)
:SKIP_AUTO_PROXY

if exist "%TARGET_DIR%\\MeikovaRelayHost.exe.new" del /f /q "%TARGET_DIR%\\MeikovaRelayHost.exe.new" >nul 2>&1
echo [*] Dang tai MeikovaRelayHost.exe v${setupTargetVer} (~115MB)... Vui long cho tai xong 100%%, KHONG nhan Ctrl+C!
where curl.exe >nul 2>&1
if errorlevel 1 goto :PS_DL
curl.exe -L --progress-bar --fail --connect-timeout 15 --speed-time 25 --speed-limit 10240 --retry 1 -A "MeikovaRelaySetup/${setupTargetVer}" "${cfg.origin}/api/download/MeikovaRelayHost.exe?tag=v${setupTargetVer}" -o "%TARGET_DIR%\\MeikovaRelayHost.exe.new"
if errorlevel 1 (
    echo [!] curl.exe khong tai duoc - thu lai bang PowerShell ho tro Proxy/CA cong ty...
    del /f /q "%TARGET_DIR%\\MeikovaRelayHost.exe.new" >nul 2>&1
    goto :PS_DL
)
goto :VERIFY_EXE_DL

:PS_DL
powershell -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; try { $req = [Net.HttpWebRequest]::Create('${cfg.origin}/api/download/MeikovaRelayHost.exe?tag=v${setupTargetVer}'); $req.UserAgent = 'MeikovaRelaySetup/${setupTargetVer}'; if ($env:HTTPS_PROXY) { $req.Proxy = New-Object Net.WebProxy($env:HTTPS_PROXY) }; $req.Timeout = 15000; $req.ReadWriteTimeout = 25000; $resp = $req.GetResponse(); $in = $resp.GetResponseStream(); $out = [IO.File]::Create((Join-Path $env:TARGET_DIR 'MeikovaRelayHost.exe.new')); try { $in.CopyTo($out) } finally { $out.Close(); $in.Close(); $resp.Close() } } catch { Write-Host ('[!] Khong the tai ban moi (' + $_.Exception.Message + ') -> se dung file .exe dang co.'); exit 1 }"
if errorlevel 1 (
    del /f /q "%TARGET_DIR%\\MeikovaRelayHost.exe.new" >nul 2>&1
    goto :AFTER_EXE_DL
)

:VERIFY_EXE_DL
if not exist "%TARGET_DIR%\\MeikovaRelayHost.exe.new" goto :AFTER_EXE_DL
set "CHK_TARGET=%TARGET_DIR%\\MeikovaRelayHost.exe.new"
call :CHECK_PYINSTALLER_EXE
if errorlevel 1 (
    del /f /q "%TARGET_DIR%\\MeikovaRelayHost.exe.new" >nul 2>&1
    echo [!] File tai ve chua day du hoac bi hong, giu lai va chay file .exe hien co.
    goto :AFTER_EXE_DL
)
move /y "%TARGET_DIR%\\MeikovaRelayHost.exe.new" "%TARGET_DIR%\\MeikovaRelayHost.exe" >nul 2>&1
if errorlevel 1 (
    powershell -ExecutionPolicy Bypass -Command "Stop-Process -Name MeikovaRelayHost -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 900"
    move /y "%TARGET_DIR%\\MeikovaRelayHost.exe.new" "%TARGET_DIR%\\MeikovaRelayHost.exe" >nul 2>&1
)
if errorlevel 1 (
    del /f /q "%TARGET_DIR%\\MeikovaRelayHost.exe.new" >nul 2>&1
    echo [!] Khong the ghi de MeikovaRelayHost.exe vi tien trinh dang bi khoa. Giu nguyen phien ban cu.
    goto :AFTER_EXE_DL
)
>"%TARGET_DIR%\\.installed_version" echo ${setupTargetVer}
echo [OK] Da cap nhat thanh cong len phien ban v${setupTargetVer}!
:AFTER_EXE_DL

set "USE_STANDALONE=0"
if not exist "%TARGET_DIR%\\MeikovaRelayHost.exe" goto :TRY_LOCAL_SCRIPT_EXE
set "CHK_TARGET=%TARGET_DIR%\\MeikovaRelayHost.exe"
call :CHECK_PYINSTALLER_EXE
if not errorlevel 1 (
    set "USE_STANDALONE=1"
    goto :CHECK_STANDALONE_DONE
)

:TRY_LOCAL_SCRIPT_EXE
if not exist "%SCRIPT_DIR%MeikovaRelayHost.exe" goto :TRY_PROGRAMDATA_EXE
set "CHK_TARGET=%SCRIPT_DIR%MeikovaRelayHost.exe"
call :CHECK_PYINSTALLER_EXE
if errorlevel 1 goto :TRY_PROGRAMDATA_EXE
echo [i] Tim thay MeikovaRelayHost.exe cung thu muc voi setup.bat - Dang su dung ban nay...
copy /y "%SCRIPT_DIR%MeikovaRelayHost.exe" "%TARGET_DIR%\\MeikovaRelayHost.exe" >nul 2>&1
if exist "%TARGET_DIR%\\MeikovaRelayHost.exe" (
    set "USE_STANDALONE=1"
    goto :CHECK_STANDALONE_DONE
)

:TRY_PROGRAMDATA_EXE
if not exist "%ADMIN_DIR%\\MeikovaRelayHost.exe" goto :TRY_USER_PROFILES_EXE
set "CHK_TARGET=%ADMIN_DIR%\\MeikovaRelayHost.exe"
call :CHECK_PYINSTALLER_EXE
if errorlevel 1 goto :TRY_USER_PROFILES_EXE
echo [i] Tim thay MeikovaRelayHost.exe dang co trong %ADMIN_DIR% - Dang su dung ban nay...
copy /y "%ADMIN_DIR%\\MeikovaRelayHost.exe" "%TARGET_DIR%\\MeikovaRelayHost.exe" >nul 2>&1
if exist "%TARGET_DIR%\\MeikovaRelayHost.exe" (
    set "USE_STANDALONE=1"
    goto :CHECK_STANDALONE_DONE
)

:TRY_USER_PROFILES_EXE
set "FOUND_PROFILE_EXE="
for /f "usebackq delims=" %%F in (\`powershell -NoProfile -ExecutionPolicy Bypass -Command "$root = if ($env:MEIKOVA_USERS_ROOT) { $env:MEIKOVA_USERS_ROOT } else { Join-Path $env:SystemDrive 'Users' }; Get-ChildItem -Path (Join-Path $root '*\\AppData\\Local\\MeikovaRelayHost\\MeikovaRelayHost.exe') -File -ErrorAction SilentlyContinue | Where-Object { $_.Length -ge 20000000 } | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName"\`) do set "FOUND_PROFILE_EXE=%%F"
if "%FOUND_PROFILE_EXE%"=="" goto :CHECK_STANDALONE_DONE
set "CHK_TARGET=%FOUND_PROFILE_EXE%"
call :CHECK_PYINSTALLER_EXE
if errorlevel 1 goto :CHECK_STANDALONE_DONE
echo [i] Tim thay MeikovaRelayHost.exe trong thu muc nguoi dung khac: %FOUND_PROFILE_EXE%
copy /y "%FOUND_PROFILE_EXE%" "%TARGET_DIR%\\MeikovaRelayHost.exe" >nul 2>&1
if exist "%TARGET_DIR%\\MeikovaRelayHost.exe" set "USE_STANDALONE=1"

:CHECK_STANDALONE_DONE

if "%USE_STANDALONE%"=="1" (
    echo [OK] Ban Standalone Desktop san sang hoat dong - Khong can Python
    goto :WRITE_CONFIG
)

if "%SKIP_DOWNLOAD%"=="1" (
    echo [LOI] Che do --offline khong tim thay file MeikovaRelayHost.exe hop le tren may.
    echo [i] Hay dat file MeikovaRelayHost.exe canh file setup.bat hoac trong %TARGET_DIR% roi chay lai.
    exit /b 1
)

echo [*] Khong the tai ban Standalone. Chuyen sang che do chay qua Python...
where python >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo [*] Python chua duoc cai dat tren may nay.
    echo Dang cai dat Python qua winget...
    winget install Python.Python.3.13 --silent --accept-source-agreements --accept-package-agreements >nul 2>&1
)

echo Dang tai goi ma nguon Host Agent tu Relay Server...
powershell -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; if ($env:HTTPS_PROXY) { [Net.WebRequest]::DefaultWebProxy = New-Object Net.WebProxy($env:HTTPS_PROXY); [Net.WebRequest]::DefaultWebProxy.Credentials = [Net.CredentialCache]::DefaultNetworkCredentials }; try { (New-Object Net.WebClient).DownloadFile('${cfg.origin}/api/download/agent-package.zip', '%TARGET_DIR%\\agent-package.zip') } catch {}"
if not exist "%TARGET_DIR%\\agent-package.zip" goto :DOWNLOAD_FAIL
powershell -ExecutionPolicy Bypass -Command "Expand-Archive -Path '%TARGET_DIR%\\agent-package.zip' -DestinationPath '%TARGET_DIR%' -Force"
del /f /q "%TARGET_DIR%\\agent-package.zip" >nul 2>&1
if exist "%TARGET_DIR%\\host_agent" powershell -ExecutionPolicy Bypass -Command "Copy-Item -Path '%TARGET_DIR%\\host_agent\\*' -Destination '%TARGET_DIR%' -Recurse -Force -ErrorAction SilentlyContinue"

if exist "%TARGET_DIR%\\requirements.txt" (
    python -m pip install -r "%TARGET_DIR%\\requirements.txt" --quiet >nul 2>&1
) else (
    python -m pip install websockets Pillow pystray pywebview --quiet >nul 2>&1
)
goto :WRITE_CONFIG

:DOWNLOAD_FAIL
echo [LOI] Khong the tai goi agent tu ${cfg.origin}. Vui long kiem tra ket noi mang.
pause
exit /b 1

:WRITE_CONFIG
echo [3/4] Ghi cau hinh lien ket (28 tham so chuan)...
set "CONF_ROOM=${cfg.room_id}"
if "%CONF_ROOM%"=="" set "CONF_ROOM=RD-%RANDOM%"
set "CONF_PIN=${cfg.pin}"
if "%CONF_PIN%"=="" for /f "usebackq delims=" %%P in (\`powershell -NoProfile -Command "$b=New-Object byte[] 4;[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b);$v=[BitConverter]::ToUInt32($b,0);[int64]($v-[Math]::Floor($v/90000000)*90000000+10000000)"\`) do set "CONF_PIN=%%P"
if "%CONF_PIN%"=="" set "CONF_PIN=%RANDOM%%RANDOM%"
set "CONF_NAME=${cfg.device_name}"
if "%CONF_NAME%"=="" set "CONF_NAME=%COMPUTERNAME%"

(
echo {
echo   "relay": "${cfg.relay}",
echo   "account": "${cfg.account}",
echo   "user_id": "${cfg.user_id}",
echo   "device_name": "%CONF_NAME%",
echo   "room_id": "%CONF_ROOM%",
echo   "pin": "%CONF_PIN%",
echo   "perm_pin": "${cfg.perm_pin}",
echo   "fps": ${cfg.fps},
echo   "quality": ${cfg.quality},
echo   "preset": "${cfg.preset}",
echo   "stream_mode": "${cfg.stream_mode}",
echo   "resolution": "${cfg.resolution}",
echo   "color_filter": "${cfg.color_filter}",
echo   "uncapped": ${cfg.uncapped},
echo   "dpi_aware": ${cfg.dpi_aware},
echo   "keep_awake": ${cfg.keep_awake},
echo   "auto_wakeup": ${cfg.auto_wakeup},
echo   "auto_wakeup_time": "${cfg.auto_wakeup_time}",
echo   "auto_lock_on_disconnect": ${cfg.auto_lock_on_disconnect},
echo   "idle_fps_saver": ${cfg.idle_fps_saver},
echo   "block_input": ${cfg.block_input},
echo   "privacy_curtain": ${cfg.privacy_curtain},
echo   "stealth_mode": ${cfg.stealth_mode},
echo   "service_mode": ${cfg.service_mode},
echo   "admin_elevated": ${cfg.admin_elevated},
echo   "autostart": ${cfg.autostart},
echo   "auto_update": ${cfg.auto_update},
echo   "virtual_audio": ${cfg.virtual_audio},
echo   "image_clipboard": ${cfg.image_clipboard},
echo   "network_qos": ${cfg.network_qos},
echo   "qos_priority_level": "${cfg.qos_priority_level}",
echo   "close_to_tray": ${cfg.close_to_tray},
echo   "audio_enabled": ${cfg.audio_enabled},
echo   "headless": %HEADLESS_BOOL%
echo }
) > config.json

if not "%~1"=="" (
    echo [*] Ghi de tham so tu dong lenh CLI: %*
    set "MEIKOVA_CLI_ARGS=%*"
    powershell -NoProfile -ExecutionPolicy Bypass -Command "$c = Get-Content 'config.json' -Raw | ConvertFrom-Json; $raw = [string]$env:MEIKOVA_CLI_ARGS; $pat = [char]34 + '([^' + [char]34 + ']*)' + [char]34 + '|(\\S+)'; $a = @([regex]::Matches($raw, $pat) | ForEach-Object { if ($_.Groups[1].Success) { $_.Groups[1].Value } else { $_.Groups[2].Value } }); for ($i=0; $i -lt $a.Count; $i++) { $k = $a[$i]; if (($k -eq '--fps' -or $k -eq '--fps-limit') -and ($i+1) -lt $a.Count) { $c.fps = [int]$a[++$i] } elseif ($k -eq '--quality' -and ($i+1) -lt $a.Count) { $c.quality = [int]$a[++$i] } elseif (($k -eq '--room' -or $k -eq '--room-id') -and ($i+1) -lt $a.Count) { $c.room_id = $a[++$i] } elseif ($k -eq '--pin' -and ($i+1) -lt $a.Count) { $c.pin = $a[++$i] } elseif ($k -eq '--perm-pin' -and ($i+1) -lt $a.Count) { $p = $a[++$i]; $c.perm_pin = $p; $c.pin = $p } elseif (($k -eq '--name' -or $k -eq '--device-name') -and ($i+1) -lt $a.Count) { $c.device_name = $a[++$i] } elseif ($k -eq '--account' -and ($i+1) -lt $a.Count) { $c.account = $a[++$i] } elseif ($k -eq '--user-id' -and ($i+1) -lt $a.Count) { $c.user_id = $a[++$i] } elseif ($k -eq '--relay' -and ($i+1) -lt $a.Count) { $c.relay = $a[++$i] } elseif ($k -eq '--preset' -and ($i+1) -lt $a.Count) { $c.preset = $a[++$i] } elseif ($k -eq '--stream-mode' -and ($i+1) -lt $a.Count) { $c.stream_mode = $a[++$i] } elseif ($k -eq '--resolution' -and ($i+1) -lt $a.Count) { $c.resolution = $a[++$i] } elseif ($k -eq '--color-filter' -and ($i+1) -lt $a.Count) { $c.color_filter = $a[++$i] } elseif ($k -eq '--uncapped') { $c.uncapped = $true } elseif ($k -eq '--no-uncapped') { $c.uncapped = $false } elseif ($k -eq '--dpi-aware') { $c.dpi_aware = $true } elseif ($k -eq '--no-dpi-aware') { $c.dpi_aware = $false } elseif ($k -eq '--keep-awake' -or $k -eq '--anti-sleep') { $c.keep_awake = $true } elseif ($k -eq '--no-keep-awake' -or $k -eq '--no-anti-sleep') { $c.keep_awake = $false } elseif ($k -eq '--auto-wakeup') { $c.auto_wakeup = $true } elseif ($k -eq '--no-auto-wakeup') { $c.auto_wakeup = $false } elseif ($k -eq '--auto-wakeup-time' -and ($i+1) -lt $a.Count) { $c.auto_wakeup_time = $a[++$i] } elseif ($k -eq '--auto-lock-disconnect' -or $k -eq '--auto-lock') { $c.auto_lock_on_disconnect = $true } elseif ($k -eq '--idle-fps-saver') { $c.idle_fps_saver = $true } elseif ($k -eq '--block-input') { $c.block_input = $true } elseif ($k -eq '--no-block-input') { $c.block_input = $false } elseif ($k -eq '--curtain' -or $k -eq '--privacy-curtain') { $c.privacy_curtain = $true } elseif ($k -eq '--stealth') { $c.stealth_mode = $true } elseif ($k -eq '--service') { $c.service_mode = $true } elseif ($k -eq '--no-service') { $c.service_mode = $false } elseif ($k -eq '--admin' -or $k -eq '--require-admin') { $c.admin_elevated = $true } elseif ($k -eq '--no-admin') { $c.admin_elevated = $false } elseif ($k -eq '--autostart') { $c.autostart = $true } elseif ($k -eq '--no-autostart') { $c.autostart = $false } elseif ($k -eq '--auto-update') { $c.auto_update = $true } elseif ($k -eq '--no-auto-update') { $c.auto_update = $false } elseif ($k -eq '--virtual-audio') { $c.virtual_audio = $true } elseif ($k -eq '--no-virtual-audio') { $c.virtual_audio = $false } elseif ($k -eq '--image-clipboard') { $c.image_clipboard = $true } elseif ($k -eq '--no-image-clipboard') { $c.image_clipboard = $false } elseif ($k -eq '--network-qos') { $c.network_qos = $true; if ($c.qos_priority_level -eq 'off') { $c.qos_priority_level = 'max' } } elseif ($k -eq '--no-network-qos') { $c.network_qos = $false; $c.qos_priority_level = 'off' } elseif ($k -eq '--qos-level' -and ($i+1) -lt $a.Count) { $ql = $a[++$i]; $c.qos_priority_level = $ql; $c.network_qos = ($ql -ne 'off') } elseif ($k -eq '--headless') { $c.headless = $true } elseif ($k -eq '--gui') { $c.headless = $false } }; [IO.File]::WriteAllText((Join-Path $PWD 'config.json'), ($c | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))"
)

for /f "usebackq delims=" %%V in (\`powershell -ExecutionPolicy Bypass -Command "(Get-Content 'config.json' -Raw | ConvertFrom-Json).autostart"\`) do set "FINAL_AUTOSTART=%%V"
for /f "usebackq delims=" %%V in (\`powershell -ExecutionPolicy Bypass -Command "(Get-Content 'config.json' -Raw | ConvertFrom-Json).service_mode"\`) do set "FINAL_SERVICE=%%V"
for /f "usebackq delims=" %%V in (\`powershell -ExecutionPolicy Bypass -Command "(Get-Content 'config.json' -Raw | ConvertFrom-Json).admin_elevated"\`) do set "FINAL_ADMIN=%%V"

echo [4/4] Khoi chay tien trinh Meikova Relay Host...
if "%USE_STANDALONE%"=="1" (
    powershell -ExecutionPolicy Bypass -Command "Stop-Process -Name MeikovaRelayHost -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 300"
    if /i "%FINAL_AUTOSTART%"=="True" (
        reg.exe add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v "MeikovaRelayHost" /t REG_SZ /d "\\\"%TARGET_DIR%\\MeikovaRelayHost.exe\\\" --autostart" /f >nul 2>&1
    ) else (
        reg.exe delete "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v "MeikovaRelayHost" /f >nul 2>&1
    )
    if /i "%FINAL_SERVICE%"=="True" (
        net session >nul 2>&1
        if not errorlevel 1 (
            "%TARGET_DIR%\\MeikovaRelayHost.exe" --install-admin --config "%TARGET_DIR%\\config.json"
        ) else (
            powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%TARGET_DIR%\\MeikovaRelayHost.exe' -ArgumentList @('--install-admin','--config','%TARGET_DIR%\\config.json') -Verb RunAs -Wait"
        )
    ) else if /i "%FINAL_ADMIN%"=="True" (
        net session >nul 2>&1
        if not errorlevel 1 (
            "%TARGET_DIR%\\MeikovaRelayHost.exe" --install-admin --config "%TARGET_DIR%\\config.json"
        ) else (
            powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%TARGET_DIR%\\MeikovaRelayHost.exe' -ArgumentList @('--install-admin','--config','%TARGET_DIR%\\config.json') -Verb RunAs -Wait"
        )
    ) else (
        sc.exe query MeikovaRelayService >nul 2>&1
        if not errorlevel 1 (
            echo [!] Phat hien MeikovaRelayService cu dang ton tai - Dang go bo de tranh hoi sinh ghi de cau hinh moi...
            set "CLEANUP_PURGE_ALL=0"
            call :CLEANUP_ADMIN_SERVICE
        )
        set "MEIKOVA_APP_ARGS=%APP_FLAGS% %*"
        powershell -NoProfile -ExecutionPolicy Bypass -Command "$raw = [string]$env:MEIKOVA_APP_ARGS; $pat = [char]34 + '([^' + [char]34 + ']*)' + [char]34 + '|(\\S+)'; $toks = @([regex]::Matches($raw, $pat) | ForEach-Object { $_.Value } | Where-Object { $_ -notin @('--offline','--no-download','--skip-download','--uninstall','/uninstall') }); $a = ($toks -join ' ').Trim(); if ($a) { Start-Process -FilePath '%TARGET_DIR%\\MeikovaRelayHost.exe' -ArgumentList $a -WorkingDirectory '%TARGET_DIR%' } else { Start-Process -FilePath '%TARGET_DIR%\\MeikovaRelayHost.exe' -WorkingDirectory '%TARGET_DIR%' }"
    )
) else (
    if /i "%FINAL_AUTOSTART%"=="True" (
        reg.exe add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v "MeikovaRelayHost" /t REG_SZ /d "pythonw.exe \\\"%TARGET_DIR%\\gui_agent.py\\\" --autostart" /f >nul 2>&1
    ) else (
        reg.exe delete "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v "MeikovaRelayHost" /f >nul 2>&1
    )
    set "MEIKOVA_APP_ARGS=%APP_FLAGS% %*"
    powershell -NoProfile -ExecutionPolicy Bypass -Command "$raw = [string]$env:MEIKOVA_APP_ARGS; $pat = [char]34 + '([^' + [char]34 + ']*)' + [char]34 + '|(\\S+)'; $toks = @([regex]::Matches($raw, $pat) | ForEach-Object { $_.Value } | Where-Object { $_ -notin @('--offline','--no-download','--skip-download','--uninstall','/uninstall') }); $a = ($toks -join ' ').Trim(); $q = [char]34; $pyArg = $q + '%TARGET_DIR%\\gui_agent.py' + $q; if ($a) { $pyArg = $pyArg + ' ' + $a }; Start-Process -FilePath 'pythonw.exe' -ArgumentList $pyArg -WorkingDirectory '%TARGET_DIR%'"
)

if "%HEADLESS_MODE%"=="1" (
    echo.
    echo ==============================================================
    echo   [THANH CONG] MAY TRAM DA KHOI CHAY NGAM - HEADLESS SERVICE
    echo   Tai khoan:  ${cfg.account}
    echo   Room ID:    %CONF_ROOM%   ^|   PIN: %CONF_PIN%
    echo   Che do:     Dich vu chay ngam - Headless Service
    echo ==============================================================
    timeout /t 2 /nobreak >nul 2>&1
    exit /b 0
)

echo.
echo ==============================================================
echo   [THANH CONG] MAY TRAM DA KHOI CHAY VA LIEN KET
echo   Tai khoan:  ${cfg.account}
echo   Room ID:    %CONF_ROOM%   ^|   PIN: %CONF_PIN%
echo   Che do:     Desktop Tray Agent (Khay he thong + Cua so Chat truc quan)
echo ==============================================================
echo.
timeout /t 2 /nobreak >nul 2>&1
exit /b 0

:CHECK_PYINSTALLER_EXE
powershell -ExecutionPolicy Bypass -Command "$p=$env:CHK_TARGET; if(-not $p -or -not (Test-Path $p)){ exit 1 }; try { $fs=[IO.File]::OpenRead($p); $len=$fs.Length; if($len -lt 20000000){ $fs.Close(); exit 1 }; $hdr=New-Object byte[] 2; $fs.Read($hdr,0,2)|Out-Null; if($hdr[0]-ne 0x4D -or $hdr[1]-ne 0x5A){ $fs.Close(); exit 1 }; $tail=[Math]::Min(65536,$len); $fs.Seek($len-$tail,'Begin')|Out-Null; $b=New-Object byte[] $tail; $n=$fs.Read($b,0,$tail); $fs.Close(); $sig=[byte[]](0x4D,0x45,0x49,0x0C,0x0B,0x0A,0x0B,0x0E); for($i=0;$i -le $n-8;$i++){ $m=$true; for($j=0;$j -lt 8;$j++){ if($b[$i+$j] -ne $sig[$j]){ $m=$false; break } }; if($m){ exit 0 } }; exit 1 } catch { exit 1 }"
exit /b %ERRORLEVEL%

:CLEANUP_ADMIN_SERVICE
set "CLEAN_PS=& cmd.exe /c ('sc.exe failure MeikovaRelayService reset= 0 actions= ' + [char]34 + [char]34) 2>$null | Out-Null; sc.exe config MeikovaRelayService start= disabled 2>$null | Out-Null; Stop-Service -Name MeikovaRelayService -Force -ErrorAction SilentlyContinue; sc.exe stop MeikovaRelayService 2>$null | Out-Null; Start-Sleep -Milliseconds 800; taskkill.exe /F /IM MeikovaRelayService.exe /T 2>$null | Out-Null; taskkill.exe /F /IM MeikovaRelayHost.exe /T 2>$null | Out-Null; sc.exe delete MeikovaRelayService 2>$null | Out-Null; schtasks.exe /Delete /TN MeikovaRelayHost /F 2>$null | Out-Null; Remove-ItemProperty -Path 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'MeikovaRelayHost' -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500; taskkill.exe /F /IM MeikovaRelayService.exe /T 2>$null | Out-Null; taskkill.exe /F /IM MeikovaRelayHost.exe /T 2>$null | Out-Null"
if "%CLEANUP_PURGE_ALL%"=="1" goto :CLEANUP_APPEND_PURGE
set "CLEAN_PS=%CLEAN_PS%; Remove-Item -Path (Join-Path $env:ADMIN_DIR 'config.json') -Force -ErrorAction SilentlyContinue"
goto :CLEANUP_EXEC
:CLEANUP_APPEND_PURGE
set "CLEAN_PS=%CLEAN_PS%; Remove-Item -Path $env:ADMIN_DIR -Recurse -Force -ErrorAction SilentlyContinue; $sp = Join-Path $env:WINDIR 'System32\\config\\systemprofile\\AppData\\Local\\MeikovaRelayHost'; Remove-Item -Path $sp -Recurse -Force -ErrorAction SilentlyContinue"
:CLEANUP_EXEC
net session >nul 2>&1
if not errorlevel 1 (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-Expression $env:CLEAN_PS"
) else (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "$enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($env:CLEAN_PS)); Start-Process -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + $enc) -Verb RunAs -Wait"
)
exit /b 0

:DO_UNINSTALL_FLOW
echo ==============================================================
echo      MEIKOVA RELAY ENTERPRISE - GO CAI DAT HOAN TOAN
echo ==============================================================
echo [*] Dang dung dich vu MeikovaRelayService, kill tien trinh va don dep cau hinh...
set "CLEANUP_PURGE_ALL=1"
sc.exe query MeikovaRelayService >nul 2>&1
if not errorlevel 1 (
    call :CLEANUP_ADMIN_SERVICE
) else if exist "%ADMIN_DIR%" (
    call :CLEANUP_ADMIN_SERVICE
) else (
    taskkill.exe /F /IM MeikovaRelayHost.exe /T >nul 2>&1
    schtasks.exe /Delete /TN "MeikovaRelayHost" /F >nul 2>&1
)
reg.exe delete "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v "MeikovaRelayHost" /f >nul 2>&1
powershell -ExecutionPolicy Bypass -Command "Stop-Process -Name MeikovaRelayHost -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 400; Remove-Item -Path $env:TARGET_DIR -Recurse -Force -ErrorAction SilentlyContinue"
echo.
echo [OK] Da go cai dat va don sach 100%% Meikova Relay Host ^& Windows Service!
timeout /t 2 /nobreak >nul 2>&1
exit /b 0
`;

      res.writeHead(200, {
        'Content-Type': 'application/x-bat; charset=utf-8',
        'Content-Disposition': 'attachment; filename="Setup-MeikovaHost.bat"',
        'Cache-Control': 'no-cache'
      });
      return res.end(batContent.replace(/\r?\n/g, '\r\n'));
    }

    // 7. Download: Agent Package Zip
    if (pathname === '/api/download/agent-package.zip' && (req.method === 'GET' || req.method === 'HEAD')) {
      const zipPath = path.join(__dirname, 'agent-package.zip');
      if (fs.existsSync(zipPath)) {
        const stat = fs.statSync(zipPath);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': stat.size,
          'Content-Disposition': 'attachment; filename="agent-package.zip"',
          'Cache-Control': 'no-cache'
        });
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(zipPath).pipe(res);
        return;
      }
      return jsonResponse(res, 404, { error: 'Agent package zip not found' });
    }

    // 7.5 Download: Multi-Platform Workstation Artifacts (Windows, Linux, macOS, Portable ZIP)
    const artifactMap = {
      '/api/download/MeikovaRelayHost-Setup.exe': { name: 'MeikovaRelayHost-Setup.exe', type: 'application/vnd.microsoft.portable-executable' },
      '/api/download/meikova-relay-host-setup.exe': { name: 'MeikovaRelayHost-Setup.exe', type: 'application/vnd.microsoft.portable-executable' },
      '/api/download/MeikovaRelayHost.exe': { name: 'MeikovaRelayHost.exe', type: 'application/vnd.microsoft.portable-executable' },
      '/api/download/meikova-relay-host.exe': { name: 'MeikovaRelayHost.exe', type: 'application/vnd.microsoft.portable-executable' },
      '/api/download/MeikovaRelayHost-windows-x64.zip': { name: 'MeikovaRelayHost-windows-x64.zip', type: 'application/zip' },
      '/api/download/meikova-relay-windows.zip': { name: 'MeikovaRelayHost-windows-x64.zip', type: 'application/zip' },
      '/api/download/portable.zip': { name: 'MeikovaRelayHost-windows-x64.zip', type: 'application/zip' },
      '/api/download/meikova-relay-portable.zip': { name: 'MeikovaRelayHost-windows-x64.zip', type: 'application/zip' },
      '/api/download/MeikovaRelayHost-portable.zip': { name: 'MeikovaRelayHost-windows-x64.zip', type: 'application/zip' },
      '/api/download/meikova-relay-host': { name: 'meikova-relay-host', type: 'application/octet-stream' },
      '/api/download/MeikovaRelayHost': { name: 'MeikovaRelayHost', type: 'application/octet-stream' },
      '/api/download/meikova-relay-host_amd64.deb': { name: 'meikova-relay-host_amd64.deb', type: 'application/vnd.debian.binary-package' },
      '/api/download/meikova-relay.deb': { name: 'meikova-relay-host_amd64.deb', type: 'application/vnd.debian.binary-package' },
      '/api/download/meikova-relay-host-linux-x64.tar.gz': { name: 'meikova-relay-host-linux-x64.tar.gz', type: 'application/gzip' },
      '/api/download/meikova-relay-linux.tar.gz': { name: 'meikova-relay-host-linux-x64.tar.gz', type: 'application/gzip' },
      '/api/download/meikova-relay-host-macos.tar.gz': { name: 'meikova-relay-host-macos.tar.gz', type: 'application/gzip' },
      '/api/download/meikova-relay-macos.tar.gz': { name: 'meikova-relay-host-macos.tar.gz', type: 'application/gzip' },
      '/api/download/MeikovaRelayHost-macos.dmg': { name: 'MeikovaRelayHost-macos.dmg', type: 'application/x-apple-diskimage' },
      '/api/download/meikova-relay.dmg': { name: 'MeikovaRelayHost-macos.dmg', type: 'application/x-apple-diskimage' },
      '/api/download/MeikovaRelayClient.exe': { name: 'MeikovaRelayClient.exe', type: 'application/vnd.microsoft.portable-executable' },
      '/api/download/meikova-relay-client.exe': { name: 'MeikovaRelayClient.exe', type: 'application/vnd.microsoft.portable-executable' },
      '/api/download/MeikovaRelayClient-windows-x64.zip': { name: 'MeikovaRelayClient-windows-x64.zip', type: 'application/zip' },
      '/api/download/meikova-relay-client.zip': { name: 'MeikovaRelayClient-windows-x64.zip', type: 'application/zip' },
      '/api/download/MeikovaRelayClient-macos.dmg': { name: 'MeikovaRelayClient-macos.dmg', type: 'application/x-apple-diskimage' },
      '/api/download/meikova-relay-client.dmg': { name: 'MeikovaRelayClient-macos.dmg', type: 'application/x-apple-diskimage' },
      '/api/download/meikova-relay-client-linux-x64.tar.gz': { name: 'meikova-relay-client-linux-x64.tar.gz', type: 'application/gzip' },
      '/api/download/meikova-relay-client.tar.gz': { name: 'meikova-relay-client-linux-x64.tar.gz', type: 'application/gzip' }
    };

    if (artifactMap[pathname] && (req.method === 'GET' || req.method === 'HEAD')) {
      const art = artifactMap[pathname];
      // Always redirect to the latest GitHub Release by default so Render/Docker never serves a stale
      // committed binary after a new version is released. Local dist/ serving is opt-in via PREFER_LOCAL_ARTIFACTS=1.
      if (process.env.PREFER_LOCAL_ARTIFACTS === '1') {
        const candidates = [
          path.join(__dirname, '..', 'dist', art.name),
          path.join(__dirname, art.name)
        ];
        const foundPath = candidates.find(p => fs.existsSync(p));
        if (foundPath) {
          const stat = fs.statSync(foundPath);
          res.writeHead(200, {
            'Content-Type': art.type,
            'Content-Length': stat.size,
            'Content-Disposition': `attachment; filename="${art.name}"`,
            'Cache-Control': 'no-cache'
          });
          if (req.method === 'HEAD') return res.end();
          fs.createReadStream(foundPath).pipe(res);
          return;
        }
      }

      const reqTagRaw = String(url.searchParams.get('tag') || '').trim();
      const validTag = /^v\d+\.\d+\.\d+$/.test(reqTagRaw) ? reqTagRaw : '';
      const releaseBase = validTag
        ? `https://github.com/Meikova/meikova-relay/releases/download/${validTag}`
        : 'https://github.com/Meikova/meikova-relay/releases/latest/download';
      res.writeHead(307, {
        'Location': `${releaseBase}/${art.name}`,
        'Cache-Control': 'no-cache'
      });
      return res.end();
    }

    // 7.6 Download: Linux Auto-Installer (.sh) (SSOT 26-param with CLI parser $@)
    if ((pathname === '/api/download/install-linux.sh' || pathname === '/api/download/setup-linux.sh') && req.method === 'GET') {
      const cfg = extractHostConfigFromUrl(url, session, req);
      const shContent = `#!/usr/bin/env bash
# Meikova Relay Host Agent - Linux Auto-Installer
set -e
ORIGIN="${cfg.origin}"
RELAY_WS="${cfg.relay}"
ACCOUNT="${cfg.account}"
TARGET_DIR="$HOME/.meikova-relay"

echo "=== MEIKOVA RELAY HOST AGENT - LINUX INSTALLER ==="
mkdir -p "$TARGET_DIR"
cd "$TARGET_DIR"

echo "[1/3] Downloading agent package..."
curl -fsSL "$ORIGIN/api/download/agent-package.zip" -o agent-package.zip
if command -v unzip &> /dev/null; then
    unzip -q -o agent-package.zip
else
    python3 -c "import zipfile; zipfile.ZipFile('agent-package.zip').extractall('.')"
fi
rm -f agent-package.zip

echo "[2/3] Setting up Python virtual environment..."
if ! command -v python3 &> /dev/null; then
    echo "[!] python3 is required. Please install: sudo apt install -y python3 python3-pip python3-venv"
    exit 1
fi
python3 -m venv --system-site-packages .venv || python3 -m venv .venv
source .venv/bin/activate
pip install -q --upgrade pip
if [ -f "requirements.txt" ]; then
    pip install -q -r requirements.txt
elif [ -f "host_agent/requirements.txt" ]; then
    pip install -q -r host_agent/requirements.txt
fi

echo "[3/3] Configuring agent for account: $ACCOUNT..."
CONF_ROOM="${cfg.room_id}"
[ -z "$CONF_ROOM" ] && CONF_ROOM="RD-$((1000 + RANDOM % 9000))"
CONF_PIN="${cfg.pin}"
[ -z "$CONF_PIN" ] && CONF_PIN="$((100000 + RANDOM % 900000))"
CONF_NAME="${cfg.device_name}"
[ -z "$CONF_NAME" ] && CONF_NAME="$(hostname)"

cat << EOF > config.json
{
  "relay": "$RELAY_WS",
  "account": "$ACCOUNT",
  "user_id": "${cfg.user_id}",
  "device_name": "$CONF_NAME",
  "room_id": "$CONF_ROOM",
  "pin": "$CONF_PIN",
  "perm_pin": "${cfg.perm_pin}",
  "fps": ${cfg.fps},
  "quality": ${cfg.quality},
  "preset": "${cfg.preset}",
  "stream_mode": "${cfg.stream_mode}",
  "resolution": "${cfg.resolution}",
  "color_filter": "${cfg.color_filter}",
  "uncapped": ${cfg.uncapped},
  "dpi_aware": ${cfg.dpi_aware},
  "keep_awake": ${cfg.keep_awake},
  "auto_wakeup": ${cfg.auto_wakeup},
  "auto_wakeup_time": "${cfg.auto_wakeup_time}",
  "auto_lock_on_disconnect": ${cfg.auto_lock_on_disconnect},
  "idle_fps_saver": ${cfg.idle_fps_saver},
  "block_input": ${cfg.block_input},
  "privacy_curtain": ${cfg.privacy_curtain},
  "stealth_mode": ${cfg.stealth_mode},
  "service_mode": ${cfg.service_mode},
  "admin_elevated": ${cfg.admin_elevated},
  "autostart": ${cfg.autostart},
  "auto_update": ${cfg.auto_update},
  "virtual_audio": ${cfg.virtual_audio},
  "image_clipboard": ${cfg.image_clipboard},
  "network_qos": ${cfg.network_qos},
  "qos_priority_level": "${cfg.qos_priority_level}",
  "close_to_tray": ${cfg.close_to_tray},
  "audio_enabled": ${cfg.audio_enabled},
  "headless": ${cfg.headless}
}
EOF

# CLI override if flags passed
if [ "$#" -gt 0 ]; then
    python3 -c "
import sys, json
try:
    with open('config.json', 'r') as f:
        c = json.load(f)
    args = sys.argv[1:]
    i = 0
    while i < len(args):
        a = args[i]
        if a.startswith('--fps='): c['fps'] = int(a.split('=')[1])
        elif a in ('--fps', '--fps-limit') and i+1 < len(args): i += 1; c['fps'] = int(args[i])
        elif a.startswith('--quality='): c['quality'] = int(a.split('=')[1])
        elif a == '--quality' and i+1 < len(args): i += 1; c['quality'] = int(args[i])
        elif a.startswith('--room='): c['room_id'] = a.split('=')[1]
        elif a in ('--room', '--room-id') and i+1 < len(args): i += 1; c['room_id'] = args[i]
        elif a.startswith('--pin='): c['pin'] = a.split('=')[1]
        elif a == '--pin' and i+1 < len(args): i += 1; c['pin'] = args[i]
        elif a.startswith('--perm-pin='): p = a.split('=')[1]; c['perm_pin'] = p; c['pin'] = p
        elif a == '--perm-pin' and i+1 < len(args): i += 1; c['perm_pin'] = args[i]; c['pin'] = args[i]
        elif a.startswith('--name='): c['device_name'] = a.split('=')[1]
        elif a in ('--name', '--device-name') and i+1 < len(args): i += 1; c['device_name'] = args[i]
        elif a.startswith('--preset='): c['preset'] = a.split('=')[1]
        elif a == '--preset' and i+1 < len(args): i += 1; c['preset'] = args[i]
        elif a.startswith('--stream-mode='): c['stream_mode'] = a.split('=')[1]
        elif a == '--stream-mode' and i+1 < len(args): i += 1; c['stream_mode'] = args[i]
        elif a.startswith('--resolution='): c['resolution'] = a.split('=')[1]
        elif a == '--resolution' and i+1 < len(args): i += 1; c['resolution'] = args[i]
        elif a.startswith('--color-filter='): c['color_filter'] = a.split('=')[1]
        elif a == '--color-filter' and i+1 < len(args): i += 1; c['color_filter'] = args[i]
        elif a == '--uncapped': c['uncapped'] = True
        elif a == '--no-uncapped': c['uncapped'] = False
        elif a == '--dpi-aware': c['dpi_aware'] = True
        elif a == '--no-dpi-aware': c['dpi_aware'] = False
        elif a in ('--keep-awake', '--anti-sleep'): c['keep_awake'] = True
        elif a in ('--no-keep-awake', '--no-anti-sleep'): c['keep_awake'] = False
        elif a == '--auto-wakeup': c['auto_wakeup'] = True
        elif a == '--no-auto-wakeup': c['auto_wakeup'] = False
        elif a.startswith('--auto-wakeup-time='): c['auto_wakeup_time'] = a.split('=')[1]
        elif a == '--auto-wakeup-time' and i+1 < len(args): i += 1; c['auto_wakeup_time'] = args[i]
        elif a in ('--auto-lock-disconnect', '--auto-lock'): c['auto_lock_on_disconnect'] = True
        elif a == '--idle-fps-saver': c['idle_fps_saver'] = True
        elif a == '--block-input': c['block_input'] = True
        elif a == '--no-block-input': c['block_input'] = False
        elif a in ('--curtain', '--privacy-curtain'): c['privacy_curtain'] = True
        elif a == '--stealth': c['stealth_mode'] = True
        elif a == '--service': c['service_mode'] = True
        elif a in ('--admin', '--require-admin'): c['admin_elevated'] = True
        elif a == '--autostart': c['autostart'] = True
        elif a == '--no-autostart': c['autostart'] = False
        elif a == '--auto-update': c['auto_update'] = True
        elif a == '--no-auto-update': c['auto_update'] = False
        elif a == '--virtual-audio': c['virtual_audio'] = True
        elif a == '--no-virtual-audio': c['virtual_audio'] = False
        elif a == '--image-clipboard': c['image_clipboard'] = True
        elif a == '--no-image-clipboard': c['image_clipboard'] = False
        elif a == '--network-qos':
            c['network_qos'] = True
            if c.get('qos_priority_level') == 'off': c['qos_priority_level'] = 'max'
        elif a == '--no-network-qos':
            c['network_qos'] = False
            c['qos_priority_level'] = 'off'
        elif a == '--qos-level' and i+1 < len(args):
            ql = args[i+1]; c['qos_priority_level'] = ql; c['network_qos'] = (ql != 'off'); i += 1
        elif a == '--headless': c['headless'] = True
        elif a == '--gui': c['headless'] = False
        i += 1
    with open('config.json', 'w') as f:
        json.dump(c, f, indent=2)
except Exception:
    pass
" "$@"
fi

echo "=============================================================="
echo "  MEIKOVA RELAY HOST (LINUX) READY!"
echo "  Account: $ACCOUNT | Room ID: $CONF_ROOM | PIN: $CONF_PIN"
echo "=============================================================="

FINAL_HEADLESS=$(python3 -c "import json; c=json.load(open('config.json')); print('true' if (c.get('headless') or c.get('service_mode')) else 'false')" 2>/dev/null || echo "${cfg.headless}")
if [ -f "gui_agent.py" ] && [ -n "$DISPLAY" ] && [ "$FINAL_HEADLESS" != "true" ]; then
    nohup python3 gui_agent.py --config config.json --gui "$@" > meikova-agent.log 2>&1 &
else
    nohup python3 host_service.py --config config.json "$@" > meikova-agent.log 2>&1 &
fi
echo "Meikova Relay Host running in background (PID: $!)."
`;

      res.writeHead(200, {
        'Content-Type': 'application/x-sh; charset=utf-8',
        'Content-Disposition': 'attachment; filename="setup-linux.sh"',
        'Cache-Control': 'no-cache'
      });
      return res.end(shContent);
    }

    // 7.7 Download: macOS Auto-Installer (.sh) (SSOT 26-param with CLI parser $@)
    if ((pathname === '/api/download/install-macos.sh' || pathname === '/api/download/setup-macos.sh') && req.method === 'GET') {
      const cfg = extractHostConfigFromUrl(url, session, req);
      const shContent = `#!/usr/bin/env bash
# Meikova Relay Host Agent - macOS Auto-Installer
set -e
ORIGIN="${cfg.origin}"
RELAY_WS="${cfg.relay}"
ACCOUNT="${cfg.account}"
TARGET_DIR="$HOME/.meikova-relay"

echo "=== MEIKOVA RELAY HOST AGENT - macOS INSTALLER ==="
echo "[NOTE] macOS requires Screen Recording & Accessibility permissions:"
echo "  System Settings -> Privacy & Security -> Screen Recording / Accessibility"

mkdir -p "$TARGET_DIR"
cd "$TARGET_DIR"

echo "[1/3] Downloading agent package..."
curl -fsSL "$ORIGIN/api/download/agent-package.zip" -o agent-package.zip
if command -v unzip &> /dev/null; then
    unzip -q -o agent-package.zip
else
    python3 -c "import zipfile; zipfile.ZipFile('agent-package.zip').extractall('.')"
fi
rm -f agent-package.zip

echo "[2/3] Setting up Python virtual environment..."
if ! command -v python3 &> /dev/null; then
    echo "[!] python3 is required. Please install Python 3.11+ or run: brew install python"
    exit 1
fi
python3 -m venv --system-site-packages .venv || python3 -m venv .venv
source .venv/bin/activate
pip install -q --upgrade pip
if [ -f "requirements.txt" ]; then
    pip install -q -r requirements.txt
elif [ -f "host_agent/requirements.txt" ]; then
    pip install -q -r host_agent/requirements.txt
fi

echo "[3/3] Configuring agent for account: $ACCOUNT..."
CONF_ROOM="${cfg.room_id}"
[ -z "$CONF_ROOM" ] && CONF_ROOM="RD-$((1000 + RANDOM % 9000))"
CONF_PIN="${cfg.pin}"
[ -z "$CONF_PIN" ] && CONF_PIN="$((100000 + RANDOM % 900000))"
CONF_NAME="${cfg.device_name}"
[ -z "$CONF_NAME" ] && CONF_NAME="$(scutil --get ComputerName 2>/dev/null || hostname)"

cat << EOF > config.json
{
  "relay": "$RELAY_WS",
  "account": "$ACCOUNT",
  "user_id": "${cfg.user_id}",
  "device_name": "$CONF_NAME",
  "room_id": "$CONF_ROOM",
  "pin": "$CONF_PIN",
  "perm_pin": "${cfg.perm_pin}",
  "fps": ${cfg.fps},
  "quality": ${cfg.quality},
  "preset": "${cfg.preset}",
  "stream_mode": "${cfg.stream_mode}",
  "resolution": "${cfg.resolution}",
  "color_filter": "${cfg.color_filter}",
  "uncapped": ${cfg.uncapped},
  "dpi_aware": ${cfg.dpi_aware},
  "keep_awake": ${cfg.keep_awake},
  "auto_wakeup": ${cfg.auto_wakeup},
  "auto_wakeup_time": "${cfg.auto_wakeup_time}",
  "auto_lock_on_disconnect": ${cfg.auto_lock_on_disconnect},
  "idle_fps_saver": ${cfg.idle_fps_saver},
  "block_input": ${cfg.block_input},
  "privacy_curtain": ${cfg.privacy_curtain},
  "stealth_mode": ${cfg.stealth_mode},
  "service_mode": ${cfg.service_mode},
  "admin_elevated": ${cfg.admin_elevated},
  "autostart": ${cfg.autostart},
  "auto_update": ${cfg.auto_update},
  "virtual_audio": ${cfg.virtual_audio},
  "image_clipboard": ${cfg.image_clipboard},
  "network_qos": ${cfg.network_qos},
  "qos_priority_level": "${cfg.qos_priority_level}",
  "close_to_tray": ${cfg.close_to_tray},
  "audio_enabled": ${cfg.audio_enabled},
  "headless": ${cfg.headless}
}
EOF

# CLI override if flags passed
if [ "$#" -gt 0 ]; then
    python3 -c "
import sys, json
try:
    with open('config.json', 'r') as f:
        c = json.load(f)
    args = sys.argv[1:]
    i = 0
    while i < len(args):
        a = args[i]
        if a.startswith('--fps='): c['fps'] = int(a.split('=')[1])
        elif a in ('--fps', '--fps-limit') and i+1 < len(args): i += 1; c['fps'] = int(args[i])
        elif a.startswith('--quality='): c['quality'] = int(a.split('=')[1])
        elif a == '--quality' and i+1 < len(args): i += 1; c['quality'] = int(args[i])
        elif a.startswith('--room='): c['room_id'] = a.split('=')[1]
        elif a in ('--room', '--room-id') and i+1 < len(args): i += 1; c['room_id'] = args[i]
        elif a.startswith('--pin='): c['pin'] = a.split('=')[1]
        elif a == '--pin' and i+1 < len(args): i += 1; c['pin'] = args[i]
        elif a.startswith('--perm-pin='): p = a.split('=')[1]; c['perm_pin'] = p; c['pin'] = p
        elif a == '--perm-pin' and i+1 < len(args): i += 1; c['perm_pin'] = args[i]; c['pin'] = args[i]
        elif a.startswith('--name='): c['device_name'] = a.split('=')[1]
        elif a in ('--name', '--device-name') and i+1 < len(args): i += 1; c['device_name'] = args[i]
        elif a.startswith('--preset='): c['preset'] = a.split('=')[1]
        elif a == '--preset' and i+1 < len(args): i += 1; c['preset'] = args[i]
        elif a.startswith('--stream-mode='): c['stream_mode'] = a.split('=')[1]
        elif a == '--stream-mode' and i+1 < len(args): i += 1; c['stream_mode'] = args[i]
        elif a.startswith('--resolution='): c['resolution'] = a.split('=')[1]
        elif a == '--resolution' and i+1 < len(args): i += 1; c['resolution'] = args[i]
        elif a.startswith('--color-filter='): c['color_filter'] = a.split('=')[1]
        elif a == '--color-filter' and i+1 < len(args): i += 1; c['color_filter'] = args[i]
        elif a == '--uncapped': c['uncapped'] = True
        elif a == '--no-uncapped': c['uncapped'] = False
        elif a == '--dpi-aware': c['dpi_aware'] = True
        elif a == '--no-dpi-aware': c['dpi_aware'] = False
        elif a in ('--keep-awake', '--anti-sleep'): c['keep_awake'] = True
        elif a in ('--no-keep-awake', '--no-anti-sleep'): c['keep_awake'] = False
        elif a == '--auto-wakeup': c['auto_wakeup'] = True
        elif a == '--no-auto-wakeup': c['auto_wakeup'] = False
        elif a.startswith('--auto-wakeup-time='): c['auto_wakeup_time'] = a.split('=')[1]
        elif a == '--auto-wakeup-time' and i+1 < len(args): i += 1; c['auto_wakeup_time'] = args[i]
        elif a in ('--auto-lock-disconnect', '--auto-lock'): c['auto_lock_on_disconnect'] = True
        elif a == '--idle-fps-saver': c['idle_fps_saver'] = True
        elif a == '--block-input': c['block_input'] = True
        elif a == '--no-block-input': c['block_input'] = False
        elif a in ('--curtain', '--privacy-curtain'): c['privacy_curtain'] = True
        elif a == '--stealth': c['stealth_mode'] = True
        elif a == '--service': c['service_mode'] = True
        elif a in ('--admin', '--require-admin'): c['admin_elevated'] = True
        elif a == '--autostart': c['autostart'] = True
        elif a == '--no-autostart': c['autostart'] = False
        elif a == '--auto-update': c['auto_update'] = True
        elif a == '--no-auto-update': c['auto_update'] = False
        elif a == '--virtual-audio': c['virtual_audio'] = True
        elif a == '--no-virtual-audio': c['virtual_audio'] = False
        elif a == '--image-clipboard': c['image_clipboard'] = True
        elif a == '--no-image-clipboard': c['image_clipboard'] = False
        elif a == '--network-qos':
            c['network_qos'] = True
            if c.get('qos_priority_level') == 'off': c['qos_priority_level'] = 'max'
        elif a == '--no-network-qos':
            c['network_qos'] = False
            c['qos_priority_level'] = 'off'
        elif a == '--qos-level' and i+1 < len(args):
            ql = args[i+1]; c['qos_priority_level'] = ql; c['network_qos'] = (ql != 'off'); i += 1
        elif a == '--headless': c['headless'] = True
        elif a == '--gui': c['headless'] = False
        i += 1
    with open('config.json', 'w') as f:
        json.dump(c, f, indent=2)
except Exception:
    pass
" "$@"
fi

echo "=============================================================="
echo "  MEIKOVA RELAY HOST (macOS) READY!"
echo "  Account: $ACCOUNT | Room ID: $CONF_ROOM | PIN: $CONF_PIN"
echo "=============================================================="

FINAL_HEADLESS=$(python3 -c "import json; c=json.load(open('config.json')); print('true' if (c.get('headless') or c.get('service_mode')) else 'false')" 2>/dev/null || echo "${cfg.headless}")
if [ -f "gui_agent.py" ] && [ "$FINAL_HEADLESS" != "true" ]; then
    nohup python3 gui_agent.py --config config.json --gui "$@" > meikova-agent.log 2>&1 &
else
    nohup python3 host_service.py --config config.json "$@" > meikova-agent.log 2>&1 &
fi
echo "Meikova Relay Host running in background (PID: $!)."
`;

      res.writeHead(200, {
        'Content-Type': 'application/x-sh; charset=utf-8',
        'Content-Disposition': 'attachment; filename="setup-macos.sh"',
        'Cache-Control': 'no-cache'
      });
      return res.end(shContent);
    }

        // 7.8 Download: Linux Systemd Unit

    if (pathname === '/api/download/meikova-relay.service' && (req.method === 'GET' || req.method === 'HEAD')) {
      const unitPath = path.join(__dirname, '..', 'host_agent', 'meikova-relay.service');
      if (fs.existsSync(unitPath)) {
        const stat = fs.statSync(unitPath);
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': stat.size,
          'Content-Disposition': 'attachment; filename="meikova-relay.service"',
          'Cache-Control': 'no-cache'
        });
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(unitPath).pipe(res);
        return;
      }
    }



    // 7.9 Download: macOS Launchd Plist

    if (pathname === '/api/download/com.meikova.relay.plist' && (req.method === 'GET' || req.method === 'HEAD')) {
      const plistPath = path.join(__dirname, '..', 'host_agent', 'com.meikova.relay.plist');
      if (fs.existsSync(plistPath)) {
        const stat = fs.statSync(plistPath);
        res.writeHead(200, {
          'Content-Type': 'application/xml; charset=utf-8',
          'Content-Length': stat.size,
          'Content-Disposition': 'attachment; filename="com.meikova.relay.plist"',
          'Cache-Control': 'no-cache'
        });
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(plistPath).pipe(res);
        return;
      }
    }



    // 7.10 Download: Dynamic Microsoft Remote Desktop Connection File (.rdp)

    if (((pathname.startsWith('/api/session/') && pathname.endsWith('/rdp-config')) || pathname === '/api/rdp-config') && req.method === 'GET') {
      const parts = pathname.split('/');
      const roomId = parts[3] || url.searchParams.get('room') || 'Workstation';
      const rdpPort = url.searchParams.get('port') || '3389';
      const rdpHost = url.searchParams.get('host') || '127.0.0.1';
      const width = url.searchParams.get('width') || '1920';
      const height = url.searchParams.get('height') || '1080';
      const username = url.searchParams.get('username') || '';



      const rdpLines = [
        'screen mode id:i:2',
        'use multimon:i:0',
        `desktopwidth:i:${width}`,
        `desktopheight:i:${height}`,
        'session bpp:i:32',
        'winposstr:s:0,3,0,0,800,600',
        'compression:i:1',
        'keyboardhook:i:2',
        'audiomode:i:0',
        'redirectprinters:i:0',
        'redirectcomports:i:0',
        'redirectsmartcards:i:0',
        'redirectclipboard:i:1',
        'redirectposdevices:i:0',
        'autoreconnection enabled:i:1',
        'authentication level:i:0',
        'prompt for credentials:i:1',
        'negotiate security layer:i:1',
        'remoteapplicationmode:i:0',
        `full address:s:${rdpHost}:${rdpPort}`
      ];
      if (username) rdpLines.push(`username:s:${username}`);
      const rdpContent = rdpLines.join('\r\n') + '\r\n';



      res.writeHead(200, {
        'Content-Type': 'application/x-rdp; charset=utf-8',
        'Content-Disposition': `attachment; filename="Meikova-${roomId}.rdp"`,
        'Cache-Control': 'no-cache'
      });
      return res.end(rdpContent);
    }



    return jsonResponse(res, 404, { error: 'API endpoint not found' });
  }



  // --- STATIC FILE SERVER (Web Client) ---

  let reqPath = pathname;
  if (reqPath === '/' || reqPath === '') {
    reqPath = '/index.html';
  }



  const safePath = path.normalize(reqPath).replace(/^(\.\.[\/\\])+/, '');
  const filePath = path.join(WEB_CLIENT_DIR, safePath);



  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      // SPA Fallback: Serve index.html for application routes without file extensions

      if (!pathname.startsWith('/api/') && !path.extname(pathname)) {
        const indexPath = path.join(WEB_CLIENT_DIR, 'index.html');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        fs.createReadStream(indexPath).pipe(res);
        return;
      }



      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found - Meikova Relay Client');
      return;
    }



    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';



    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    fs.createReadStream(filePath).pipe(res);
  });
  } catch (err) {
    if (err && (err.statusCode === 413 || err.message === 'PAYLOAD_TOO_LARGE')) {
      try { req.resume(); } catch (_) { }
      return jsonResponse(res, 413, {
        success: false,
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Dung lượng yêu cầu vượt quá giới hạn an toàn cho phép (Max 1MB).'
      });
    }
    console.error('[HTTP Server Error]', err);
    if (!res.headersSent) {
      jsonResponse(res, 500, { success: false, code: 'SYSTEM_INTERNAL_ERROR', message: 'Lỗi máy chủ nội bộ.' });
    }
  }
});
server.headersTimeout = 10000;
server.requestTimeout = 30000;



// WebSocket Relay Server

const wss = new WebSocketServer({ server, perMessageDeflate: false, maxPayload: 32 * 1024 * 1024 });
const rooms = new Map();

// Directed active remote graph to prevent loops: "fromMachineId->toMachineId" -> Set of sessionIds
const activeRemoteEdges = new Map();

function addRemoteEdge(fromMachineId, toMachineId, sessionId) {
  if (!fromMachineId || !toMachineId || !sessionId) return;
  const edge = `${fromMachineId}->${toMachineId}`;
  if (!activeRemoteEdges.has(edge)) {
    activeRemoteEdges.set(edge, new Set());
  }
  activeRemoteEdges.get(edge).add(sessionId);
}

function hasReverseEdge(fromMachineId, toMachineId) {
  if (!fromMachineId || !toMachineId) return false;
  const reverseEdge = `${toMachineId}->${fromMachineId}`;
  const set = activeRemoteEdges.get(reverseEdge);
  return !!(set && set.size > 0);
}

function removeRemoteEdge(fromMachineId, toMachineId, sessionId) {
  if (!fromMachineId || !toMachineId || !sessionId) return;
  const edge = `${fromMachineId}->${toMachineId}`;
  const set = activeRemoteEdges.get(edge);
  if (set) {
    set.delete(sessionId);
    if (set.size === 0) activeRemoteEdges.delete(edge);
  }
}

function removeAllEdgesForRoom(room) {
  if (!room || !room.clients) return;
  const targetMachine = room.hostMeta?.machineId;
  for (const [sId, c] of room.clients.entries()) {
    const cMachine = c.machineId || c.ws?.machineId;
    if (cMachine && targetMachine) {
      removeRemoteEdge(cMachine, targetMachine, sId);
    }
  }
}




function broadcastTunnelUpdate(tunnelStatus) {
  const msg = JSON.stringify({ type: 'tunnel_update', tunnel: tunnelStatus });
  if (wss && wss.clients) {
    wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        try { client.send(msg); } catch (_) { }
      }
    });
  }
}

function broadcastSessionList(room, targetWs = null) {
  if (!room || !room.clients) return;
  const sessions = Array.from(room.clients.values()).map(c => ({
    id: c.id,
    username: c.username || 'Khách (Ẩn danh)',
    userId: c.userId,
    clientIp: c.clientIp || '127.0.0.1',
    clientDevice: c.clientDevice || 'Trình duyệt Web',
    connectedAt: c.connectTime || Date.now()
  }));



  if (targetWs) {
    if (targetWs.readyState === WebSocket.OPEN) {
      targetWs.send(JSON.stringify({
        type: 'session_list',
        sessions: sessions.map(s => ({ ...s, isSelf: s.id === targetWs.sessionId })),
        clientCount: sessions.length
      }));
    }

    return;
  }



  for (const client of room.clients.values()) {
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify({
        type: 'session_list',
        sessions: sessions.map(s => ({ ...s, isSelf: s.id === client.id })),
        clientCount: sessions.length
      }));
    }
  }
}



function clearClientDrain(client) {
  if (!client) return;
  client._drainScheduled = false;
  if (client.drainTimer) {
    clearInterval(client.drainTimer);
    client.drainTimer = null;
  }
  const sock = client.ws && client.ws._socket;
  if (sock && client._onDrainCb && typeof sock.removeListener === 'function') {
    try { sock.removeListener('drain', client._onDrainCb); } catch (_) { }
  }
  client._onDrainCb = null;
  client.latestPendingFrame = null;
}

async function closeRoomClients(roomId, reason = 'Máy trạm đã ngắt kết nối', expectedHostWs = null) {
  if (!roomId) return;
  const room = rooms.get(roomId);
  if (!room) {
    if (!expectedHostWs) {
      DB.setDeviceOnlineStatus(roomId, false).catch(() => { });
    }
    return;
  }
  if (expectedHostWs && room.hostWs && room.hostWs !== expectedHostWs) {
    console.log(`[closeRoomClients] Skipped for room ${roomId}: active hostWs differs from closing socket`);
    return;
  }

  // Perform ALL synchronous in-memory teardown BEFORE any async DB calls (prevents TOCTOU wiping a reconnecting host!)
  removeAllEdgesForRoom(room);
  room.hostWs = null;
  room.isStreaming = false;
  room.curtainActive = false;

  if (room.clients && room.clients.size > 0) {
    for (const client of room.clients.values()) {
      clearClientDrain(client);
      try {
        if (client.ws && client.ws.readyState === WebSocket.OPEN) {
          client.ws.send(JSON.stringify({ type: 'host_disconnected', message: reason }));
          client.ws.close(1000, reason);
        }
      } catch (err) {
        console.error(`Error closing client session ${client.id}:`, err);
      }
    }
    room.clients.clear();
  }

  if (room.clientWs && room.clientWs.readyState === WebSocket.OPEN) {
    try {
      room.clientWs.send(JSON.stringify({ type: 'host_disconnected', message: reason }));
      room.clientWs.close(1000, reason);
    } catch { }
  }
  room.clientWs = null;

  if (rooms.get(roomId) === room) {
    rooms.delete(roomId);
  }

  try {
    if (!rooms.get(roomId)?.hostWs) {
      await DB.setDeviceOnlineStatus(roomId, false);
    }
  } catch (err) {
    console.error(`[DB Error in closeRoomClients]: ${err.message}`);
  }
}



function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      pin: null,
      hostWs: null,
      clientWs: null,
      clients: new Map(),
      hostMeta: null
    });
  }

  const r = rooms.get(roomId);
  if (!r.clients) r.clients = new Map();
  return r;
}



wss.on('connection', (ws, req) => {
  if (ws._socket && typeof ws._socket.setNoDelay === 'function') {
    try { ws._socket.setNoDelay(true); } catch (_) { }
  }

  // Block cross-site WebSocket hijacking (CSWSH) from untrusted third-party browser origins
  const wsOrigin = req && req.headers ? req.headers.origin : null;
  const wsReqHost = req && req.headers ? (req.headers['x-forwarded-host'] || req.headers.host || '') : '';
  if (wsOrigin && !isTrustedOrigin(wsOrigin, wsReqHost)) {
    console.warn(`[SecurityShield] Rejecting untrusted WebSocket Origin: ${wsOrigin} (host=${wsReqHost})`);
    try { ws.close(1008, 'Untrusted WebSocket origin'); } catch (_) { }
    return;
  }

  let role = null;
  let currentRoomId = null;

  const rawIp = getClientIp(req);
  if (!securityShield.trackWsConnection(rawIp, ws)) {
    console.warn(`[SecurityShield] Rejecting WS connection from ${rawIp}: IP connection cap exceeded.`);
    try {
      ws.send(JSON.stringify({
        status: 'error',
        code: 'RELAY_CONNECTION_CAP_EXCEEDED',
        message: 'Đã vượt quá số lượng kết nối WebSocket cho phép trên địa chỉ IP này.'
      }));
    } catch (_) { }
    ws.close(1008, 'Connection cap exceeded');
    return;
  }
  ws.on('close', () => {
    securityShield.releaseWsConnection(rawIp, ws);
  });

  securityShield.initTokenBucket(ws);

  ws.isAlive = true;
  ws.lastActivityAt = Date.now();
  ws.clientIp = rawIp;
  ws.clientDevice = parseClientDevice(req.headers['user-agent']);
  ws.connectTime = Date.now();
  ws.username = 'Khách (Ẩn danh)';
  ws.userId = null;



  ws.on('pong', () => {
    ws.isAlive = true;
    ws.lastActivityAt = Date.now();
  });
  ws.on('error', (err) => { console.warn(`[WS Socket Error] (${ws.sessionId || ws.machineId || 'client'}):`, err.message); });



  ws.on('message', async (message, isBinary) => {
    ws.isAlive = true;
    ws.lastActivityAt = Date.now();

    // 1. Forward raw binary frames (Screen frames to ALL active clients)

    if (isBinary) {
      // Enforce authenticated room membership BEFORE forwarding binary payloads (OWASP A10)
      if (!currentRoomId || !role) {
        return;
      }
      // Rate-limit client binary moves while never silently corrupting authenticated Host video GOP or Client button-up/down MKI1/MKE1 packets
      if (role === 'client') {
        const msgLenChk = message ? (message.byteLength || message.length || 0) : 0;
        const isCriticalMki1 = msgLenChk >= 5 && message[0] === 0x4D && message[1] === 0x4B && message[2] === 0x49 && message[3] === 0x31 && message[4] !== 1;
        const isE2eeInput = msgLenChk >= 32 && message[0] === 0x4D && message[1] === 0x4B && message[2] === 0x45 && message[3] === 0x31 && ((message[5] & 0x08) !== 0);
        if (!isCriticalMki1 && !isE2eeInput && !securityShield.consumeRealtimeToken(ws, 1)) {
          return;
        }
      }
      if (role === 'host' && currentRoomId) {
        const room = rooms.get(currentRoomId);
        if (!room || room.hostWs !== ws) return;
        room.isStreaming = true;
        if (room.clients) {
          const nowMs = Date.now();
          for (const client of room.clients.values()) {
            if (client.ws.readyState === WebSocket.OPEN) {
              // Zero-Replay WAN/Cloudflare Tunnel & LAN Latest-Frame Slot (supports Zero-Knowledge MKE1 E2EE routing flags):
              const msgLen = message ? (message.byteLength || message.length || 0) : 0;
              const isMkr0 = msgLen === 4 && message[0] === 0x4D && message[1] === 0x4B && message[2] === 0x52 && message[3] === 0x30;
              const isE2eeMke1 = msgLen >= 32 && message[0] === 0x4D && message[1] === 0x4B && message[2] === 0x45 && message[3] === 0x31;
              const e2eeFlags = isE2eeMke1 ? ((message[4] << 8) | message[5]) : 0;
              const isAudioMka1 = (msgLen >= 8 && message[0] === 0x4D && message[1] === 0x4B && message[2] === 0x41 && message[3] === 0x31) || (isE2eeMke1 && (e2eeFlags & 0x02) !== 0);
              const isDeltaFrame = (msgLen >= 10 && message[0] === 0x4D && message[1] === 0x4B && message[2] === 0x44 && message[3] === 0x31) || (isE2eeMke1 && (e2eeFlags & 0x04) !== 0 && (e2eeFlags & 0x01) === 0);
              const isVideoDeltaFrame = msgLen >= 14 && message[0] === 0x4D && message[1] === 0x4B && message[2] === 0x56 && message[3] === 0x31 && ((message[5] & 0x01) === 0);

              // Dedicated fast-path for MKA1 Opus audio packets (~240B/20ms): never overwrite queued video IDR
              // keyframes or poison video ABR frame_acks, and allow 2MB socket headroom so a 2K IDR burst never drops audio!
              if (isAudioMka1) {
                if (client.ws.bufferedAmount < 2 * 1024 * 1024) {
                  try { client.ws.send(message, { binary: true }, () => { }); } catch (_) { }
                }
                continue;
              }

              // Fresh-Keyframe Gate: after connect, reconnect, drop, or explicit flush keyframe request,
              // drop stale pre-glitch MKR0 / MKD1 / MKV1 P-frames until a real full JPEG or IDR keyframe arrives.
              if (client._awaitingFreshKeyframe) {
                if (isMkr0 || isDeltaFrame || isVideoDeltaFrame) {
                  if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN && (nowMs - (client._lastKfAlertMs || 0) >= 350)) {
                    client._lastKfAlertMs = nowMs;
                    try {
                      room.hostWs.send(JSON.stringify({
                        type: 'frame_ack',
                        dropped: true,
                        dropped_count: 1,
                        need_keyframe: true,
                        ts: nowMs
                      }));
                    } catch (_) { }
                  }
                  continue;
                }
                client._awaitingFreshKeyframe = false;
              }

              if (msgLen === 4) {
                // 4-byte MKR0 static frame repeat tick: never flood congested sockets or queue behind pending JPEG frames
                if (client.ws.bufferedAmount > 2 * 1024 * 1024) {
                  continue;
                }
                if (client.latestPendingFrame || client.ws.bufferedAmount > 128 * 1024) {
                  continue;
                }
                if (nowMs - (client._lastMkr0FwdMs || 0) < 8) {
                  continue;
                }
                client._lastMkr0FwdMs = nowMs;
                try { client.ws.send(message, { binary: true }, () => { }); } catch (e) { }
                continue;
              }

              // Dynamic buffer ceiling supporting FHD (100KB), 2K (300KB), and 4K (600-850KB) frames:
              // allow at most 2 frames (min 128KB, max 384KB) in Node userspace buffer before slotting latestPendingFrame!
              // Inter-frame MKV1 P-frames & MKD1 deltas are tiny (~4-30KB) and GOP-dependent, so keep >= 384KB headroom
              // before dropping them while a prior 200KB+ IDR keyframe finishes flushing to the socket.
              const highWaterMark = Math.max(128 * 1024, Math.min(384 * 1024, msgLen * 2));  // ponytail: was 1.5MB, reduced to 384KB max to prevent bufferbloat
              const effHighWaterMark = (isVideoDeltaFrame || isDeltaFrame) ? Math.max(384 * 1024, highWaterMark) : highWaterMark;
              const lowWaterMark = Math.max(64 * 1024, Math.floor(effHighWaterMark * 0.5));  // ponytail: reduced proportionally
              client._lowWaterMark = lowWaterMark;
              if (client.ws.bufferedAmount > effHighWaterMark) {
                const needsKeyframeOnDrop = isDeltaFrame || isVideoDeltaFrame;
                if (needsKeyframeOnDrop) {
                  // Dropping an MKD1 or inter-frame MKV1 requires gating until a fresh IDR/Full keyframe arrives
                  client._awaitingFreshKeyframe = true;
                  client.latestPendingFrame = null;
                } else {
                  client.latestPendingFrame = message;
                }
                client._pendingDroppedCount = (client._pendingDroppedCount || 0) + 1;
                if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN && (needsKeyframeOnDrop || (nowMs - (client._lastDropAckMs || 0) >= 60))) {
                  const sendKfFlag = needsKeyframeOnDrop && (nowMs - (client._lastKfAlertMs || 0) >= 1200);
                  if (sendKfFlag) client._lastKfAlertMs = nowMs;
                  if (sendKfFlag || (nowMs - (client._lastDropAckMs || 0) >= 60)) {
                    const dropBatch = Math.max(1, client._pendingDroppedCount || 1);
                    client._pendingDroppedCount = 0;
                    client._lastDropAckMs = nowMs;
                    try {
                      room.hostWs.send(JSON.stringify({
                        type: 'frame_ack',
                        dropped: true,
                        dropped_count: dropBatch,
                        congested: true,
                        need_keyframe: sendKfFlag,
                        buffered: client.ws.bufferedAmount,
                        ts: nowMs
                      }));
                    } catch (_) { }
                  }
                }
                if (!client._drainScheduled) {
                  client._drainScheduled = true;
                  const flushPendingOnDrain = () => {
                    const newest = client.latestPendingFrame;
                    const needsCleanKf = Boolean(client._awaitingFreshKeyframe);
                    clearClientDrain(client);
                    if (!client.ws || client.ws.readyState !== WebSocket.OPEN) {
                      return;
                    }
                    if (newest) {
                      try { client.ws.send(newest, { binary: true }, () => { }); } catch (_) { }
                    } else if (needsCleanKf && room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
                      // Pipe drained below lowWaterMark: signal Host with congested=false + need_keyframe=true
                      const drainedNow = Date.now();
                      client._lastKfAlertMs = drainedNow;
                      try {
                        room.hostWs.send(JSON.stringify({
                          type: 'frame_ack',
                          dropped: true,
                          congested: false,
                          need_keyframe: true,
                          buffered: client.ws.bufferedAmount || 0,
                          ts: drainedNow
                        }));
                      } catch (_) { }
                    }
                  };
                  client._onDrainCb = flushPendingOnDrain;
                  const sock = client.ws._socket;
                  if (sock && typeof sock.once === 'function') {
                    sock.once('drain', flushPendingOnDrain);
                  }
                  // Safety fallback timer if socket already drained below lowWaterMark without firing 'drain'
                  client.drainTimer = setInterval(() => {
                    const lwm = client._lowWaterMark || 64 * 1024;
                    if (!client.ws || client.ws.readyState !== WebSocket.OPEN || client.ws.bufferedAmount <= lwm) {
                      flushPendingOnDrain();
                    }
                  }, 12);
                }
                continue;
              }

              // Preserve an unsent queued MKV1 IDR keyframe before forwarding an incoming P-frame so GOP order stays intact
              const pendingFrame = client.latestPendingFrame;
              if (pendingFrame && (isVideoDeltaFrame || isDeltaFrame)) {
                const pendLen = pendingFrame.byteLength || pendingFrame.length || 0;
                const pendIsMkvIdr = pendLen >= 14 && pendingFrame[0] === 0x4D && pendingFrame[1] === 0x4B && pendingFrame[2] === 0x56 && pendingFrame[3] === 0x31 && ((pendingFrame[5] & 0x01) !== 0);
                const pendIsE2eeKf = pendLen >= 32 && pendingFrame[0] === 0x4D && pendingFrame[1] === 0x4B && pendingFrame[2] === 0x45 && pendingFrame[3] === 0x31 && ((pendingFrame[5] & 0x01) !== 0);
                const pendIsIdr = pendIsMkvIdr || pendIsE2eeKf;
                clearClientDrain(client);
                if (pendIsIdr) {
                  try { client.ws.send(pendingFrame, { binary: true }, () => { }); } catch (_) { }
                }
              } else {
                client.latestPendingFrame = null;
              }
              try { client.ws.send(message, { binary: true }, (err) => { }); } catch (e) { }
            }
          }
        }
      } else if (role === 'client' && currentRoomId) {
        if (ws._replacedByReconnect) return;
        const room = rooms.get(currentRoomId);
        const clientEntry = room && room.clients && ws.sessionId ? room.clients.get(ws.sessionId) : null;
        const msgLen = message ? (message.byteLength || message.length || 0) : 0;
        if (clientEntry && clientEntry.ws === ws && room.hostWs && room.hostWs.readyState === WebSocket.OPEN && msgLen <= 256 * 1024 && room.hostWs.bufferedAmount < 512 * 1024) {
          try { room.hostWs.send(message, { binary: true }); } catch (_) { }
        }
      }

      return;
    }



    // 2. Control & Input Messages (JSON)

    let data;
    try {
      data = JSON.parse(message.toString());
    } catch {
      if (!securityShield.consumeToken(ws, 1)) {
        try {
          ws.send(JSON.stringify({
            type: 'rate_limited',
            code: 'RELAY_MESSAGE_FLOOD',
            message: 'Gửi tin nhắn quá nhanh. Vui lòng giảm tần số.'
          }));
        } catch (_) { }
      }
      return;
    }

    const type = data.type;
    const isAuthenticatedSession = Boolean((role === 'client' || role === 'host') && currentRoomId);
    const isExemptControl = isAuthenticatedSession && (
      type === 'frame_ack' ||
      type === 'pong' ||
      type === 'client_leave' ||
      type === 'client_disconnect' ||
      type === 'file_upload_finish' ||
      type === 'file_download_finish' ||
      type === 'host_closing'
    );
    const isRealtimeInputOrMedia = isAuthenticatedSession && (
      type === 'mouse_move' ||
      type === 'mouse_down' ||
      type === 'mouse_up' ||
      type === 'mouse_double_click' ||
      type === 'mouse_wheel' ||
      type === 'key_down' ||
      type === 'key_up' ||
      type === 'system_hotkey' ||
      type === 'text_input' ||
      type === 'cursor_update' ||
      type === 'audio_chunk' ||
      type === 'client_mic_chunk' ||
      type === 'client_rtt' ||
      type === 'request_keyframe' ||
      type === 'webrtc_offer' ||
      type === 'webrtc_answer' ||
      type === 'webrtc_ice' ||
      type === 'webrtc_request_offer' ||
      type === 'p2p_status' ||
      type === 'file_upload_chunk' ||
      type === 'file_upload_progress' ||
      type === 'file_download_chunk' ||
      type === 'tunnel_data' ||
      type === 'e2ee_msg'
    );

    if (!isExemptControl) {
      const allowed = isRealtimeInputOrMedia
        ? securityShield.consumeRealtimeToken(ws, 1)
        : securityShield.consumeToken(ws, 1);
      if (!allowed) {
        try {
          ws.send(JSON.stringify({
            type: 'rate_limited',
            code: 'RELAY_MESSAGE_FLOOD',
            message: 'Gửi tin nhắn quá nhanh. Vui lòng giảm tần số.'
          }));
        } catch (_) { }
        return;
      }
    }



    // --- Host Handshake ---

    if (type === 'init_host') {
      const roomId = String(data.room_id || '').trim();
      const pin = String(data.pin || '').trim();
      const hostMachineId = String(data.machine_id || data.machineId || '').trim() || null;
      if (!roomId || !pin) {
        ws.send(JSON.stringify({ status: 'error', code: 'RELAY_MISSING_CREDENTIALS', message: 'Missing room_id or pin' }));
        ws.close();
        return;
      }



      const room = getOrCreateRoom(roomId);

      const incomingHostSecret = String(data.host_secret || data.hostSecret || '').trim();
      const hasActiveHost = Boolean(room.hostWs && room.hostWs.readyState === WebSocket.OPEN);
      if (room.hostSecret) {
        const secretMismatch = incomingHostSecret && room.hostSecret !== incomingHostSecret;
        const isSameHostIdentity = Boolean(
          hostMachineId && room.hostMeta?.machineId && hostMachineId === room.hostMeta.machineId &&
          (!room.hostIp || ws.clientIp === room.hostIp)
        );
        const missingSecretRemoteHijack = !incomingHostSecret && hasActiveHost && !isSameHostIdentity && (
          pin !== room.pin ||
          (room.hostIp && ws.clientIp !== room.hostIp)
        );
        if (secretMismatch || missingSecretRemoteHijack) {
          console.warn(`[SecurityShield] Unauthorized host attempt for room ${roomId} from ${ws.clientIp}`);
          ws.send(JSON.stringify({
            status: 'error',
            code: 'RELAY_HOST_UNAUTHORIZED',
            message: 'Phòng đã tồn tại và thuộc về máy trạm khác (Invalid Host Secret).'
          }));
          ws.close(1008, 'Unauthorized host secret');
          return;
        }
      }
      // Assign authenticated host role ONLY AFTER secret & ownership verification passes
      role = 'host';
      currentRoomId = roomId;
      ws.machineId = hostMachineId;
      if (!room.hostSecret) {
        room.hostSecret = incomingHostSecret || securityShield.generateHostSecret();
      }
      room.hostIp = ws.clientIp;
      room.pin = pin;
      const incomingPermPin = String(data.perm_pin || '').trim();
      room.permPin = incomingPermPin ? incomingPermPin : (room.permPin || '');

      // Cleanly supersede existing host connection for same room if active
      if (room.hostWs && room.hostWs !== ws && room.hostWs.readyState === WebSocket.OPEN) {
        console.log(`[Host Superseded] Terminating previous host socket for room ${roomId}`);
        try {
          room.hostWs.send(JSON.stringify({
            type: 'superseded',
            message: 'Phiên kết nối máy trạm đã được thay thế bởi phiên mới hơn'
          }));
          room.hostWs.close(1000, 'Superseded by newer host');
        } catch (e) { }
      }

      room.hostWs = ws;
      room.hostMeta = {
        width: data.width || 1920,
        height: data.height || 1080,
        deviceName: data.device_name || 'Host-PC',
        osInfo: (!data.os_info || /^win32\s*(\(|$)/i.test(String(data.os_info).trim())) ? 'Windows 64-bit' : String(data.os_info).trim(),
        monitors: data.monitors || [],
        machineId: hostMachineId,
        isAdmin: Boolean(data.is_admin),
        isSystem: Boolean(data.is_system),
        hasPermPin: Boolean(room.permPin),
        hostConfig: data.host_config || {}
      };
      if (!room.streamConfig) {
        room.streamConfig = {
          width: room.hostMeta.width,
          height: room.hostMeta.height,
          monitors: room.hostMeta.monitors,
          qualityPreset: 'balanced'
        };
      }

      // Send status:'ok' SYNCHRONOUSLY before any DB awaits so a reconnecting client NEVER delivers
      // client_connected as the host's first WS message (prevents 5-second host reconnect livelock!)
      console.log(`[Host Online] Room: ${roomId} | Device: ${room.hostMeta.deviceName} | IP: ${ws.clientIp}`);
      ws.send(JSON.stringify({ status: 'ok', role: 'host', room_id: roomId, host_secret: room.hostSecret }));

      if (room.clients && room.clients.size > 0) {
        // Evict any dead/closing zombie client sockets before notifying reconnected Host
        for (const [cid, c] of room.clients.entries()) {
          if (!c.ws || c.ws.readyState !== WebSocket.OPEN) {
            clearClientDrain(c);
            room.clients.delete(cid);
          }
        }
      }
      if (room.clients && room.clients.size > 0) {
        const firstClient = Array.from(room.clients.values())[0];
        ws.send(JSON.stringify({
          type: 'client_connected',
          clientCount: room.clients.size,
          sessionId: firstClient?.id,
          is_reconnect: true,
          username: firstClient?.username || 'Khách',
          clientUser: firstClient?.username || 'Khách',
          clientName: firstClient?.clientName || firstClient?.clientDevice || firstClient?.username || 'Client',
          clientIp: firstClient?.clientIp || '127.0.0.1',
          machineId: firstClient?.machineId || 'unknown'
        }));
        for (const client of room.clients.values()) {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.latestPendingFrame = null;
            clearClientDrain(client);
            client._awaitingFreshKeyframe = true;
            client.ws.send(JSON.stringify({
              type: 'host_ready',
              host_reconnected: true,
              width: room.hostMeta.width,
              height: room.hostMeta.height,
              deviceName: room.hostMeta.deviceName,
              monitors: room.hostMeta.monitors
            }));
          }
        }
      }

      // Persist device & audit asynchronously, verifying this socket is still active before writing online state
      const candidateUser = data.user_id || data.account || data.user_email;
      const metaSnapshot = { ...room.hostMeta };
      (async () => {
        try {
          let targetUserId = null;
          if (candidateUser) {
            try {
              const matchedUser = await DB.findUserByIdentifier(candidateUser);
              if (matchedUser) targetUserId = matchedUser.id;
            } catch (err) {
              console.warn(`[Host Online] User lookup warning for '${candidateUser}': ${err.message}`);
            }
          }
          if (rooms.get(roomId)?.hostWs !== ws || ws.readyState !== WebSocket.OPEN) return;
          await DB.upsertDevice({
            userId: targetUserId,
            machineId: hostMachineId,
            deviceName: metaSnapshot.deviceName,
            roomId: roomId,
            pin: pin,
            resolution: `${metaSnapshot.width}x${metaSnapshot.height}`,
            osInfo: metaSnapshot.osInfo
          });
          DB.touchDeviceAccess(roomId, metaSnapshot).catch(() => { });
          await DB.logAudit({
            action: 'HOST_ONLINE',
            roomId,
            clientIp: ws.clientIp,
            clientDevice: ws.clientDevice,
            targetDevice: metaSnapshot.deviceName,
            targetOs: metaSnapshot.osInfo,
            details: { width: data.width, height: data.height, monitors: (data.monitors || []).length, machineId: hostMachineId }
          });
        } catch (err) {
          console.error(`[Host Online] Device/audit warning for room ${roomId}: ${err.message}`);
        }
      })();

      return;
    }



    // --- Client Handshake ---

    if (type === 'init_client') {
      const roomId = String(data.room_id || '').trim();
      const pin = String(data.pin || '').trim();
      const clientMachineId = String(data.machine_id || data.machineId || req.headers['x-machine-id'] || '').trim() || null;
      const clientCustomName = String(data.client_name || data.clientName || data.device_name || '').trim() || null;
      if (data.token) {
        const sess = await DB.validateSession(data.token);
        if (sess) {
          ws.username = sess.username;
          ws.userId = sess.id;
          ws.user = sess;
        }
      } else if (data.username) {
        ws.username = data.username;
      }

      if (ws.readyState !== WebSocket.OPEN) return;
      // Re-fetch room AFTER async DB session validation so a recreated room is never missed
      const room = rooms.get(roomId);

      if (clientMachineId) ws.machineId = clientMachineId;
      if (clientCustomName) ws.clientName = clientCustomName;

      // 5-Strike Lockout & Anti-Brute-Force Shield
      const lockoutKey = securityShield.getLockoutKey(ws.clientIp, roomId);
      const lockStatus = securityShield.isLockedOut(lockoutKey);
      if (lockStatus.locked) {
        await securityShield.uniformDelay(300, 50);
        ws.send(JSON.stringify({
          status: 'error',
          code: 'RELAY_RATE_LIMITED',
          message: `Quá nhiều lần thử mã PIN thất bại. Vui lòng thử lại sau ${lockStatus.remainingSec} giây.`,
          retryAfter: lockStatus.remainingSec
        }));
        ws.close(4003, 'Too many failed PIN attempts');
        return;
      }

      const isRoomOnline = Boolean(room && room.hostWs && room.hostWs.readyState === WebSocket.OPEN);
      const isPinValid = isRoomOnline && (!room.pin || room.pin === pin || (Boolean(room.permPin) && room.permPin === pin));

      if (!isRoomOnline || !isPinValid) {
        // Do NOT count offline-room polling by authenticated operators / reconnects toward 15-min PIN brute-force lockout
        // (prevents guaranteed self-lockout during 30-90s Windows remote reboot polling!)
        const shouldCountStrike = isRoomOnline || (!ws.userId && !data.is_reconnect);
        const strike = shouldCountStrike ? securityShield.recordFailedAttempt(lockoutKey) : { count: 0, locked: false, remainingSec: 0 };
        await securityShield.uniformDelay(300, 50);
        DB.logAudit({
          action: 'CONNECT_AUTH_FAILED',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId,
          targetDevice: room?.hostMeta?.deviceName,
          targetOs: room?.hostMeta?.osInfo,
          details: { status: 'failed', roomOnline: isRoomOnline, attempts: strike.count, locked: strike.locked }
        }).catch(() => { });

        if (strike.locked) {
          ws.send(JSON.stringify({
            status: 'error',
            code: 'RELAY_RATE_LIMITED',
            message: `Quá nhiều lần thử mã PIN thất bại. Vui lòng thử lại sau ${strike.remainingSec} giây.`,
            retryAfter: strike.remainingSec
          }));
          ws.close(4003, 'Too many failed PIN attempts');
          return;
        }

        // Uniform Error Timing to eliminate Room Existence Oracle
        // (Backward taxonomy: 'RELAY_ROOM_OFFLINE', 'RELAY_INVALID_PIN')
        ws.send(JSON.stringify({
          status: 'error',
          code: 'RELAY_AUTH_FAILED',
          message: 'Thông tin phòng hoặc mã PIN bảo mật không chính xác (hoặc máy trạm đang Offline).'
        }));
        return;
      }

      securityShield.clearFailedAttempts(lockoutKey);



      const targetHostMachineId = room.hostMeta?.machineId || room.hostWs?.machineId || null;



      // Prevent Self-Loop (Connecting to own machine)

      if (clientMachineId && targetHostMachineId && clientMachineId === targetHostMachineId) {
        await DB.logAudit({
          action: 'CONNECT_BLOCKED_SELF_LOOP',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId,
          targetDevice: room.hostMeta?.deviceName,
          targetOs: room.hostMeta?.osInfo,
          details: { clientMachineId, targetHostMachineId }
        });
        ws.send(JSON.stringify({
          status: 'error',
          code: 'RELAY_SELF_LOOP_FORBIDDEN',
          message: 'Không thể tự kết nối điều khiển chính máy tính này (Self-loop forbidden).'
        }));
        try { ws.close(); } catch { }

        return;
      }



      // VẤN ĐỀ 5: Prevent Reverse Remote Loop (A remoting to B => B cannot remote to A)

      if (clientMachineId && targetHostMachineId && hasReverseEdge(clientMachineId, targetHostMachineId)) {
        await DB.logAudit({
          action: 'CONNECT_BLOCKED_REVERSE_LOOP',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId,
          targetDevice: room.hostMeta?.deviceName,
          targetOs: room.hostMeta?.osInfo,
          details: { clientMachineId, targetHostMachineId, reverseEdge: `${targetHostMachineId}->${clientMachineId}` }
        });
        ws.send(JSON.stringify({
          status: 'error',
          code: 'RELAY_REVERSE_LOOP_FORBIDDEN',
          message: 'Máy trạm đích đang điều khiển máy tính này. Không thể tạo vòng lặp kết nối ngược!'
        }));
        try { ws.close(); } catch { }

        return;
      }



      role = 'client';
      currentRoomId = roomId;

      // Cleanly evict any dead/closing zombie sockets or stale previous session from the same browser tab reload/reconnect
      const requestedReconnectId = String(data.reconnect_session_id || data.session_id || '').trim();
      for (const [oldSessId, existingClient] of room.clients.entries()) {
        const isDeadSocket = !existingClient.ws || existingClient.ws.readyState !== WebSocket.OPEN;
        const isSameSession = requestedReconnectId && oldSessId === requestedReconnectId;
        const isSameMachineReload = Boolean(
          data.is_reconnect &&
          clientMachineId &&
          existingClient.machineId === clientMachineId &&
          existingClient.clientIp === ws.clientIp
        );
        if (isDeadSocket || isSameSession || isSameMachineReload) {
          clearClientDrain(existingClient);
          if (existingClient.machineId && targetHostMachineId) {
            removeRemoteEdge(existingClient.machineId, targetHostMachineId, oldSessId);
          }
          room.clients.delete(oldSessId);
          if (existingClient.ws && existingClient.ws !== ws) {
            existingClient.ws._replacedByReconnect = true;
            if (existingClient.ws.readyState === WebSocket.OPEN) {
              try { existingClient.ws.close(4001, 'Session replaced by reconnect'); } catch (_) { }
            }
          }
        }
      }

      const sessionId = (requestedReconnectId && !room.clients.has(requestedReconnectId))
        ? requestedReconnectId
        : ('sess_' + crypto.randomBytes(5).toString('hex'));

      ws.sessionId = sessionId;
      room.lastAccessed = Date.now();
      DB.touchDeviceAccess(roomId, room.hostMeta).catch(() => { });



      if (clientMachineId && targetHostMachineId) {
        addRemoteEdge(clientMachineId, targetHostMachineId, sessionId);
      }



      const clientInfo = {
        id: sessionId,
        ws: ws,
        username: ws.username,
        userId: ws.userId,
        machineId: clientMachineId || 'unknown',
        clientIp: ws.clientIp,
        clientDevice: ws.clientDevice,
        clientName: ws.clientName || ws.username || 'Client',
        connectTime: Date.now(),
        _awaitingFreshKeyframe: true
      };

      // Send status:'ok', register in room.clients, and notify Host SYNCHRONOUSLY (no DB await gap where frames leak pre-ACK!)
      console.log(`[Client Connected] Room: ${roomId} | Session: ${sessionId} | User: ${ws.username} | Total: ${room.clients.size + 1}`);
      ws.send(JSON.stringify({
        status: 'ok',
        role: 'client',
        room_id: roomId,
        session_id: sessionId,
        hostMeta: room.hostMeta,
        streamConfig: room.streamConfig || null
      }));
      if (room.curtainActive) {
        ws.send(JSON.stringify({
          type: 'privacy_curtain_response',
          enabled: true,
          success: true,
          message: 'Màn hình máy trạm đang trong Chế độ Riêng tư.'
        }));
      }

      room.clients.set(sessionId, clientInfo);
      room.clientWs = ws; // backward compat reference

      // VẤN ĐỀ 6: Send client_connected with FULL operator details to Host
      if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
        room.hostWs.send(JSON.stringify({
          type: 'client_connected',
          clientCount: room.clients.size,
          sessionId: sessionId,
          is_reconnect: Boolean(data.is_reconnect),
          username: ws.user ? ws.user.username : (ws.username || 'Khách'),
          clientUser: ws.user ? ws.user.username : (ws.username || 'Khách'),
          clientName: ws.clientName || ws.username || 'Client',
          clientIp: ws.clientIp || ws._socket?.remoteAddress || '127.0.0.1',
          machineId: ws.machineId || 'unknown'
        }));
      }

      DB.logAudit({
        action: 'SESSION_CONNECTED',
        userId: ws.userId,
        username: ws.username,
        clientIp: ws.clientIp,
        clientDevice: ws.clientDevice,
        roomId,
        targetDevice: room.hostMeta?.deviceName,
        targetOs: room.hostMeta?.osInfo,
        details: { status: 'connected', resolution: `${room.hostMeta?.width}x${room.hostMeta?.height}`, sessionId, machineId: clientMachineId }
      }).catch(() => { });

      return;
    }



    // --- Session Management Messages (Live list & Kill Session) ---

    if (type === 'get_stream_config' && currentRoomId) {
      const room = rooms.get(currentRoomId);
      if (room) {
        const cfg = room.streamConfig || {
          width: room.hostMeta?.width || 1920,
          height: room.hostMeta?.height || 1080,
          monitors: room.hostMeta?.monitors || [],
          qualityPreset: 'balanced'
        };
        ws.send(JSON.stringify({
          type: 'stream_config',
          width: cfg.width || room.hostMeta?.width || 1920,
          height: cfg.height || room.hostMeta?.height || 1080,
          monitors: cfg.monitors || room.hostMeta?.monitors || [],
          qualityPreset: cfg.qualityPreset || 'balanced',
          isLive: !!room.isStreaming
        }));
      }
      return;
    }

    if (type === 'get_sessions' && currentRoomId) {
      const room = rooms.get(currentRoomId);
      if (room) broadcastSessionList(room, ws);
      return;
    }



    if (type === 'kill_session' && currentRoomId) {
      const room = rooms.get(currentRoomId);
      const targetSessionId = data.session_id || data.targetSessionId;
      if (room && room.clients && room.clients.has(targetSessionId)) {
        const target = room.clients.get(targetSessionId);
        // Synchronous eviction BEFORE DB audit (prevents TOCTOU deleting a reconnecting session or crashing on closed socket)
        clearClientDrain(target);
        const targetMachine = target.machineId || target.ws?.machineId;
        const hostMachine = room.hostMeta?.machineId;
        if (targetMachine && hostMachine) {
          removeRemoteEdge(targetMachine, hostMachine, targetSessionId);
        }
        room.clients.delete(targetSessionId);
        if (room.clientWs === target.ws) room.clientWs = null;
        if (room.clients.size === 0) room.isStreaming = false;
        if (target.ws && target.ws.readyState === WebSocket.OPEN) {
          try {
            target.ws.send(JSON.stringify({
              type: 'session_killed',
              message: `Phiên kết nối của bạn đã bị ngắt bởi ${ws.username || 'người điều khiển khác'}.`
            }));
            target.ws.close(1000, 'Session terminated');
          } catch (_) { }
        }
        broadcastSessionList(room);
        if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
          try {
            room.hostWs.send(JSON.stringify({
              type: 'client_disconnected',
              clientCount: room.clients.size,
              sessionId: targetSessionId,
              username: target.username
            }));
          } catch (_) { }
        }
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify({ type: 'kill_session_success', session_id: targetSessionId })); } catch (_) { }
        }
        DB.logAudit({
          action: 'SESSION_KILLED',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice: room.hostMeta?.deviceName,
          details: { killedSessionId: targetSessionId, killedUser: target.username, killedIp: target.clientIp }
        }).catch(() => { });
      }

      return;
    }



    // --- Explicit Client Leave (Immediate Session Cleanup) ---
    if ((type === 'client_leave' || type === 'client_disconnect') && role === 'client' && currentRoomId) {
      if (ws._replacedByReconnect) {
        try { ws.close(1000, 'Stale replaced client'); } catch (_) { }
        return;
      }
      const room = rooms.get(currentRoomId);
      const clientEntry = room && room.clients && ws.sessionId ? room.clients.get(ws.sessionId) : null;
      if (clientEntry && clientEntry.ws === ws) {
        clearClientDrain(clientEntry);
        const cMachine = clientEntry.machineId || ws.machineId;
        const hMachine = room.hostMeta?.machineId;
        if (cMachine && hMachine) {
          removeRemoteEdge(cMachine, hMachine, ws.sessionId);
        }
        room.clients.delete(ws.sessionId);
        if (room.clientWs === ws) room.clientWs = null;
        broadcastSessionList(room);
        if (room.clients.size === 0) room.isStreaming = false;
        if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
          room.hostWs.send(JSON.stringify({
            type: 'client_disconnected',
            clientCount: room.clients.size,
            sessionId: ws.sessionId,
            username: ws.username
          }));
        }
      }
      try { ws.close(1000, 'Client disconnected'); } catch (_) { }
      return;
    }

    // --- Host Initiated Client Disconnect ("NGẮT PHIÊN" button on Host GUI) ---
    if ((type === 'host_disconnect_clients' || type === 'client_disconnected') && role === 'host' && currentRoomId) {
      const room = rooms.get(currentRoomId);
      if (room && room.hostWs === ws && room.clients && room.clients.size > 0) {
        console.log(`[Host Disconnected Clients] Room: ${currentRoomId} | Clearing ${room.clients.size} client session(s)`);
        removeAllEdgesForRoom(room);
        for (const client of room.clients.values()) {
          clearClientDrain(client);
          if (client.ws && client.ws.readyState === WebSocket.OPEN) {
            try {
              client.ws.send(JSON.stringify({
                type: 'session_killed',
                reason: 'host_disconnect',
                message: 'Chủ máy trạm đã ngắt phiên điều khiển từ xa.'
              }));
              client.ws.close(1000, 'Disconnected by host');
            } catch (_) { }
          }
        }
        room.clients.clear();
        room.clientWs = null;
        room.isStreaming = false;
        room.curtainActive = false;
        broadcastSessionList(room);
        DB.logAudit({
          action: 'HOST_DISCONNECTED_CLIENTS',
          roomId: currentRoomId,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          targetDevice: room.hostMeta?.deviceName,
          targetOs: room.hostMeta?.osInfo,
          details: { initiatedBy: 'host_gui' }
        }).catch(() => { });
      }
      return;
    }

    // --- Host Graceful Shutdown ---

    if (type === 'host_closing' && role === 'host' && currentRoomId) {
      const room = rooms.get(currentRoomId);
      if (!room || room.hostWs !== ws) return;
      console.log(`[Host Explicit Close] Room: ${currentRoomId}`);
      const devName = room.hostMeta?.deviceName;
      const devOs = room.hostMeta?.osInfo;
      await closeRoomClients(currentRoomId, 'Máy trạm đã tắt dịch vụ', ws);
      DB.logAudit({
        action: 'HOST_OFFLINE',
        roomId: currentRoomId,
        clientIp: ws.clientIp,
        clientDevice: ws.clientDevice,
        targetDevice: devName,
        targetOs: devOs,
        details: { status: 'stopped_by_user' }
      }).catch(() => { });
      return;
    }



    // --- Ping / Pong ---

    if (type === 'ping') {
      ws.isAlive = true;
      ws.lastActivityAt = Date.now();
      let hostOnline = undefined;
      if (role === 'client' && currentRoomId) {
        const room = rooms.get(currentRoomId);
        const hasOpenHost = Boolean(room && room.hostWs && room.hostWs.readyState === WebSocket.OPEN);
        hostOnline = hasOpenHost;
        // Proactively probe silent half-open host socket so dead hosts are detected rapidly
        if (hasOpenHost && (Date.now() - (room.hostWs.lastActivityAt || 0) > 4000)) {
          try { room.hostWs.ping(); } catch (_) { }
        }
      }
      try {
        const pongPayload = { type: 'pong', ts: data.ts };
        if (typeof hostOnline === 'boolean') pongPayload.host_online = hostOnline;
        ws.send(JSON.stringify(pongPayload));
      } catch (e) { }
      return;
    }

    if (type === 'pong') {
      ws.isAlive = true;
      ws.lastActivityAt = Date.now();
      return;
    }



    // --- Live Bidirectional Chat Message (Operator <-> Remote Host) ---

    if (type === 'chat_message' && currentRoomId) {
      const room = rooms.get(currentRoomId);
      if (room) {
        const msgText = String(data.message || '').trim();
        if (!msgText) return;
        const sender = String(data.sender || (role === 'host' ? (room.hostMeta?.deviceName || 'Máy trạm') : (ws.username || 'Kỹ thuật viên')));
        const chatPkt = JSON.stringify({
          type: 'chat_message',
          sender,
          message: msgText,
          timestamp: Date.now(),
          senderRole: role
        });



        if (role === 'client') {
          // Forward to Host Workstation

          if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
            room.hostWs.send(chatPkt);
          }

          // Broadcast to any other clients connected to the same room

          if (room.clients) {
            for (const client of room.clients.values()) {
              if (client.ws !== ws && client.ws.readyState === WebSocket.OPEN) {
                client.ws.send(chatPkt);
              }
            }
          }

          await DB.logAudit({
            action: 'CHAT_SENT_CLIENT',
            userId: ws.userId,
            username: ws.username,
            clientIp: ws.clientIp,
            clientDevice: ws.clientDevice,
            roomId: currentRoomId,
            targetDevice: room.hostMeta?.deviceName,
            targetOs: room.hostMeta?.osInfo,
            details: { sender, length: msgText.length }
          });
        } else if (role === 'host' && room.hostWs === ws) {
          // Forward from Host to ALL connected clients

          if (room.clients) {
            for (const client of room.clients.values()) {
              if (client.ws.readyState === WebSocket.OPEN) {
                client.ws.send(chatPkt);
              }
            }
          }

          await DB.logAudit({
            action: 'CHAT_SENT_HOST',
            roomId: currentRoomId,
            clientIp: ws.clientIp,
            clientDevice: ws.clientDevice,
            targetDevice: room.hostMeta?.deviceName,
            targetOs: room.hostMeta?.osInfo,
            details: { sender, length: msgText.length }
          });
        }
      }

      return;
    }



    // --- Deep Operation Audit Logging (From Client to Host) ---

    if (role === 'client' && currentRoomId) {
      const room = rooms.get(currentRoomId);
      const targetDevice = room?.hostMeta?.deviceName || 'Host-PC';
      const targetOs = room?.hostMeta?.osInfo || 'Windows';



      if (type === 'terminal_input') {
        await DB.logAudit({
          action: 'CMD_EXEC',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { command: (data.input || data.cmd || '').trim() }
        });
      } else if (type === 'file_browse_request') {
        await DB.logAudit({
          action: 'FILE_BROWSE',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { path: data.path || '' }
        });
      } else if (type === 'file_download_request') {
        await DB.logAudit({
          action: 'FILE_DOWNLOAD',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { path: data.path || '', filename: data.filename || '' }
        });
      } else if (type === 'file_upload_start') {
        await DB.logAudit({
          action: 'FILE_UPLOAD',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { filename: data.filename, size: data.total_size, path: data.dest_path }
        });
      } else if (type === 'file_delete_request') {
        await DB.logAudit({
          action: 'FILE_DELETE',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { path: data.path || '' }
        });
      } else if (type === 'file_create_folder_request') {
        await DB.logAudit({
          action: 'FILE_MKDIR',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { path: data.path || '', folderName: data.name || '' }
        });
      } else if (type === 'file_copy_request') {
        await DB.logAudit({
          action: 'FILE_COPY',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { src: data.src || '', dst: data.dst || '' }
        });
      } else if (type === 'file_move_request') {
        await DB.logAudit({
          action: 'FILE_MOVE',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { src: data.src || '', dst: data.dst || '' }
        });
      } else if (type === 'file_rename_request') {
        await DB.logAudit({
          action: 'FILE_RENAME',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { old_path: data.old_path || '', new_name: data.new_name || '' }
        });
      } else if (type === 'file_read_request') {
        await DB.logAudit({
          action: 'FILE_READ',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { path: data.filepath || '' }
        });
      } else if (type === 'file_save_request') {
        await DB.logAudit({
          action: 'FILE_SAVE',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { path: data.filepath || '', length: (data.content || '').length }
        });
      } else if (type === 'process_kill_request') {
        await DB.logAudit({
          action: 'PROCESS_KILL',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { pid: data.pid, name: data.name || '' }
        });
      } else if (type === 'power_action') {
        await DB.logAudit({
          action: 'POWER_ACTION',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { action: data.action }
        });
      } else if (type === 'block_input') {
        await DB.logAudit({
          action: 'BLOCK_INPUT',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { blocked: !!data.blocked }
        });
      } else if (type === 'tunnel_open') {
        await DB.logAudit({
          action: 'TUNNEL_OPEN',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { protocol: data.protocol || 'rdp', port: data.port, tunnel_id: data.tunnel_id }
        });
      } else if (type === 'clipboard_sync') {
        await DB.logAudit({
          action: 'CLIPBOARD_SYNC',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { length: (data.text || '').length }
        });
      } else if (type === 'clipboard_sync_image') {
        await DB.logAudit({
          action: 'CLIPBOARD_SYNC',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { type: 'image', mime: data.mime || 'image/png', size: (data.data || '').length }
        });
      } else if (type === 'clipboard_sync_files') {
        await DB.logAudit({
          action: 'CLIPBOARD_SYNC',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: { type: 'files', count: (data.files || []).length }
        });
      } else if (type === 'set_fps_limit' || type === 'set_quality_preset' || type === 'set_host_config' || type === 'request_admin_elevation' || type === 'auto_wakeup_request' || type === 'wake_on_lan_request' || type === 'file_create_request' || type === 'file_search_request' || type === 'toggle_privacy_curtain') {
        await DB.logAudit({
          action: type.toUpperCase(),
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice,
          targetOs,
          details: data
        });
      }
    }



    // --- Forward Bidirectional Control / Inputs / Files / Clipboard ---

    if (role === 'client' && currentRoomId) {
      if (ws._replacedByReconnect) return;
      const room = rooms.get(currentRoomId);
      const activeCe = room && room.clients && ws.sessionId ? room.clients.get(ws.sessionId) : null;
      if (activeCe && activeCe.ws === ws && room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
        if (type === 'request_keyframe') {
          activeCe.latestPendingFrame = null;
          if (data.flush || data.force_fresh) {
            activeCe._awaitingFreshKeyframe = true;
          }
        }
        if (type === 'toggle_privacy_curtain') {
          data.sessionId = ws.sessionId;
          data.username = ws.username;
          room.hostWs.send(JSON.stringify(data));
        } else if (
          type === 'sync_display_profile' ||
          type === 'webrtc_answer' ||
          type === 'webrtc_ice' ||
          type === 'webrtc_request_offer'
        ) {
          if (ws.sessionId) data.sessionId = ws.sessionId;
          room.hostWs.send(JSON.stringify(data));
        } else {
          room.hostWs.send(message.toString());
        }
      }
    } else if (role === 'host' && currentRoomId) {
      const room = rooms.get(currentRoomId);
      if (!room || room.hostWs !== ws) return;
      if (room) {
        if (type === 'host_ready' || type === 'resolution_changed') {
          const nw = parseInt(data.width, 10);
          const nh = parseInt(data.height, 10);
          if (nw > 0 && nh > 0) {
            if (!room.hostMeta) room.hostMeta = {};
            room.hostMeta.width = nw;
            room.hostMeta.height = nh;
            if (Array.isArray(data.monitors) && data.monitors.length > 0) {
              room.hostMeta.monitors = data.monitors;
            }
            if (!room.streamConfig) room.streamConfig = {};
            room.streamConfig.width = nw;
            room.streamConfig.height = nh;
            if (Array.isArray(data.monitors) && data.monitors.length > 0) {
              room.streamConfig.monitors = data.monitors;
            }
            DB.touchDeviceAccess(currentRoomId, room.hostMeta).catch(() => { });
          }
        } else if (type === 'display_profile_matched') {
          if (!room.streamConfig) room.streamConfig = {};
          room.streamConfig.qualityPreset = data.recommended_preset;
          if (data.host_res && data.host_res[0] > 0 && data.host_res[1] > 0) {
            room.streamConfig.width = data.host_res[0];
            room.streamConfig.height = data.host_res[1];
            if (room.hostMeta) {
              room.hostMeta.width = data.host_res[0];
              room.hostMeta.height = data.host_res[1];
            }
          }
        } else if (type === 'desktop_switched') {
          // Flush any pre-lock/pre-unlock queued frames on Relay so clients never replay old frames after Lock/Unlock
          for (const client of room.clients.values()) {
            client.latestPendingFrame = null;
            clearClientDrain(client);
            client._awaitingFreshKeyframe = true;
          }
        } else if (type === 'monitors_list') {
          if (!room.streamConfig) room.streamConfig = {};
          room.streamConfig.monitors = data.monitors;
          if (room.hostMeta && Array.isArray(data.monitors) && data.monitors.length > 0) {
            room.hostMeta.monitors = data.monitors;
            const activeMon = data.monitors.find(m => m.id === data.active_id) || data.monitors[0];
            if (activeMon && activeMon.width > 0 && activeMon.height > 0) {
              room.hostMeta.width = activeMon.width;
              room.hostMeta.height = activeMon.height;
              room.streamConfig.width = activeMon.width;
              room.streamConfig.height = activeMon.height;
              DB.touchDeviceAccess(currentRoomId, room.hostMeta).catch(() => { });
            }
          }
        } else if (type === 'stream_config') {
          if (!room.streamConfig) room.streamConfig = {};
          Object.assign(room.streamConfig, data);
        } else if (type === 'quality_preset') {
          if (!room.streamConfig) room.streamConfig = {};
          room.streamConfig.qualityPreset = data.preset;
        }
      }

      if (room && room.clients) {
        if (type === 'privacy_curtain_response') {
          room.curtainActive = !!data.enabled;
        } else if (type === 'host_capabilities' || type === 'host_config_response' || type === 'admin_elevation_response') {
          if (room.hostMeta) {
            if (data.is_admin !== undefined) room.hostMeta.isAdmin = Boolean(data.is_admin);
            if (data.host_config) room.hostMeta.hostConfig = data.host_config;
            DB.touchDeviceAccess(currentRoomId, room.hostMeta).catch(() => { });
          }
        }

        const msgStr = message.toString();
        const targetSid = data.targetSessionId ? String(data.targetSessionId) : '';
        if (targetSid && targetSid !== 'default') {
          // Never broadcast private targeted signaling (webrtc_offer/webrtc_ice) to other clients if targetSid left!
          const targetClient = room.clients.get(targetSid);
          if (targetClient && targetClient.ws && targetClient.ws.readyState === WebSocket.OPEN) {
            try { targetClient.ws.send(msgStr); } catch (_) { }
          }
        } else {
          for (const client of room.clients.values()) {
            if (client.ws.readyState === WebSocket.OPEN) {
              try { client.ws.send(msgStr); } catch (_) { }
            }
          }
        }
      }
    }
  });



  ws.on('close', async () => {
    if (currentRoomId && rooms.has(currentRoomId)) {
      const room = rooms.get(currentRoomId);
      if (role === 'host') {
        if (room && room.hostWs === ws) {
          console.log(`[Host Offline] Room: ${currentRoomId}`);
          const devName = room.hostMeta?.deviceName;
          const devOs = room.hostMeta?.osInfo;
          // Run synchronous room teardown BEFORE any DB await so a rapidly reconnecting host is never wiped
          await closeRoomClients(currentRoomId, 'Máy trạm đã ngắt kết nối', ws);
          DB.logAudit({
            action: 'HOST_OFFLINE',
            roomId: currentRoomId,
            clientIp: ws.clientIp,
            clientDevice: ws.clientDevice,
            targetDevice: devName,
            targetOs: devOs,
            details: { status: 'offline' }
          }).catch(() => { });
        } else {
          console.log(`[Stale Host Socket Closed] Room: ${currentRoomId} - ignored because active host is different`);
        }
      } else if (role === 'client') {
        if (ws._replacedByReconnect) {
          console.log(`[Stale Client Socket Closed] Room: ${currentRoomId} | Session: ${ws.sessionId} - ignored (replaced by reconnect)`);
          return;
        }
        // Immediate synchronous state cleanup ONLY if this socket is still the active socket for ws.sessionId
        if (room && room.clients) {
          const clientEntry = room.clients.get(ws.sessionId);
          if (!clientEntry || clientEntry.ws !== ws) {
            console.log(`[Stale Client Socket Closed] Room: ${currentRoomId} | Session: ${ws.sessionId} - ignored because active client socket is different`);
            return;
          }
          console.log(`[Client Disconnected] Room: ${currentRoomId} | Session: ${ws.sessionId}`);
          clearClientDrain(clientEntry);
          const cMachine = clientEntry.machineId || ws.machineId;
          const hMachine = room.hostMeta?.machineId;
          if (cMachine && hMachine) {
            removeRemoteEdge(cMachine, hMachine, ws.sessionId);
          }
          room.clients.delete(ws.sessionId);
          if (room.clientWs === ws) room.clientWs = null;
          broadcastSessionList(room);
          if (room.clients.size === 0) room.isStreaming = false;
          if (room.clients.size === 0 && room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
            room.hostWs.send(JSON.stringify({ type: 'client_disconnected', clientCount: 0 }));
          } else if (room.clients.size > 0 && room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
            room.hostWs.send(JSON.stringify({
              type: 'client_disconnected',
              clientCount: room.clients.size,
              sessionId: ws.sessionId,
              username: ws.username
            }));
          }
        } else {
          console.log(`[Client Disconnected] Room: ${currentRoomId} | Session: ${ws.sessionId}`);
        }

        const durationSec = Math.round((Date.now() - (ws.connectTime || Date.now())) / 1000);
        DB.logAudit({
          action: 'SESSION_DISCONNECTED',
          userId: ws.userId,
          username: ws.username,
          clientIp: ws.clientIp,
          clientDevice: ws.clientDevice,
          roomId: currentRoomId,
          targetDevice: room?.hostMeta?.deviceName,
          targetOs: room?.hostMeta?.osInfo,
          details: { durationSec, durationText: `${durationSec}s`, sessionId: ws.sessionId }
        }).catch(() => { });
      }

      if (rooms.get(currentRoomId) === room && !room.hostWs && (!room.clients || room.clients.size === 0)) {
        rooms.delete(currentRoomId);
      }
    }
  });
});



// Heartbeat sweep (10s default for rapid dead-host / half-open TCP detection)

const WS_HEARTBEAT_INTERVAL_MS = Math.max(3000, parseInt(process.env.WS_HEARTBEAT_MS, 10) || 10000);
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (_) { }
  });
}, WS_HEARTBEAT_INTERVAL_MS);



server.listen(PORT, '0.0.0.0', () => {
  const adapterInfo = DB.getAdapterInfo();
  console.log(`====================================================`);
  console.log(`  MEIKOVA RELAY ENTERPRISE - RELAY & REST API SERVER `);
  console.log(`====================================================`);
  console.log(`* Local Web UI & Relay: http://localhost:${PORT}`);
  console.log(`* Auth REST API:        http://localhost:${PORT}/api/auth`);
  console.log(`* Devices REST API:     http://localhost:${PORT}/api/devices`);
  console.log(`* Database:             ${adapterInfo.isTurso ? 'Turso Cloud SQLite' : 'SQLite WAL (meikova_relay.db)'}`);
  console.log(`====================================================`);
  if (process.argv.includes('--tunnel') || process.env.AUTO_TUNNEL === '1') {
    tunnelManager.start(PORT)
      .then(st => console.log(`* Cloudflare Tunnel:    ${st.url}`))
      .catch(e => console.error(`* Tunnel Auto-start:    [!] ${e.message}`));
  }
});

