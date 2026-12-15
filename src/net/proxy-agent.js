'use strict';
/**
 * Per-line proxy agent (SOCKS5 or HTTP CONNECT).
 *
 * The agent is passed to the transport for BOTH the WebSocket and media
 * uploads/downloads. Without the second, files left from the server's own IP
 * while the chat went through the proxy: WhatsApp saw one session from two
 * IPs at once.
 *
 * Replaces the common pattern of patching `https.globalAgent`, which (1)
 * leaked one line's proxy into every other line connecting in parallel,
 * (2) relied on spotting "whatsapp" in the hostname (fails for IP targets),
 * and (3) piled up wrappers on every reconnect.
 *
 * `socks` and `https-proxy-agent` are optional peer dependencies.
 */

const https = require('https');
const tls = require('tls');

/** host:port only. Proxy credentials must never reach a log. */
function proxyLabel(proxyUrl) {
  if (!proxyUrl) return 'direct';
  try {
    const u = new URL(proxyUrl);
    return u.hostname + (u.port ? ':' + u.port : '');
  } catch (_) {
    return 'proxy';
  }
}

function optionalRequire(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') {
      throw new Error(`wacable: this proxy type needs the optional dependency "${name}" (npm install ${name})`);
    }
    throw err;
  }
}

/**
 * @param {string} proxyUrl socks5://user:pass@host:port or http(s)://user:pass@host:port
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs] fail fast when the proxy is dead (default 15 s)
 * @returns {import('https').Agent | null}
 */
function createProxyAgent(proxyUrl, { timeoutMs = 15000 } = {}) {
  if (!proxyUrl) return null;
  const url = new URL(proxyUrl);

  if (/^https?:$/i.test(url.protocol)) {
    const { HttpsProxyAgent } = optionalRequire('https-proxy-agent');
    return new HttpsProxyAgent(proxyUrl, { keepAlive: true });
  }

  if (!/^socks5h?:$/i.test(url.protocol)) throw new Error(`wacable: unsupported proxy protocol ${url.protocol}`);
  const { SocksClient } = optionalRequire('socks');
  const proxy = {
    host: url.hostname,
    port: parseInt(url.port, 10) || 1080,
    type: 5,
    userId: decodeURIComponent(url.username) || undefined,
    password: decodeURIComponent(url.password) || undefined
  };

  // NOTE: `createConnection` passed to the Agent CONSTRUCTOR is silently
  // ignored; it must be assigned on the instance.
  const agent = new https.Agent({ keepAlive: true });
  agent.createConnection = (options, callback) => {
    const host = options.hostname || options.host;
    const port = options.port || 443;
    SocksClient.createConnection({ proxy, command: 'connect', destination: { host, port }, timeout: timeoutMs }, (err, info) => {
      if (err) return callback(err);
      // https.Agent expects a socket with TLS already negotiated: wrap the raw
      // tunnel ourselves, or wss:// never completes its handshake.
      let settled = false;
      const socket = tls.connect({ socket: info.socket, servername: host });
      socket.once('secureConnect', () => { if (!settled) { settled = true; callback(null, socket); } });
      socket.once('error', (e) => { if (!settled) { settled = true; callback(e); } });
    });
  };
  agent.wacableProxy = proxyLabel(proxyUrl);
  return agent;
}

module.exports = { createProxyAgent, proxyLabel };
