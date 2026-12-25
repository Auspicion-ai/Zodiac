import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createServiceHarness } from './harness.ts';
import {
  ServiceApiStartupError,
  createServiceHttpServer,
  startServiceHttpServer,
  type ServiceTlsOptions,
} from '../../src/service-api/index.ts';

const HOST = '127.0.0.1';
const PASSPHRASE = 'zodiac-test-passphrase';

const fixture = (name: string): Buffer =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

const CA_CERT = fixture('ca.crt');
const SERVER_CERT = fixture('server.crt');
const SERVER_KEY = fixture('server.key');
const ENCRYPTED_SERVER_KEY = fixture('encrypted-server.key');
const CLIENT_CERT = fixture('client.crt');
const CLIENT_KEY = fixture('client.key');
const UNTRUSTED_CLIENT_CERT = fixture('untrusted-client.crt');
const UNTRUSTED_CLIENT_KEY = fixture('untrusted-client.key');

const BASE_TLS: ServiceTlsOptions = {
  key: SERVER_KEY,
  cert: SERVER_CERT,
  minVersion: 'TLSv1.2',
};

function jsonBody(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

function httpsCall(
  port: number,
  options: {
    readonly method?: string;
    readonly path?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string | Buffer;
    readonly ca?: string | Buffer;
    readonly cert?: string | Buffer;
    readonly key?: string | Buffer;
    readonly rejectUnauthorized?: boolean;
    readonly servername?: string;
    readonly minVersion?: 'TLSv1.2' | 'TLSv1.3';
    readonly maxVersion?: 'TLSv1.2' | 'TLSv1.3';
    readonly hostHeader?: string;
  } = {},
): Promise<{ readonly status: number; readonly headers: IncomingHttpHeaders; readonly text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: HOST,
        port,
        servername: options.servername ?? 'localhost',
        method: options.method ?? 'GET',
        path: options.path ?? '/v1/health',
        headers: {
          host: options.hostHeader ?? `${HOST}:${port}`,
          ...(options.headers ?? {}),
        },
        ...(options.ca !== undefined ? { ca: options.ca } : {}),
        ...(options.cert !== undefined ? { cert: options.cert } : {}),
        ...(options.key !== undefined ? { key: options.key } : {}),
        ...(options.rejectUnauthorized !== undefined
          ? { rejectUnauthorized: options.rejectUnauthorized }
          : {}),
        ...(options.minVersion !== undefined ? { minVersion: options.minVersion } : {}),
        ...(options.maxVersion !== undefined ? { maxVersion: options.maxVersion } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.end(options.body);
    else req.end();
  });
}

function plainHttpCall(port: number): Promise<{ readonly status: number; readonly text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: HOST,
        port,
        method: 'GET',
        path: '/v1/health',
        headers: { host: `${HOST}:${port}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('committed TLS fixtures carry backdated 2020-2040 validity and localhost SANs', () => {
  const certs = [CA_CERT, SERVER_CERT, CLIENT_CERT, UNTRUSTED_CLIENT_CERT];
  for (const pem of certs) {
    const cert = new X509Certificate(pem);
    assert.equal(new Date(cert.validFrom).getUTCFullYear(), 2020);
    assert.equal(new Date(cert.validTo).getUTCFullYear(), 2040);
    assert.ok(Date.parse(cert.validFrom) <= Date.now());
    assert.ok(Date.parse(cert.validTo) > Date.now());
  }
  const server = new X509Certificate(SERVER_CERT);
  assert.ok(String(server.subjectAltName ?? '').includes('DNS:localhost'));
  assert.ok(String(server.subjectAltName ?? '').includes('IP Address:127.0.0.1'));
});

test('TLS HTTPS listener serves health with protocol/secure handle info and CA validation', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const controller = createServiceHttpServer(api, {
    host: HOST,
    port: 0,
    tls: { ...BASE_TLS, ca: CA_CERT },
  });
  assert.equal(controller.protocol, 'https');
  assert.equal(controller.secure, true);
  const handle = await controller.start();
  try {
    assert.equal(handle.protocol, 'https');
    assert.equal(handle.secure, true);
    assert.equal(handle.baseUrl, `https://${HOST}:${handle.port}`);
    assert.equal(handle.url, handle.baseUrl);
    assert.ok(handle.baseUrl.startsWith('https://'));

    const before = harness.logSink.records.length;
    const health = await httpsCall(handle.port, { ca: CA_CERT });
    assert.equal(health.status, 200);
    assert.ok(
      String(health.headers['content-type'] ?? '').startsWith('application/json'),
    );
    const body = jsonBody(health.text);
    assert.equal(body.ok, true);
    assert.equal((body.value as Record<string, unknown>).status, 'ok');
    assert.equal(harness.logSink.records.length, before);

    // Same-origin is https://<Host> on the TLS listener; plain http origin is refused.
    const sameOrigin = await httpsCall(handle.port, {
      ca: CA_CERT,
      headers: { origin: `https://${HOST}:${handle.port}` },
    });
    assert.equal(sameOrigin.status, 200);
    const httpOrigin = await httpsCall(handle.port, {
      ca: CA_CERT,
      headers: { origin: `http://${HOST}:${handle.port}` },
    });
    assert.equal(httpOrigin.status, 403);
    assert.equal(jsonBody(httpOrigin.text).refusal, 'forbidden');

    // Key/certificate material never appears in structured logs.
    const logs = JSON.stringify(harness.logSink.records);
    assert.equal(logs.includes('BEGIN PRIVATE KEY'), false);
    assert.equal(logs.includes('BEGIN CERTIFICATE'), false);
    assert.equal(logs.includes('BEGIN RSA PRIVATE KEY'), false);
  } finally {
    await handle.close();
  }
});

