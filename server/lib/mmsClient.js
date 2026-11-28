'use strict';
const net = require('net');

// ─── BER helpers ─────────────────────────────────────────────────────────────

function encLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x100) return Buffer.from([0x81, n]);
  return Buffer.from([0x82, (n >> 8) & 0xff, n & 0xff]);
}

function tlv(tag, ...bufs) {
  const body = Buffer.concat(bufs.map(b => Buffer.isBuffer(b) ? b : Buffer.from(b)));
  return Buffer.concat([Buffer.from([tag]), encLen(body.length), body]);
}

function readLen(b, off) {
  if (b[off] < 0x80) return { len: b[off], next: off + 1 };
  const n = b[off] & 0x7f;
  let v = 0;
  for (let i = 0; i < n; i++) v = (v << 8) | b[off + 1 + i];
  return { len: v, next: off + 1 + n };
}

// ─── Protocol framing ────────────────────────────────────────────────────────

const MMS_OID = Buffer.from([0x28, 0xca, 0x22, 0x02, 0x01]);

function wrapTpkt(payload) {
  const len = 4 + payload.length;
  return Buffer.concat([Buffer.from([0x03, 0x00, (len >> 8) & 0xff, len & 0xff]), payload]);
}

function wrapCotpDt(payload) {
  return Buffer.concat([Buffer.from([0x02, 0xf0, 0x80]), payload]);
}

// COTP Connection Request
function buildCotpCR() {
  return wrapTpkt(Buffer.from([
    0x11, 0xe0, 0x00, 0x00, 0x00, 0x01, 0x00,
    0xc0, 0x01, 0x0a,         // TPDU-SIZE = 1024
    0xc1, 0x02, 0x00, 0x01,   // Calling TSAP
    0xc2, 0x02, 0x00, 0x01,   // Called TSAP
  ]));
}

