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
import https from 'node:https';
import tls from 'node:tls';
import { createRequire } from 'node:module';
import { errorCode } from '../util/logger';

// Works from both the ESM and the CJS build.
const requireOptional = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);

export type ProxyAgent = https.Agent & { wacableProxy?: string };

/** host:port only. Proxy credentials must never reach a log. */
export function proxyLabel(proxyUrl: string | null | undefined): string {
  if (!proxyUrl) return 'direct';
  try {
    const u = new URL(proxyUrl);
    return u.hostname + (u.port ? ':' + u.port : '');
  } catch {
    return 'proxy';
  }
}

function optionalRequire(name: string): any {
  try {
    return requireOptional(name);
  } catch (err) {
    if (errorCode(err) === 'MODULE_NOT_FOUND') {
      throw new Error(`wacable: this proxy type needs the optional dependency "${name}" (npm install ${name})`);
    }
    throw err;
  }
}

/**
 * @param proxyUrl socks5://user:pass@host:port or http(s)://user:pass@host:port
 * @param opts.timeoutMs fail fast when the proxy is dead (default 15 s)
 */
export function createProxyAgent(proxyUrl: string | null | undefined, { timeoutMs = 15000 }: { timeoutMs?: number } = {}): ProxyAgent | null {
  if (!proxyUrl) return null;
  const url = new URL(proxyUrl);

  if (/^https?:$/i.test(url.protocol)) {
    const { HttpsProxyAgent } = optionalRequire('https-proxy-agent');
    return new HttpsProxyAgent(proxyUrl, { keepAlive: true }) as ProxyAgent;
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
  const agent = new https.Agent({ keepAlive: true }) as ProxyAgent;
  (agent as any).createConnection = (options: { hostname?: string; host?: string; port?: number }, callback: (err: Error | null, socket?: tls.TLSSocket) => void) => {
    const host = options.hostname || options.host || '';
    const port = options.port || 443;
    SocksClient.createConnection({ proxy, command: 'connect', destination: { host, port }, timeout: timeoutMs }, (err: Error | null, info: { socket: import('node:net').Socket }) => {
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