test('TLS rejects untrusted server certificate and missing CA validation', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const handle = await startServiceHttpServer(api, {
    host: HOST,
    port: 0,
    tls: BASE_TLS,
  });
  try {
    // Default rejectUnauthorized with no CA rejects the private-CA server chain.
    await assert.rejects(() => httpsCall(handle.port), (err: unknown) => err instanceof Error);
    // Explicit rejectUnauthorized:false reaches the listener (test-only opt-out).
    const insecure = await httpsCall(handle.port, { rejectUnauthorized: false });
    assert.equal(insecure.status, 200);
  } finally {
    await handle.close();
  }
});

test('mTLS requires a CA-trusted client certificate and accepts CA arrays', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const handle = await startServiceHttpServer(api, {
    host: HOST,
    port: 0,
    tls: {
      ...BASE_TLS,
      ca: [CA_CERT, CA_CERT.toString('utf8')],
      requestCert: true,
      rejectUnauthorized: true,
    },
  });
  try {
    const ok = await httpsCall(handle.port, {
      ca: CA_CERT,
      cert: CLIENT_CERT,
      key: CLIENT_KEY,
    });
    assert.equal(ok.status, 200);
    assert.equal(jsonBody(ok.text).ok, true);

    // Missing client certificate fails the handshake.
    const logsBefore = harness.logSink.records.length;
    await assert.rejects(
      () => httpsCall(handle.port, { ca: CA_CERT }),
      (err: unknown) => err instanceof Error,
    );

    // Certificate signed by an untrusted issuer fails the handshake.
    await assert.rejects(
      () =>
        httpsCall(handle.port, {
          ca: CA_CERT,
          cert: UNTRUSTED_CLIENT_CERT,
          key: UNTRUSTED_CLIENT_KEY,
        }),
      (err: unknown) => err instanceof Error,
    );
    assert.equal(harness.logSink.records.length, logsBefore);
  } finally {
    await handle.close();
  }
});