// Session CN + ACSE AARQ + MMS initiateRequestPDU
function buildMmsConnect() {
  const initDetail = Buffer.concat([
    Buffer.from([0x81, 0x02, 0x00, 0x01]),                                    // proposedVersionNumber = 1
    Buffer.from([0x82, 0x04, 0x07, 0x80, 0x00, 0x00]),                        // proposedParameterCBB
    Buffer.from([0x83, 0x09, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), // servicesSupportedCalling
  ]);
  const mmsIR = tlv(0xa8,
    Buffer.from([0x81, 0x02, 0x03, 0xe0]),  // proposedMaxServOutstandingCalling = 992
    Buffer.from([0x82, 0x02, 0x03, 0xe0]),  // proposedMaxServOutstandingCalled = 992
    tlv(0xa4, initDetail),
  );
  const aarq = tlv(0x60,
    tlv(0xa1, Buffer.from([0x06, 0x05]), MMS_OID),                 // application-context-name
    tlv(0xbe, tlv(0x28, Buffer.from([0x02, 0x01, 0x03]), tlv(0xa0, mmsIR))), // user-info
  );
  const params = Buffer.concat([
    Buffer.from([0x13, 0x02, 0x00, 0x01]),  // protocol version
    Buffer.from([0x26, 0x02, 0x00, 0x00]),  // session requirements
  ]);
  const session = Buffer.concat([
    Buffer.from([0x0d, params.length]), params,
    Buffer.from([0xc1]), encLen(aarq.length), aarq,
  ]);
  return wrapTpkt(wrapCotpDt(session));
}

// Wrap an MMS PDU in Session DT + Presentation
function wrapMmsReq(mmsPdu) {
  const pres = tlv(0x61, tlv(0x30,
    Buffer.from([0x02, 0x01, 0x03]),
    tlv(0xa0, mmsPdu),
  ));
  return wrapTpkt(wrapCotpDt(Buffer.concat([Buffer.from([0x01, 0x00]), pres])));
}

let _iid = 1;
function nextId() { const id = _iid++ & 0x7f; return id === 0 ? (_iid = 2, 1) : id; }

// ─── MMS request builders ────────────────────────────────────────────────────

// objectClassVal: 9=domain, 0=namedVariable
function buildGetNameList(objectClassVal, domainName) {
  const objectClass = Buffer.from([0xa0, 0x02, 0xa0, objectClassVal]);
  let objectScope;
  if (domainName) {
    const dn = Buffer.from(domainName, 'ascii');
    objectScope = Buffer.concat([Buffer.from([0xa1]), encLen(2 + dn.length), Buffer.from([0xa2]), encLen(dn.length), dn]);
  } else {
    objectScope = Buffer.from([0xa1, 0x02, 0xa0, 0x00]);
  }
  const id = nextId();
  const pdu = tlv(0xa0, Buffer.from([0x02, 0x01, id]), tlv(0xa1, Buffer.concat([objectClass, objectScope])));
  return { pkt: wrapMmsReq(pdu), id };
}

function buildRead(paths) {
  const vars = paths.map(p => {
    const slash = p.indexOf('/');
    if (slash < 0) {
      const nb = Buffer.from(p, 'ascii');
      return tlv(0x30, tlv(0xa0, Buffer.concat([Buffer.from([0x1a]), encLen(nb.length), nb])));
    }
    const db = Buffer.from(p.slice(0, slash), 'ascii');
    const ib = Buffer.from(p.slice(slash + 1), 'ascii');
    return tlv(0x30, tlv(0xa0, tlv(0xa2,
      Buffer.concat([Buffer.from([0x1a]), encLen(db.length), db]),
      Buffer.concat([Buffer.from([0x1a]), encLen(ib.length), ib]),
    )));
  });
  const id = nextId();
  const pdu = tlv(0xa0, Buffer.from([0x02, 0x01, id]), tlv(0xa4, tlv(0xa0, tlv(0xa1, ...vars))));
  return { pkt: wrapMmsReq(pdu), id };
}

// ─── MMS response parsers ────────────────────────────────────────────────────

function extractMmsPdu(raw) {
  if (!raw || raw.length < 10) return null;
  let off = 4;                                     // skip TPKT
  if (off >= raw.length) return null;
  off += (raw[off] & 0xff) + 1;                    // skip COTP (LI + 1)
  if (off + 2 > raw.length) return null;
  if (raw[off] !== 0x01 || raw[off + 1] !== 0x00) return null; // Session DT
  off += 2;
  if (off >= raw.length || raw[off] !== 0x61) return null;     // Presentation
  const presT = readLen(raw, off + 1); off = presT.next;
  if (off >= raw.length || raw[off] !== 0x30) return null;
  const seqT = readLen(raw, off + 1); off = seqT.next;
  if (raw[off] === 0x02) { const c = readLen(raw, off + 1); off = c.next + c.len; } // skip context-id
  if (off >= raw.length || raw[off] !== 0xa0) return null;
  const a0 = readLen(raw, off + 1);
  return raw.slice(a0.next, a0.next + a0.len);
}

function parseMmsValue(b, off) {
  if (!b || off >= b.length) return null;
  const tag = b[off];
  const lt = readLen(b, off + 1);
  const data = b.slice(lt.next, lt.next + lt.len);
  switch (tag) {
    case 0x84: return data.length >= 5 ? data.readFloatBE(1) : null;
    case 0x85: return data.length >= 9 ? data.readDoubleBE(1) : null;
    case 0x83: { let v = data[0] & 0x80 ? -1 : 0; for (const b of data) v = ((v * 256) + b) | 0; return v; }
    case 0x86: { let v = 0; for (const b of data) v = v * 256 + b; return v; }
    case 0x87: return data[0] !== 0x00;
    case 0x8a: case 0x8c: return data.toString('ascii');
    case 0xa0: case 0xa1: case 0xa2: return parseMmsValue(data, 0);
    default: return `0x${data.toString('hex')}`;
  }
}

function parseGetNameListResp(mms) {
  if (!mms || mms[0] !== 0xa1) return [];
  const rT = readLen(mms, 1); let off = rT.next;
  if (mms[off] === 0x02) { const t = readLen(mms, off + 1); off = t.next + t.len; } // skip invokeID
  if (mms[off] !== 0xa1) return [];
  const sT = readLen(mms, off + 1); off = sT.next;  // confirmedServiceResponse
  if (mms[off] !== 0xa1) return [];
  const gT = readLen(mms, off + 1); off = gT.next;  // getNameList
  if (mms[off] !== 0xa0) return [];
  const lT = readLen(mms, off + 1);
  const names = [];
  let lo = lT.next;
  const end = lT.next + lT.len;
  while (lo < end) {
    if (mms[lo] === 0x1a) { const st = readLen(mms, lo + 1); names.push(mms.slice(st.next, st.next + st.len).toString('ascii')); lo = st.next + st.len; }
    else lo++;
  }
  return names;
}

function parseReadResp(mms) {
  if (!mms || mms[0] !== 0xa1) return [];
  const rT = readLen(mms, 1); let off = rT.next;
  if (mms[off] === 0x02) { const t = readLen(mms, off + 1); off = t.next + t.len; }
  if (mms[off] !== 0xa1) return [];
  const sT = readLen(mms, off + 1); off = sT.next;
  if (mms[off] !== 0xa4) return [];
  const readT = readLen(mms, off + 1); off = readT.next;
  if (mms[off] !== 0xa0) return [];
  const lT = readLen(mms, off + 1);
  const results = [];
  let lo = lT.next;
  const end = lT.next + lT.len;
  while (lo < end) {
    const tag = mms[lo];
    const t = readLen(mms, lo + 1);
    if (tag === 0xa0) results.push({ value: parseMmsValue(mms, t.next) });
    else if (tag === 0xa1) results.push({ error: 'access-error' });
    lo = t.next + t.len;
  }
  return results;
}

// ─── MmsClient ───────────────────────────────────────────────────────────────

class MmsClient {
  constructor() {
    this._sock = null;
    this._rbuf = Buffer.alloc(0);
    this._pending = null;
  }

  connect(host, port) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host, port: port || 102 });
      this._sock = sock;
      let phase = 'cotp'; // cotp → session → done

      const fail = (err) => { sock.destroy(); reject(err); };
      sock.setTimeout(10000);
      sock.on('timeout', () => fail(new Error('MMS connection timeout')));
      sock.on('error', fail);
      sock.on('connect', () => sock.write(buildCotpCR()));

      const onHandshake = (chunk) => {
        this._rbuf = Buffer.concat([this._rbuf, chunk]);
        while (this._rbuf.length >= 4) {
          if (this._rbuf[0] !== 0x03) { this._rbuf = Buffer.alloc(0); return; }
          const total = (this._rbuf[2] << 8) | this._rbuf[3];
          if (this._rbuf.length < total) return;
          const pkt = this._rbuf.slice(0, total);
          this._rbuf = this._rbuf.slice(total);

          if (phase === 'cotp') {
            // Expect COTP CC (0xD0)
            if (pkt.length >= 6 && (pkt[5] & 0xf0) === 0xd0) {
              phase = 'session';
              sock.write(buildMmsConnect());
            }
          } else if (phase === 'session') {
            // Expect Session AC (0x0E) after COTP DT header
            const li = pkt[4];
            const sOff = 4 + li + 1;
            if (sOff < pkt.length && pkt[sOff] === 0x0e) {
              phase = 'done';
              sock.removeListener('data', onHandshake);
              sock.on('data', (c) => this._onData(c));
              sock.setTimeout(0);
              resolve();
            }
          }
        }
      };
      sock.on('data', onHandshake);
    });
  }

  _onData(chunk) {
    this._rbuf = Buffer.concat([this._rbuf, chunk]);
    while (this._rbuf.length >= 4) {
      if (this._rbuf[0] !== 0x03) { this._rbuf = Buffer.alloc(0); return; }
      const total = (this._rbuf[2] << 8) | this._rbuf[3];
      if (this._rbuf.length < total) return;
      const pkt = this._rbuf.slice(0, total);
      this._rbuf = this._rbuf.slice(total);
      if (this._pending) {
        const { resolve, timer } = this._pending;
        this._pending = null;
        clearTimeout(timer);
        resolve(pkt);
      }
    }
  }

  _send(reqBuf) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this._pending = null; reject(new Error('MMS request timeout')); }, 10000);
      this._pending = { resolve, reject, timer };
      this._sock.write(reqBuf);
    });
  }

  async getNameList(objectClassVal, domainName) {
    const { pkt } = buildGetNameList(objectClassVal === undefined ? 9 : objectClassVal, domainName || null);
    const raw = await this._send(pkt);
    return parseGetNameListResp(extractMmsPdu(raw));
  }

  async read(paths) {
    if (!paths || paths.length === 0) return [];
    const { pkt } = buildRead(paths);
    const raw = await this._send(pkt);
    return parseReadResp(extractMmsPdu(raw));
  }

  destroy() {
    if (this._pending) { clearTimeout(this._pending.timer); this._pending.reject(new Error('disconnected')); this._pending = null; }
    if (this._sock) { try { this._sock.destroy(); } catch {} this._sock = null; }
  }
}

module.exports = { MmsClient };
