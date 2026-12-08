'use strict';
// Internal DNS lookups by IP address when ALLOWED_DOMAINS is set.
// An address can never end in an allowed domain, so it must not be refused for that reason.
// What is restricted is the answer: only host names inside the allowed domains come back.
// The DNS resolver is replaced by a stub, so no network is used.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs   = require('node:fs');
const os   = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netrecon-rev-'));
process.env.STATS_DIR       = dir;
process.env.DNS_SERVERS     = '192.0.2.53';
process.env.ALLOWED_DOMAINS = 'corp.local,lab.example.com';

const asked = [];
const ptr = (host) => ({ type: 'PTR', name: 'x', data: host, ttl: 60 });
const answers = {
  '5.1.168.192.in-addr.arpa':  [ptr('server01.corp.local')],
  '6.1.168.192.in-addr.arpa':  [ptr('outsider.example.org')],
  '7.1.168.192.in-addr.arpa':  [ptr('a.corp.local'), ptr('b.other.net')],
  '8.1.168.192.in-addr.arpa':  [],
};
const resolverPath = require.resolve('../lib/resolver');
require.cache[resolverPath] = { id: resolverPath, filename: resolverPath, loaded: true, exports: {
  ipToArpa: ip => ip.split('.').reverse().join('.') + '.in-addr.arpa',
  dohFetch: async () => ({}),
  resolveAll: async (name, type) => { asked.push(name + ' ' + type); return answers[name] || (type === 'A' ? [{ type: 'A', name, data: '10.0.0.1', ttl: 60 }] : []); },
} };
const { handleResolve, handleResolveAll } = require('../lib/handlers');

after(() => fs.rmSync(dir, { recursive: true, force: true }));

function call(handler, query) {
  return new Promise(resolve => {
    const res = {
      writableEnded: false, headersSent: false,
      writeHead(status) { this.status = status; },
      end(body) { this.writableEnded = true; resolve({ status: this.status, body: JSON.parse(body) }); },
    };
    handler({}, res, query);
  });
}

test('an IP lookup is not refused for being outside the allowed domains', async () => {
  const r = await call(handleResolveAll, { name: '192.168.1.5' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.records.map(x => x.data), ['server01.corp.local']);
  assert.ok(asked.includes('5.1.168.192.in-addr.arpa PTR'), 'the reverse name was queried');
});

test('a host name outside the allowed domains is still refused', async () => {
  const r = await call(handleResolveAll, { name: 'www.example.org' });
  assert.equal(r.status, 403);
  assert.equal((await call(handleResolve, { name: 'www.example.org', type: 'A' })).status, 403);
  assert.equal((await call(handleResolveAll, { name: 'corp.local.evil.com' })).status, 403);
});

test('an allowed host name still works', async () => {
  const r = await call(handleResolveAll, { name: 'server01.corp.local' });
  assert.equal(r.status, 200);
  assert.ok(r.body.records.length > 0);
});

test('names outside the allowed domains are not given away through an address', async () => {
  const outsider = await call(handleResolveAll, { name: '192.168.1.6' });
  assert.equal(outsider.status, 200);
  assert.deepEqual(outsider.body.records, []);
  const mixed = await call(handleResolveAll, { name: '192.168.1.7' });
  assert.deepEqual(mixed.body.records.map(x => x.data), ['a.corp.local']);
});

test('an address with no reverse record answers with nothing, not an error', async () => {
  const r = await call(handleResolveAll, { name: '192.168.1.8' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.records, []);
});

test('the single-type lookup follows the same rule for PTR of an address', async () => {
  const ok = await call(handleResolve, { name: '192.168.1.5', type: 'PTR' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.records.map(x => x.data), ['server01.corp.local']);
  const hidden = await call(handleResolve, { name: '192.168.1.6', type: 'PTR' });
  assert.deepEqual(hidden.body.records, []);
  // An address is only special for PTR. Asking for its A record is still a name outside the list.
  assert.equal((await call(handleResolve, { name: '192.168.1.5', type: 'A' })).status, 403);
});

test('bad input is still rejected', async () => {
  assert.equal((await call(handleResolveAll, { name: '' })).status, 400);
  assert.equal((await call(handleResolveAll, { name: 'bad name!' })).status, 400);
  // Not a valid address, so it is treated as a name, and it is outside the allowed domains
  assert.equal((await call(handleResolveAll, { name: '999.1.1.1' })).status, 403);
});