test('TLS minVersion enforces protocol floor and encrypted key passphrase good/bad', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const handle = await startServiceHttpServer(api, {
    host: HOST,
    port: 0,
    tls: {
      key: ENCRYPTED_SERVER_KEY,
      cert: SERVER_CERT,
      passphrase: PASSPHRASE,
      minVersion: 'TLSv1.3',
    },
  });
  try {
    const ok = await httpsCall(handle.port, {
      ca: CA_CERT,
      minVersion: 'TLSv1.3',
    });
    assert.equal(ok.status, 200);
    assert.equal(jsonBody(ok.text).ok, true);
    // Client capped below the configured server floor cannot handshake.
    await assert.rejects(
      () =>
        httpsCall(handle.port, {
          ca: CA_CERT,
          maxVersion: 'TLSv1.2',
        }),
      (err: unknown) => err instanceof Error,
    );
    assert.equal(JSON.stringify(harness.logSink.records).includes(PASSPHRASE), false);
  } finally {
    await handle.close();
  }

  for (const bad of [
    { key: ENCRYPTED_SERVER_KEY, cert: SERVER_CERT },
    { key: ENCRYPTED_SERVER_KEY, cert: SERVER_CERT, passphrase: 'WRONG-PASSPHRASE-CANARY' },
  ]) {
    assert.throws(
      () => createServiceHttpServer(api, { host: HOST, port: 0, tls: bad as never }),
      (err: unknown) => {
        assert.ok(err instanceof ServiceApiStartupError);
        assert.equal(err.refusal, 'validation_error');
        assert.equal(err.field, 'tls');
        const text = `${err.message} ${err.stack ?? ''}`;
        assert.equal(text.includes('WRONG-PASSPHRASE-CANARY'), false);
        assert.equal(text.includes('BEGIN ENCRYPTED PRIVATE KEY'), false);
        return true;
      },
    );
  }
});

test('plaintext HTTP to an HTTPS listener does not downgrade and logs no TLS errors', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const handle = await startServiceHttpServer(api, {
    host: HOST,
    port: 0,
    tls: BASE_TLS,
  });
  try {
    const before = harness.logSink.records.length;
    await assert.rejects(() => plainHttpCall(handle.port), (err: unknown) => err instanceof Error);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.logSink.records.length, before);
    // HTTPS still works after the malformed plaintext connection.
    const ok = await httpsCall(handle.port, { ca: CA_CERT });
    assert.equal(ok.status, 200);
  } finally {
    await handle.close();
  }
});

test('plain HTTP non-loopback bind remains refused while TLS accepts and starts non-loopback', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  assert.throws(
    () => createServiceHttpServer(api, { host: '0.0.0.0', port: 0 }),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'validation_error' &&
      err.field === 'host' &&
      err.subject === 'transport.insecure_bind',
  );
  const controller = createServiceHttpServer(api, {
    host: '0.0.0.0',
    port: 0,
    tls: BASE_TLS,
  });
  assert.equal(controller.protocol, 'https');
  assert.equal(controller.secure, true);
  const handle = await controller.start();
  try {
    assert.equal(handle.host, '0.0.0.0');
    assert.equal(handle.protocol, 'https');
    assert.equal(handle.secure, true);
    const health = await httpsCall(handle.port, {
      ca: CA_CERT,
      hostHeader: `0.0.0.0:${handle.port}`,
    });
    assert.equal(health.status, 200);
    assert.equal(jsonBody(health.text).ok, true);
  } finally {
    await handle.close();
  }
});

