import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAuditLog } from '../src/audit.js';
import { CadrankError, LOG_BOTS, NETLINK_FILTER, flattenCrawls, toFloat } from '../src/cadrank.js';
import { CadrankClient, encodeKeyword, parseCsv } from '../src/cadrank.js';
import { parseArguments, positiveInteger } from '../src/cli.js';

test('Cadrank sends its key, retries transient errors and parses CSV', async () => {
  const calls = [];
  const responses = [new Response('busy', { status: 503 }), new Response('﻿keyword,volume\n"a, b",10\n', { status: 200 })];
  const client = new CadrankClient({
    apiKey: 'key',
    sleep: async () => undefined,
    fetchImpl: async (url, options) => {
      calls.push({ url, key: new Headers(options.headers).get('X-AUTH-TOKEN') });
      return responses.shift();
    },
  });

  assert.deepEqual(await client.related('ski de rando'), [{ keyword: 'a, b', volume: '10' }]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { url: 'https://cadrank.piedweb.com/_api/search/related/ski+de+rando', key: 'key' });
  assert.equal(encodeKeyword(' été  2026 '), '%C3%A9t%C3%A9+2026');
  assert.deepEqual(parseCsv(''), []);
});

test('CLI arguments: flags, inline values and --', () => {
  assert.deepEqual(parseArguments(['pull', 'a.com', '--no-publish', '--code', '302', '--alt=Un texte', '--', '--literal']), {
    positionals: ['pull', 'a.com', '--literal'],
    flags: { 'no-publish': true, code: '302', alt: 'Un texte' },
  });
  assert.equal(positiveInteger('25'), 25);
  assert.equal(positiveInteger(undefined, 5), 5);
  assert.throws(() => positiveInteger('2x'), /Entier/);
});

function cadrank(routes, options = {}) {
  const calls = [];
  const client = new CadrankClient({
    apiKey: 'key',
    sleep: async () => undefined,
    fetchImpl: async (url, init) => {
      const { pathname } = new URL(url);
      calls.push({ url, method: init.method, headers: new Headers(init.headers), body: init.body });
      const handler = routes[`${init.method} ${decodeURIComponent(pathname)}`];
      if (!handler) return new Response('not found', { status: 404 });
      return typeof handler === 'function' ? handler({ url }) : handler.clone();
    },
    ...options,
  });
  return { client, calls };
}

const PROJECTS = [
  { id: 1, name: 'Site', crawls: [
    { host: 'www.example.com', hashId: 'Abc', name: 'principal' },
    { host: 'www.example.com', hashId: 'Def', name: 'vide' },
    { startUrl: 'blog.example.org/fr/', hashId: 'Ghi' },
    null,
  ] },
  { id: 2, name: 'Autre', crawls: [{ startUrl: 'https://Shop.Example.net:8443/x', hashId: 'Jkl' }, { startUrl: 'https://' }] },
  'junk',
];

test('Cadrank memoises projects until refresh() and refuses an ambiguous crawl', async () => {
  const { client, calls } = cadrank({ 'GET /_api/projects': () => Response.json({ projects: PROJECTS }) });

  assert.equal((await client.crawl('blog.example.org')).crawlId, 'Ghi');
  assert.equal((await client.crawl('https://shop.example.net/')).host, 'shop.example.net');
  assert.equal((await client.crawl('Def')).name, 'vide');
  await assert.rejects(client.crawl('example.com'), (error) => {
    assert.ok(error instanceof CadrankError);
    assert.match(error.message, /« example\.com » est crawlé 2 fois sur l’instance fr : Abc \(principal\), Def \(vide\)/);
    return true;
  });
  await assert.rejects(client.crawl('absent.test'), /Aucun site suivi ne correspond à « absent\.test » sur l’instance fr\. Suivis ici : blog\.example\.org, example\.com, shop\.example\.net\./);
  assert.equal(calls.length, 1);

  await client.crawls({ refresh: true });
  client.refresh();
  await client.projects();
  assert.equal(calls.length, 3);
});

