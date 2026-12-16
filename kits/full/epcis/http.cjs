'use strict';

// Authenticated, single-plant loopback lab. Durable events reside in PG.
// Job receipts, named queries and snapshot page tokens expire with this process.
const http = require('node:http');
const { randomUUID, timingSafeEqual, createHash } = require('node:crypto');
const { check, ProfileError, object, uri } = require('./profile.cjs');
const { parseJSON, MAX_BYTES, capture } = require('./input.cjs');
const { envelope } = require('./validate.cjs');
const { compile, parameters, queryDocument } = require('./query.cjs');

const { modeName } = require('./cbv/review.cjs');

const VERSIONS = { 'GS1-EPCIS-Version': '2.0.1', 'GS1-CBV-Version': '2.0.0' };
const LIMITS = { 'GS1-EPCIS-Capture-Limit': 1000, 'GS1-EPCIS-Capture-File-Size-Limit': MAX_BYTES,
  'GS1-Capture-Error-Behaviour': 'all' };
const digest = token => createHash('sha256').update('Bearer ' + token).digest();

function send(res, status, value, headers = {}) {
  const body = value === undefined ? '' : JSON.stringify(value);
  res.writeHead(status, { ...VERSIONS, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json',
    'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

function problem(status, title, detail) {
  return { type: 'about:blank', title, status, ...(detail && { detail }) };
}

function fail(res, status, detail, headers) {
  return send(res, status, problem(status, http.STATUS_CODES[status], detail), headers);
}

async function payload(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BYTES) {
      req.resume();
      throw new ProfileError('body', 'request too large', 'TooLarge');
    }
    chunks.push(chunk);
  }
  return parseJSON(Buffer.concat(chunks));
}

function failure(e) {
  if (!(e instanceof ProfileError)) return problem(500, 'Processing failed');
  const status = { TooLarge: 413, Conflict: 409, Unavailable: 503 }[e.code] || 400;
  return problem(status, http.STATUS_CODES[status], e.message);
}

function serverFor(store, { token, readToken, cbv, now = Date.now, pageTTL = 60000 } = {}) {
  if (cbv !== undefined) modeName(cbv);
  for (const value of [token, ...(readToken !== undefined ? [readToken] : [])]) {
    check(typeof value === 'string' && /^[\x21-\x7e]{32,256}$/.test(value), 'authorization', 'supply a random 32..256 character token');
  }
  check(readToken !== token, 'authorization', 'use separate reader and writer credentials');
  const writer = digest(token), reader = readToken && digest(readToken);
  const jobs = new Map(), queries = new Map(), pages = new Map();
  let busy = 0, running = 0, reserved = 0;
  const iso = () => new Date(now()).toISOString();

  function expire() {
    for (const [id, page] of pages) {
      if (page.until <= now()) {
        reserved -= page.bytes;
        pages.delete(id);
      }
    }
    for (const [id, job] of jobs) {
      if (!job.running && Date.parse(job.finishedAt) + 900000 <= now()) jobs.delete(id);
    }
  }

  async function complete(job, input) {
    try {
      const stats = await capture(store, input, job.captureErrorBehaviour, cbv);
      job.errors = stats.errors.map(e => problem(e.sqlstate === '23505' ? 409 : 400, 'Event rejected',
        'eventList[' + e.index + '] ' + (e.sqlstate || (e.code + ' ' + e.path))));
      job.success = job.errors.length === 0;
      job.counts = { inserted: stats.inserted, replayed: stats.replayed, declared: stats.declared, rejected: stats.rejected };
    } catch (e) {
      job.errors = [failure(e)];
      job.success = false;
    } finally {
      job.running = false;
      job.finishedAt = iso();
      running--;
    }
  }

  function pageResponse(res, base, snapshot, offset) {
    const { path, size, rows, context, id, until } = snapshot;
    const end = offset + size;
    const headers = {};
    if (end < rows.length) {
      headers.Link = '<' + base + path + '?nextPageToken=' + id + '.' + end + '>; rel="next"';
      headers['GS1-Next-Page-Token-Expires'] = new Date(until).toISOString();
    }
    const doc = queryDocument(context, rows.slice(offset, end));
    doc.creationDate = snapshot.date;
    return send(res, 200, doc, headers);
  }

  async function events(res, base, path, role, params, named) {
    if (params.has('nextPageToken')) {
      if (params.size !== 1) return fail(res, 400);
      const match = /^([a-f0-9-]{36})\.([1-9]\d{0,4})$/.exec(params.get('nextPageToken'));
      const page = match && pages.get(match[1]);
      const offset = match && Number(match[2]);
      if (!page || page.role !== role || page.path !== path || offset >= page.rows.length || offset % page.size) {
        return fail(res, 400, 'Unknown or expired page token. Retry the complete query.');
      }
      return pageResponse(res, base, page, offset);
    }
    const size = params.get('perPage') ?? '30';
    if (params.getAll('perPage').length > 1 || !/^[1-9]\d{0,3}$/.test(size) || Number(size) > 1000) return fail(res, 400);
    params.delete('perPage');
    if (named && params.size) return fail(res, 400);
    const result = await store.query(named || parameters(params));
    const rows = result.epcisBody.queryResults.resultsBody.eventList;
    const snapshot = { id: randomUUID(), path, role, size: Number(size), rows,
      context: result['@context'], date: result.creationDate, until: now() + pageTTL };
    if (rows.length > snapshot.size) {
      snapshot.bytes = Buffer.byteLength(JSON.stringify(result));
      if (pages.size >= 64 || reserved + snapshot.bytes > 32 * 1024 * 1024) return fail(res, 503, 'Page capacity reached');
      reserved += snapshot.bytes;
      pages.set(snapshot.id, snapshot);
    }
    return pageResponse(res, base, snapshot, 0);
  }

  async function route(req, res) {
    const presented = createHash('sha256').update(req.headers.authorization || '').digest();
    const role = timingSafeEqual(presented, writer) ? 'writer' : reader && timingSafeEqual(presented, reader) ? 'reader' : null;
    if (!role) return fail(res, 401, undefined, { 'WWW-Authenticate': 'Bearer' });
    if (req.url.length > 8192) return fail(res, 414);
    if (!/^\/(?!\/)/.test(req.url) || /[\\#]/.test(req.url)) return fail(res, 400);
    const base = 'http://127.0.0.1:' + req.socket.localPort;
    const { pathname: path, searchParams: params } = new URL(req.url, base);
    const { method, headers } = req;
    if (role === 'reader' && (!['GET', 'OPTIONS'].includes(method) || !/^\/events(?:\/|$)/.test(path))) return fail(res, 403);
    const single = /^\/events\/([^/]+)$/.exec(path);
    const jobPath = /^\/capture\/([0-9a-f-]+)$/.exec(path);
    const namePath = /^\/queries\/([A-Za-z0-9_-]{1,64})(\/events)?$/.exec(path);
    const allow = { '/': 'OPTIONS', '/events': 'GET, POST, OPTIONS', '/capture': 'POST, OPTIONS',
      '/queries': 'GET, POST, OPTIONS' }[path] || (namePath && !namePath[2] ? 'GET, DELETE, OPTIONS' :
      (single || jobPath || namePath) && 'GET, OPTIONS');
    if (!allow) return fail(res, 404);
    if (!allow.split(', ').includes(method)) return fail(res, 405, undefined, { Allow: allow });
    if (method === 'OPTIONS') {
      return send(res, 204, undefined, { Allow: role === 'reader' ? 'GET, OPTIONS' : allow,
        'GS1-EPCIS-Min': '2.0', 'GS1-EPCIS-Max': '2.0.1', 'GS1-CBV-Min': '2.0', 'GS1-CBV-Max': '2.0.0',
        'GS1-EPC-Format': 'Never_Translates', ...(role === 'writer' && LIMITS) });
    }
    if (headers.accept && !/(^|,)\s*(application\/json|application\/\*|\*\/\*)\s*([;,]|$)/i.test(headers.accept)) return fail(res, 406);
    if ((headers['gs1-epcis-version'] && !['2.0', '2.0.0', '2.0.1'].includes(headers['gs1-epcis-version'])) ||
        (headers['gs1-cbv-version'] && !['2.0', '2.0.0'].includes(headers['gs1-cbv-version'])) ||
        (headers['gs1-epc-format'] && headers['gs1-epc-format'] !== 'No_Preference')) return fail(res, 406);
    if (method === 'POST') {
      if (params.size) return fail(res, 400);
      if (Number(headers['content-length']) > MAX_BYTES) return fail(res, 413);
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers['content-type'] || '') ||
          (headers['content-encoding'] && headers['content-encoding'] !== 'identity')) return fail(res, 415);
      const input = object(await payload(req), 'body');
      if (path === '/queries') {
        check(typeof input.name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input.name) &&
          Object.keys(input).length === 2, 'query', 'expected name and query');
        if (queries.has(input.name)) return fail(res, 409);
        if (queries.size >= 64 || Buffer.byteLength(JSON.stringify(input)) > 32768) return fail(res, 413);
        compile(input.query);
        queries.set(input.name, input.query);
        return send(res, 201, undefined, { Location: base + '/queries/' + input.name });
      }
      if (path === '/events') {
        const { '@context': context, ...event } = input;
        await capture(store, { '@context': context, type: 'EPCISDocument', schemaVersion: '2.0',
          creationDate: iso(), epcisBody: { eventList: [event] } }, 'rollback', cbv);
        return send(res, 201, undefined, { Location: base + '/events/' + encodeURIComponent(event.eventID) });
      }
      const policy = headers['gs1-capture-error-behaviour'] ?? 'rollback';
      if (!['rollback', 'proceed'].includes(policy)) return fail(res, 400);
      envelope(input);
      if (jobs.size >= 128 || running >= 4) return fail(res, 503, 'Capture capacity reached');
      const job = { captureID: randomUUID(), createdAt: iso(), running: true, captureErrorBehaviour: policy };
      jobs.set(job.captureID, job);
      running++;
      setImmediate(() => complete(job, input));
      return send(res, 202, undefined, { Location: base + '/capture/' + job.captureID });
    }
    if (path === '/events') return events(res, base, path, role, params);
    if (namePath && namePath[2]) {
      if (!queries.has(namePath[1])) return fail(res, 404);
      return events(res, base, path, role, params, queries.get(namePath[1]));
    }
    if (params.size) return fail(res, 400);
    if (single) {
      let eventID;
      try { eventID = decodeURIComponent(single[1]); } catch { return fail(res, 400); }
      const doc = await store.query({ EQ_eventID: [uri(eventID, 'eventID')] });
      return doc.epcisBody.queryResults.resultsBody.eventList.length ? send(res, 200, doc) : fail(res, 404);
    }
    if (jobPath) return jobs.has(jobPath[1]) ? send(res, 200, jobs.get(jobPath[1])) : fail(res, 404);
    if (path === '/queries') return send(res, 200, [...queries].map(([name, query]) => ({ name, query })));
    const name = namePath[1];
    if (!queries.has(name)) return fail(res, 404);
    if (method === 'DELETE') {
      queries.delete(name);
      for (const [key, page] of pages) if (page.path === path + '/events') {
        pages.delete(key);
        reserved -= page.bytes;
      }
      return send(res, 204);
    }
    return send(res, 200, { name, query: queries.get(name) });
  }

  const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    if (busy >= 8) return fail(res, 503);
    busy++;
    try {
      expire();
      await route(req, res);
    } catch (error) {
      const body = failure(error);
      if (!res.headersSent) send(res, body.status, body);
      else res.destroy();
    } finally {
      if (!req.complete) req.resume();
      busy--;
    }
  });
  server.maxConnections = 24;
  return server;
}

async function listen(store, options = {}) {
  const port = Number(options.port ?? 0);
  check(Number.isInteger(port) && port >= 0 && port < 65536, 'port', 'expected 0..65535');
  const server = serverFor(store, options);
  await store.ready({ write: true });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

module.exports = { listen };