test('invalid TLS configuration is rejected at construction with canonical errors and no raw leaks', () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const badConfigs: ReadonlyArray<{
    readonly name: string;
    readonly tls: unknown;
    readonly field: string;
  }> = [
    { name: 'missing-cert', tls: { key: SERVER_KEY }, field: 'tls.cert' },
    { name: 'missing-key', tls: { cert: SERVER_CERT }, field: 'tls.key' },
    { name: 'empty-key-string', tls: { key: '', cert: SERVER_CERT }, field: 'tls.key' },
    { name: 'whitespace-key', tls: { key: '   ', cert: SERVER_CERT }, field: 'tls.key' },
    { name: 'empty-key-buffer', tls: { key: Buffer.alloc(0), cert: SERVER_CERT }, field: 'tls.key' },
    { name: 'empty-cert', tls: { key: SERVER_KEY, cert: '' }, field: 'tls.cert' },
    { name: 'empty-cert-buffer', tls: { key: SERVER_KEY, cert: Buffer.alloc(0) }, field: 'tls.cert' },
    { name: 'empty-ca-array', tls: { ...BASE_TLS, ca: [] }, field: 'tls.ca' },
    { name: 'empty-ca-string', tls: { ...BASE_TLS, ca: '' }, field: 'tls.ca' },
    { name: 'bad-ca-entry', tls: { ...BASE_TLS, ca: [''] }, field: 'tls.ca' },
    {
      name: 'malformed-ca-string',
      tls: { ...BASE_TLS, ca: 'SECRET-CA-CANARY' },
      field: 'tls.ca',
    },
    {
      name: 'malformed-ca-array',
      tls: { ...BASE_TLS, ca: [CA_CERT, 'not-a-certificate'] },
      field: 'tls.ca',
    },
    { name: 'request-cert-type', tls: { ...BASE_TLS, requestCert: 'yes' }, field: 'tls.requestCert' },
    {
      name: 'reject-unauthorized-type',
      tls: { ...BASE_TLS, rejectUnauthorized: 'no' },
      field: 'tls.rejectUnauthorized',
    },
    {
      name: 'partial-mtls',
      tls: { ...BASE_TLS, rejectUnauthorized: true },
      field: 'tls.rejectUnauthorized',
    },
    { name: 'bad-min-version', tls: { ...BASE_TLS, minVersion: 'TLSv1' }, field: 'tls.minVersion' },
    { name: 'bad-passphrase-type', tls: { ...BASE_TLS, passphrase: 42 }, field: 'tls.passphrase' },
    { name: 'empty-passphrase', tls: { ...BASE_TLS, passphrase: '' }, field: 'tls.passphrase' },
    { name: 'unknown-key', tls: { ...BASE_TLS, ciphers: 'DEFAULT' }, field: 'tls' },
    { name: 'non-object', tls: 'tls', field: 'tls' },
    { name: 'null-object', tls: null, field: 'tls' },
    {
      name: 'key-cert-mismatch',
      tls: { key: CLIENT_KEY, cert: SERVER_CERT },
      field: 'tls',
    },
    {
      name: 'malformed-pem',
      tls: {
        key: 'SECRET-KEY-CANARY',
        cert: 'SECRET-CERT-CANARY',
        passphrase: 'PASSPHRASE-CANARY',
      },
      field: 'tls',
    },
  ];
  for (const entry of badConfigs) {
    assert.throws(
      () =>
        createServiceHttpServer(api, {
          host: HOST,
          port: 0,
          tls: entry.tls as never,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ServiceApiStartupError, entry.name);
        assert.equal(err.refusal, 'validation_error', entry.name);
        assert.equal(err.field, entry.field, entry.name);
        const text = `${err.message} ${err.stack ?? ''}`;
        assert.equal(text.includes('SECRET-KEY-CANARY'), false, entry.name);
        assert.equal(text.includes('SECRET-CERT-CANARY'), false, entry.name);
        assert.equal(text.includes('PASSPHRASE-CANARY'), false, entry.name);
        assert.equal(text.includes('SECRET-CA-CANARY'), false, entry.name);
        assert.equal(text.includes('BEGIN PRIVATE KEY'), false, entry.name);
        return true;
      },
    );
  }
  assert.equal(harness.logSink.records.length, 0);
});


test('TLS requestCert with rejectUnauthorized false accepts optional client certificates', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const handle = await startServiceHttpServer(api, {
    host: HOST,
    port: 0,
    tls: {
      ...BASE_TLS,
      ca: CA_CERT,
      requestCert: true,
      rejectUnauthorized: false,
    },
  });
  try {
    const noClientCert = await httpsCall(handle.port, { ca: CA_CERT });
    assert.equal(noClientCert.status, 200);
    assert.equal(jsonBody(noClientCert.text).ok, true);
    const withClientCert = await httpsCall(handle.port, {
      ca: CA_CERT,
      cert: CLIENT_CERT,
      key: CLIENT_KEY,
    });
    assert.equal(withClientCert.status, 200);
    assert.equal(jsonBody(withClientCert.text).ok, true);
  } finally {
    await handle.close();
  }
});

test('mTLS accepts DER-buffer CA material', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const caDer = new X509Certificate(CA_CERT).raw;
  assert.ok(Buffer.isBuffer(caDer));
  const handle = await startServiceHttpServer(api, {
    host: HOST,
    port: 0,
    tls: {
      ...BASE_TLS,
      ca: caDer,
      requestCert: true,
      rejectUnauthorized: true,
    },
  });
  try {
    const ok = await httpsCall(handle.port, {
      ca: CA_CERT,
      cert: CLIENT_CERT,
      key: CLIENT_KEY,
    });
    assert.equal(ok.status, 200);
    assert.equal(jsonBody(ok.text).ok, true);
    await assert.rejects(
      () => httpsCall(handle.port, { ca: CA_CERT }),
      (err: unknown) => err instanceof Error,
    );
  } finally {
    await handle.close();
  }
});