test('flattenCrawls tolerates a startUrl without scheme and malformed entries; toFloat reads Cadrank figures', () => {
  assert.deepEqual(flattenCrawls(PROJECTS).map((crawl) => [crawl.host, crawl.domain, crawl.crawlId]), [
    ['www.example.com', 'example.com', 'Abc'],
    ['www.example.com', 'example.com', 'Def'],
    ['blog.example.org', 'blog.example.org', 'Ghi'],
    ['shop.example.net', 'shop.example.net', 'Jkl'],
  ]);
  assert.deepEqual(flattenCrawls(null), []);
  assert.equal(toFloat('1 200'), 1200);
  assert.equal(toFloat('3,4'), 3.4);
  assert.equal(toFloat('1\u202f000\u00a0'), 1000);
  assert.equal(toFloat('n/a', null), null);
  assert.equal(toFloat('', null), null);
  assert.equal(toFloat(Number.NaN), 0);
});

test('targets names the project Cadrank requires: the one tracking the host, or the one given', async () => {
  const { client, calls } = cadrank({
    'GET /_api/projects': () => Response.json([
      { id: 'p1', name: 'Site', crawls: [{ host: 'www.example.com', hashId: 'Abc' }, { host: 'www.example.com', hashId: 'Def' }] },
      { id: 'p2', name: 'Autre', crawls: [{ host: 'shared.test', hashId: 'Ghi' }] },
      { id: 'p3', name: 'Troisième', crawls: [{ host: 'shared.test', hashId: 'Jkl' }] },
    ]),
    'GET /_api/urlTargetedKws/https://www.example.com/page': () => new Response('keyword,note,url\ntrek,main,x\n'),
    'GET /_api/urlTargetedKws/https://shared.test/page': () => new Response('keyword,note,url\n'),
  });

  assert.deepEqual(await client.targets('https://www.example.com/page'), [{ keyword: 'trek', note: 'main', url: 'x' }]);
  assert.ok(calls.at(-1).url.endsWith(`/urlTargetedKws/${encodeURIComponent('https://www.example.com/page')}?projectId=p1`));
  await assert.rejects(client.targets('https://shared.test/page'), /suivi par 2 projets .*p2, p3\. Donner projectId/);
  await client.targets('https://shared.test/page', { projectId: 'p3' });
  assert.ok(calls.at(-1).url.endsWith('?projectId=p3'));
  await assert.rejects(client.targets('https://unknown.test/'), /Aucun projet ne suit « unknown\.test »/);
});

test('Cadrank server logs: one source per host, every page read with the bearer key alone', async () => {
  const row = (rawUrl) => ({ day: '2026-12-01', bot: 22, rawUrl, hits: 1, c2: 1, c3: 0, c4: 0, c5: 0 });
  let total = 2;
  const pages = [[row('https://a.test/')], [row('https://a.test/x')]];
  const { client, calls } = cadrank({
    'GET /_api/log/sources': () => Response.json({ projects: [
      { id: 'p1', name: 'Un', sources: [{ host: 'a.test', enabled: true, lastSyncAt: '2026-12-22 06:02' }] },
      { id: 'p2', name: 'Tous', sources: [{ host: 'a.test', enabled: true }, { host: 'b.test', enabled: false }] },
    ] }),
    'GET /api/v1/projects/p1/hosts/a.test/logs/daily': () => {
      const page = Number(new URL(calls.at(-1).url).searchParams.get('page'));
      return Response.json({ daily: { rows: pages[page - 1], total, pages: 2 } });
    },
  });

  assert.deepEqual(await client.logSources(), [
    { host: 'a.test', projectId: 'p1', projectName: 'Un', enabled: true, lastSyncAt: '2026-12-22 06:02' },
    { host: 'b.test', projectId: 'p2', projectName: 'Tous', enabled: false, lastSyncAt: null },
  ]);
  const options = { projectId: 'p1', from: '2026-12-01', to: '2026-12-21', bot: LOG_BOTS['ChatGPT-User'], type: 'page' };
  assert.deepEqual((await client.logDaily('a.test', options)).map((line) => line.rawUrl), ['https://a.test/', 'https://a.test/x']);
  assert.ok(calls.at(-1).url.endsWith('/logs/daily?from=2026-12-01&to=2026-12-21&bot=22&type=page&page=2&perPage=1000'));
  assert.equal(calls.at(-1).headers.get('Authorization'), 'Bearer key');
  assert.equal(calls.at(-1).headers.get('X-AUTH-TOKEN'), null);

  total = 3;
  await assert.rejects(client.logDaily('a.test', options), /2 lignes lues sur 3/);
  await assert.rejects(client.logDaily('a.test'), /attend projectId/);
});

