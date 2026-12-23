import * as http from 'node:http';
import * as net from 'node:net';
import { assertNotInternal, defaultResolver, type Resolver, type ToolkitConfig } from '@3dx/core';

export interface EgressProxy {
  url: string;
  close(): Promise<void>;
}

/**
 * Loopback-only forward proxy that the headless browser is forced through. Request interception never sees redirect
 * hops, but a proxy sees every connection. Each target is resolved and checked here, and the upstream socket is
 * opened to that exact address, which also closes the DNS-rebinding window.
 */
export async function startEgressProxy(config: ToolkitConfig, blocked: string[], resolver: Resolver = defaultResolver): Promise<EgressProxy> {
  const sockets = new Set<net.Socket>();
  const track = (s: net.Socket): void => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => s.destroy());
  };
  const refuse = (target: string, e: unknown): void => void blocked.push(`${target} (${(e as Error).message})`);

  // Plain HTTP arrives with an absolute URL.
  const server = http.createServer((req, res) => {
    void (async () => {
      const raw = req.url ?? '';
      try {
        const target = new URL(raw);
        if (target.protocol !== 'http:') throw new Error(`Protocol not allowed: ${target.protocol}`);
        const address = (await assertNotInternal(target.href, config, resolver))!;
        const headers: http.OutgoingHttpHeaders = { ...req.headers, host: target.host };
        delete headers['proxy-connection'];
        delete headers['proxy-authorization'];
        const upstream = http.request(
          { host: address, port: target.port || 80, method: req.method, path: target.pathname + target.search, headers },
          (reply) => {
            res.writeHead(reply.statusCode ?? 502, reply.headers);
            reply.pipe(res);
          },
        );
        upstream.on('error', () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        req.pipe(upstream);
      } catch (e) {
        refuse(raw, e);
        res.writeHead(403, { 'content-type': 'text/plain' }).end('Blocked by network policy');
      }
    })();
  });

  // HTTPS and WebSockets arrive as CONNECT host:port tunnels.
  server.on('connect', (req, client: net.Socket, head: Buffer) => {
    track(client);
    void (async () => {
      const authority = req.url ?? '';
      try {
        const target = new URL(`https://${authority}`);
        const address = (await assertNotInternal(target.href, config, resolver))!;
        const upstream = net.connect(Number(target.port || 443), address, () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        track(upstream);
        upstream.on('close', () => client.destroy());
        client.on('close', () => upstream.destroy());
      } catch (e) {
        refuse(authority, e);
        client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      }
    })();
  });
  server.on('connection', track);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref();
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
