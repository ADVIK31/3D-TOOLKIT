import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as tls from 'node:tls';
import * as https from 'node:https';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createConfig } from '@3dx/core';
import { startEgressProxy } from '@3dx/server';
import { tmpProject } from '../helpers/index.js';

/** Sends CONNECT to the proxy and resolves with the status line and the raw socket. */
function connect(proxyUrl: string, authority: string): Promise<{ status: string; socket: net.Socket }> {
  const { port } = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), '127.0.0.1', () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    socket.once('data', (d) => resolve({ status: d.toString().split('\r\n')[0]!, socket }));
    socket.once('error', reject);
  });
}

describe('egress proxy CONNECT tunnels (HTTPS / wss)', () => {
  it('tunnels a real TLS exchange to an allowed target and refuses the rest', { skip: process.platform === 'win32' }, async () => {
    const dir = tmpProject();
    const key = path.join(dir, 'k.pem');
    const cert = path.join(dir, 'c.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_q, s) => s.end('over-tls'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as net.AddressInfo;
    const blocked: string[] = [];
    const proxy = await startEgressProxy(createConfig({ allowedHosts: ['127.0.0.1'], allowLocal: true }), blocked);
    try {
      const ok = await connect(proxy.url, `127.0.0.1:${port}`);
      assert.match(ok.status, /200/);
      const body = await new Promise<string>((resolve, reject) => {
        // self-signed test certificate
        const secure = tls.connect({ socket: ok.socket, rejectUnauthorized: false }, () => secure.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
        let data = '';
        secure.on('data', (c) => (data += c));
        secure.on('end', () => resolve(data));
        secure.on('error', reject);
      });
      assert.match(body, /over-tls/);
      for (const target of ['169.254.169.254:443', '10.0.0.1:443', '127.0.0.2:443', 'printer.local:443']) {
        const res = await connect(proxy.url, target);
        assert.match(res.status, /403/, target);
        res.socket.destroy();
      }
      assert.equal(blocked.length, 4);
    } finally {
      await proxy.close();
      server.closeAllConnections();
      server.close();
    }
  });
});