test('Cadrank errors name the instance and the cause; filters reach the path', async () => {
  const { client, calls } = cadrank({
    'GET /_api/projects': () => Response.json([{ id: 1, crawls: [{ host: 'www.example.com', hashId: 'Abc' }] }]),
    'GET /_api/urlSearchData/www.example.com/(where:x)': () => new Response('url\n/a\n'),
    [`GET /_api/crawler/Abc/exportCsv/${decodeURIComponent(NETLINK_FILTER)}`]: () => new Response('url\n'),
    'GET /_api/crawler/Abc/exportCsv': () => new Response('url\n'),
    'GET /_api/searchForUrl/https://denied.test/': () => new Response('Invalid key', { status: 403 }),
  }, { instance: 'us', baseUrl: 'https://cadrank.example.test' });

  assert.deepEqual(await client.mapping('example.com', { filter: '(where:x)' }), [{ url: '/a' }]);
  await client.crawlExport('Abc');
  assert.ok(calls.at(-1).url.endsWith(`/exportCsv/${NETLINK_FILTER}?last=1`));
  // Unfiltered: no empty segment (Cadrank only matches it through a redirect).
  await client.crawlExport('Abc', { all: true });
  assert.ok(calls.at(-1).url.endsWith('/crawler/Abc/exportCsv?last=1'));
  await assert.rejects(client.keywordsForUrl('https://denied.test/'), (error) => {
    assert.equal(error.status, 403);
    assert.match(error.message, /^Cadrank us : HTTP 403 sur searchForUrl\/.* \(Invalid key\)\. Clé absente ou invalide pour l’instance us/);
    return true;
  });
  await assert.rejects(client.related('inconnu'), /HTTP 404 .*inconnu de l’instance us/);
  assert.throws(() => new CadrankClient({ instance: 'xx' }), /Instance Cadrank inconnue : xx/);
  assert.equal(new CadrankClient({ instance: 'staging', baseUrl: 'https://cadrank.example.test/' }).baseUrl, 'https://cadrank.example.test');
  assert.equal(String(client), 'CadrankClient(instance=us, baseUrl=https://cadrank.example.test)');
  await assert.rejects(new CadrankClient({ fetchImpl: async () => new Response('[]') }).projects(), /Clé absente pour Cadrank fr/);
});

test('Cadrank key never follows a redirect to another origin', async () => {
  const { client, calls } = cadrank({
    'GET /_api/projects': () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/projects' } }),
  });
  await assert.rejects(client.projects(), /redirection vers https:\/\/elsewhere\.test refusée/);
  assert.equal(calls.length, 1);
});

test('launchCrawl needs allowWrites, posts a form once and audits without the key', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-kit-audit-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const audit = createAuditLog(path.join(directory, 'logs', 'cadrank.jsonl'));

  const readOnly = cadrank({});
  await assert.rejects(readOnly.client.launchCrawl('Abc'), /lecture seule.*allowWrites: true/);
  assert.equal(readOnly.calls.length, 0);

  const statuses = [Response.json({ hashId: 'New', started: true }, { status: 202 }), new Response('busy', { status: 409 }), new Response('bad gateway', { status: 502 })];
  const { client, calls } = cadrank({ 'POST /_api/crawler/Abc/extract': () => statuses.shift() }, { allowWrites: true, audit, apiKey: 'cadrank-secret-value' });

  assert.deepEqual(await client.launchCrawl('Abc', { force: true, limit: 500 }), { hashId: 'New', started: true });
  assert.equal(calls[0].headers.get('Content-Type'), 'application/x-www-form-urlencoded;charset=UTF-8');
  assert.equal(calls[0].body, 'force=1&limit=500');
  await assert.rejects(client.launchCrawl('Abc'), /HTTP 409 .*fils d’extraction de Cadrank sont tous occupés/);
  await assert.rejects(client.launchCrawl('Abc'), /HTTP 502/);
  assert.equal(calls.length, 3);
  await assert.rejects(client.post('crawler/Abc/delete', { url: 'x' }), /liste fermée \(WRITABLE\)/);

  const entries = audit.read();
  assert.deepEqual(entries.map((entry) => [entry.path, entry.status, entry.ok, entry.params]), [
    ['crawler/Abc/extract', 202, true, { force: '1', limit: '500' }],
    ['crawler/Abc/extract', 409, false, {}],
    ['crawler/Abc/extract', 502, false, {}],
  ]);
  assert.equal(calls[0].headers.get('X-AUTH-TOKEN'), 'cadrank-secret-value');
  assert.ok(!fs.readFileSync(audit.file, 'utf8').includes('cadrank-secret-value'));
});

test('createCrawl refuses a host already crawled and queues a scheduled crawl otherwise', async () => {
  const routes = {
    'GET /_api/projects': () => Response.json([{ id: 'p1', name: 'Sites', crawls: [{ host: 'www.known.test', hashId: 'Old' }] }]),
    'POST /_api/crawler': () => Response.json({ hashId: 'New', started: true }, { status: 202 }),
  };
  await assert.rejects(cadrank(routes).client.createCrawl({ projectId: 'p1', startUrl: 'https://new.test/' }), /lecture seule/);

  const { client, calls } = cadrank(routes, { allowWrites: true });
  await assert.rejects(client.createCrawl({ projectId: 'p1', startUrl: 'new.test' }), /startUrl en http/);
  await assert.rejects(client.createCrawl({ projectId: 'p1', startUrl: 'https://known.test/x' }), /déjà crawlé .*Old, projet Sites/);
  assert.ok(calls.every((call) => !call.body), 'nothing written');

  assert.equal((await client.createCrawl({ projectId: 'p1', startUrl: 'https://new.test/', schedule: '0 1 1,15 * *' })).hashId, 'New');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls.at(-1).body)), {
    projectId: 'p1', startUrl: 'https://new.test/', name: 'new.test', maxItems: '150', maxDepth: '3', onlySameHost: '1', scheduleExpression: '0 1 1,15 * *',
  });
});

test('outgoingLinks reads every page and tells an unreadable site from a site without link', async () => {
  const page = (id, statusCode = 200, externalLinks = 1) => ({ id, url: `https://p.test/${id}`, statusCode, externalLinks });
  const { client, calls } = cadrank({
    'GET /api/v1/crawls/Ok/urls': ({ url }) => Response.json(new URL(url).searchParams.get('offset') === '0'
      ? { items: [page(2), page(1)], hasMore: true } : { items: [page(3, 200, 0), page(4, 404)], hasMore: false }),
    'GET /api/v1/crawls/Ok/urls/1/outgoing-links': () => Response.json({ items: [], hasMore: false }),
    'GET /api/v1/crawls/Ok/urls/2/outgoing-links': () => Response.json({ hasMore: false, items: [
      { url: 'https://site.test/a', anchor: 'Site', internal: false, follow: true, order: 1 }, { url: 'https://p.test/site', internal: true }] }),
    'GET /api/v1/crawls/Ko/urls': () => Response.json({ items: [page(9, 0, 0)], hasMore: false }),
  });
  assert.deepEqual(await client.outgoingLinks('Ok', { contains: 'site' }), { pages: 3, links: [{ from: 'https://p.test/2', to: 'https://site.test/a', anchor: 'Site', follow: true }] });
  assert.equal(calls.filter((call) => call.url.includes('outgoing-links')).length, 2);
  assert.deepEqual(await client.outgoingLinks('Ko', { contains: 'site' }), { pages: 0, links: [] });
  await assert.rejects(client.outgoingLinks('Ok'), /attend un crawlId et contains/);
});

test('watchLinks appends JSON and journals only the number of links', async () => {
  const entries = [];
  const { client, calls } = cadrank({
    'POST /_api/project/p1/watchedLinks': () => Response.json({ added: 1, updated: 0, skipped: 0, errors: [] }),
    'GET /_api/project/p1/watchedLinks': () => Response.json({ links: [{ from: 'a', to: 'b', isActive: null }] }),
  }, { allowWrites: true, audit: (entry) => entries.push(entry) });
  const links = [{ from: 'https://p.test/', to: 'https://site.test/', note: 'x' }];
  assert.equal((await client.watchLinks('p1', links)).added, 1);
  assert.equal(calls[0].headers.get('Content-Type'), 'application/json');
  assert.deepEqual(JSON.parse(calls[0].body), { links });
  assert.deepEqual(entries[0].params, { links: '1' });
  await assert.rejects(client.watchLinks('p1', [{ from: 'https://p.test/' }]), /des liens \{ from, to \}/);
  assert.equal((await client.watchedLinks('p1')).length, 1);
});
