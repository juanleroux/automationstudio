'use strict';
const net = require('net');

// ─── BER helpers ─────────────────────────────────────────────────────────────

function encLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x100) return Buffer.from([0x81, n]);
  return Buffer.from([0x82, (n >> 8) & 0xff, n & 0xff]);
}

function tlv(tag, ...bufs) {
  const body = Buffer.concat(bufs.map(b => Buffer.isBuffer(b) ? b : Buffer.from([b])));
  return Buffer.concat([Buffer.from([tag]), encLen(body.length), body]);
}

// returns { n: length, sz: bytes consumed for length field }
function readLen(b, off) {
  if (!(b[off] & 0x80)) return { n: b[off], sz: 1 };
  const c = b[off] & 0x7f; let n = 0;
  for (let i = 1; i <= c; i++) n = (n << 8) | b[off + i];
  return { n, sz: 1 + c };
}

// ─── Protocol constants ───────────────────────────────────────────────────────

const MMS_OID = Buffer.from([0x28, 0xca, 0x22, 0x02, 0x01]);

function wrapTpkt(payload) {
  const len = 4 + payload.length;
  return Buffer.concat([Buffer.from([0x03, 0x00, (len >> 8) & 0xff, len & 0xff]), payload]);
}

function wrapCotpDt(payload) {
  return Buffer.concat([Buffer.from([0x02, 0xf0, 0x80]), payload]);
}

// ─── Connection handshake frames ─────────────────────────────────────────────

function buildCotpCR() {
  return wrapTpkt(Buffer.from([
    0x11, 0xe0, 0x00, 0x00, 0x00, 0x01, 0x00,
    0xc0, 0x01, 0x0a,         // TPDU-SIZE = 1024
    0xc1, 0x02, 0x00, 0x01,   // Calling TSAP
    0xc2, 0x02, 0x00, 0x01,   // Called TSAP
  ]));
}

function buildMmsConnect() {
  const initDetail = Buffer.concat([
    Buffer.from([0x81, 0x02, 0x00, 0x01]),                                              // proposedVersionNumber = 1
    Buffer.from([0x82, 0x04, 0x07, 0x80, 0x00, 0x00]),                                  // proposedParameterCBB
    Buffer.from([0x83, 0x09, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),   // servicesSupportedCalling
  ]);
  const mmsIR = tlv(0xa8,
    Buffer.from([0x81, 0x02, 0x03, 0xe0]),
    Buffer.from([0x82, 0x02, 0x03, 0xe0]),
    tlv(0xa4, initDetail),
  );
  const aarq = tlv(0x60,
    tlv(0xa1, Buffer.from([0x06, 0x05]), MMS_OID),
    tlv(0xbe, tlv(0x28, Buffer.from([0x02, 0x01, 0x03]), tlv(0xa0, mmsIR))),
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

// ─── MMS request builders ────────────────────────────────────────────────────

function wrapMmsReq(mmsPdu) {
  const pres = tlv(0x61, tlv(0x30,
    Buffer.from([0x02, 0x01, 0x03]),
    tlv(0xa0, mmsPdu),
  ));
  return wrapTpkt(wrapCotpDt(Buffer.concat([Buffer.from([0x01, 0x00]), pres])));
}

let _iid = 1;
function nextId() { const id = _iid++ & 0x7f; return id === 0 ? (_iid = 2, 1) : id; }

// objectClassVal: 9=domain, 0=namedVariable
// Tags matched to what mmsSim.js _getNameList parses:
//   objectClass [a0]: 80 <val>  (0x80 = primitive context tag 0 for INTEGER)
//   objectScope [a1]: 80=vmdSpecific, 81 <len> <name>=domainSpecific
function buildGetNameList(objectClassVal, domainName) {
  const objectClass = Buffer.from([0xa0, 0x02, 0x80, objectClassVal]);
  let objectScope;
  if (domainName) {
    const dn = Buffer.from(domainName, 'ascii');
    objectScope = Buffer.concat([Buffer.from([0xa1]), encLen(2 + dn.length), Buffer.from([0x81]), encLen(dn.length), dn]);
  } else {
    objectScope = Buffer.from([0xa1, 0x01, 0x80]);
  }
  const id = nextId();
  const content = Buffer.concat([objectClass, objectScope]);
  const pdu = tlv(0xa0, Buffer.from([0x02, 0x01, id]), tlv(0xa1, content));
  return { pkt: wrapMmsReq(pdu), id };
}

// Read request matched to what mmsSim.js _read parses:
//   a4 → a0 → [30 → a0 → a1 → 1a domain 1a item]...  (no extra a1 listOfVariable wrapper)
//   domain-specific uses a1 (not a2)
function buildRead(paths) {
  const vars = Buffer.concat(paths.map(p => {
    const slash = p.indexOf('/');
    if (slash < 0) {
      const nb = Buffer.from(p, 'ascii');
      return tlv(0x30, tlv(0xa0, Buffer.concat([Buffer.from([0x1a]), encLen(nb.length), nb])));
    }
    const db = Buffer.from(p.slice(0, slash), 'ascii');
    const ib = Buffer.from(p.slice(slash + 1), 'ascii');
    return tlv(0x30, tlv(0xa0, tlv(0xa1,
      Buffer.concat([Buffer.from([0x1a]), encLen(db.length), db]),
      Buffer.concat([Buffer.from([0x1a]), encLen(ib.length), ib]),
    )));
  }));
  const id = nextId();
  const pdu = tlv(0xa0, Buffer.from([0x02, 0x01, id]), tlv(0xa4, tlv(0xa0, vars)));
  return { pkt: wrapMmsReq(pdu), id };
}

// ─── MMS response parsers ────────────────────────────────────────────────────

function extractMmsPdu(raw) {
  if (!raw || raw.length < 10) return null;
  let off = 4;                                     // skip TPKT
  if (off >= raw.length) return null;
  off += (raw[off] & 0xff) + 1;                    // skip COTP LI+1
  if (off + 2 > raw.length) return null;
  if (raw[off] !== 0x01 || raw[off + 1] !== 0x00) return null; // Session DT
  off += 2;
  if (off >= raw.length || raw[off] !== 0x61) return null;     // Presentation 0x61
  const { n: pn, sz: psz } = readLen(raw, off + 1); off = off + 1 + psz;
  if (off >= raw.length || raw[off] !== 0x30) return null;
  const { n: sn, sz: ssz } = readLen(raw, off + 1); off = off + 1 + ssz;
  if (raw[off] === 0x02) { const c = readLen(raw, off + 1); off = off + 1 + c.sz + c.n; } // skip context-id
  if (off >= raw.length || raw[off] !== 0xa0) return null;
  const { n: an, sz: asz } = readLen(raw, off + 1);
  return raw.slice(off + 1 + asz, off + 1 + asz + an);
}

// MMS data type tags as used by mmsSim.js mmsData():
//   0x83 = boolean, 0x85 = integer, 0x86 = unsigned, 0x8a = float32, 0x9e = visiblestring
function parseMmsValue(b, off) {
  if (!b || off >= b.length) return null;
  const tag = b[off];
  const { n: len, sz } = readLen(b, off + 1);
  const data = b.slice(off + 1 + sz, off + 1 + sz + len);
  switch (tag) {
    case 0x83: return data[0] !== 0x00;   // boolean
    case 0x85: { let v = data[0] & 0x80 ? -1 : 0; for (const byte of data) v = ((v * 256) + byte) | 0; return v; } // integer
    case 0x86: { let v = 0; for (const byte of data) v = v * 256 + byte; return v; } // unsigned
    case 0x8a: return data.length >= 5 ? data.readFloatBE(1) : null; // float32 (byte 0 = exponent width)
    case 0x8b: return data.length >= 9 ? data.readDoubleBE(1) : null; // double
    case 0x9e: return data.toString('ascii'); // visiblestring
    case 0x84: return data.length >= 5 ? data.readFloatBE(1) : null; // alt float tag
    case 0xa0: case 0xa1: case 0xa2: return parseMmsValue(data, 0); // structured
    default: return `0x${data.toString('hex')}`;
  }
}

// getNameList response from mmsSim.js buildGetNameListResp():
//   a1 → 02(invokeID) → a1 → a0(listOfIdentifier) → 1a(names)...
function parseGetNameListResp(mms) {
  if (!mms || mms[0] !== 0xa1) return [];
  const { n, sz } = readLen(mms, 1); let off = 1 + sz;
  if (mms[off] === 0x02) { const t = readLen(mms, off + 1); off = off + 1 + t.sz + t.n; } // skip invokeID
  if (off >= mms.length || mms[off] !== 0xa1) return [];
  const { n: gn, sz: gsz } = readLen(mms, off + 1); off = off + 1 + gsz; // getNameList response
  if (off >= mms.length || mms[off] !== 0xa0) return [];
  const { n: ln, sz: lsz } = readLen(mms, off + 1);
  const names = [];
  let lo = off + 1 + lsz;
  const end = lo + ln;
  while (lo < end) {
    if (mms[lo] === 0x1a) { const { n: sn, sz: ssz } = readLen(mms, lo + 1); names.push(mms.slice(lo + 1 + ssz, lo + 1 + ssz + sn).toString('ascii')); lo = lo + 1 + ssz + sn; }
    else lo++;
  }
  return names;
}

// read response from mmsSim.js buildReadResp():
//   a1 → 02(invokeID) → a4 → a0(listOfAccessResult) → a0(success)/a1(error)...
function parseReadResp(mms) {
  if (!mms || mms[0] !== 0xa1) return [];
  const { n, sz } = readLen(mms, 1); let off = 1 + sz;
  if (mms[off] === 0x02) { const t = readLen(mms, off + 1); off = off + 1 + t.sz + t.n; }
  if (off >= mms.length || mms[off] !== 0xa4) return [];
  const { n: rn, sz: rsz } = readLen(mms, off + 1); off = off + 1 + rsz;
  if (off >= mms.length || mms[off] !== 0xa0) return [];
  const { n: ln, sz: lsz } = readLen(mms, off + 1);
  const results = [];
  let lo = off + 1 + lsz;
  const end = lo + ln;
  while (lo < end) {
    const tag = mms[lo];
    const { n: tn, sz: tsz } = readLen(mms, lo + 1);
    if (tag === 0xa0) results.push({ value: parseMmsValue(mms, lo + 1 + tsz) }); // success: content = mmsData TLV
    else if (tag === 0xa1) results.push({ error: 'access-error' });
    lo = lo + 1 + tsz + tn;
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
      let phase = 'cotp';

      const fail = (err) => { sock.destroy(); reject(err); };
      sock.setTimeout(10000);
      sock.on('timeout', () => fail(new Error('MMS connection timeout')));
      sock.on('error', fail);
      sock.on('connect', () => sock.write(buildCotpCR()));

      const onHandshake = (chunk) => {
        this._rbuf = Buffer.concat([this._rbuf, chunk]);
        while (this._rbuf.length >= 4) {
          if (this._rbuf[0] !== 0x03) {
            console.log('[mmsClient] Bad TPKT sync byte 0x' + this._rbuf[0].toString(16) + ', discarding buffer');
            this._rbuf = Buffer.alloc(0); return;
          }
          const total = (this._rbuf[2] << 8) | this._rbuf[3];
          if (this._rbuf.length < total) return;
          const pkt = this._rbuf.slice(0, total);
          this._rbuf = this._rbuf.slice(total);

          console.log('[mmsClient] handshake pkt phase=' + phase + ' len=' + pkt.length + ' pkt[4..8]=' + pkt.slice(4, 9).toString('hex'));

          if (phase === 'cotp') {
            // Expect COTP CC (type 0xD0)
            if (pkt.length >= 6 && (pkt[5] & 0xf0) === 0xd0) {
              console.log('[mmsClient] COTP CC received, sending MMS Connect');
              phase = 'session';
              sock.write(buildMmsConnect());
            } else {
              console.log('[mmsClient] Unexpected COTP packet, pkt[5]=0x' + pkt[5].toString(16));
            }
          } else if (phase === 'session') {
            // Expect Session AC (0x0E) after TPKT(4) + COTP(LI+1)
            const li = pkt[4];
            const sOff = 4 + li + 1;
            console.log('[mmsClient] Session pkt: li=' + li + ' sOff=' + sOff + ' pkt[sOff]=0x' + (pkt[sOff] || 0).toString(16));
            if (sOff < pkt.length && pkt[sOff] === 0x0e) {
              console.log('[mmsClient] Session AC received, connection established');
              phase = 'done';
              sock.removeListener('data', onHandshake);
              sock.on('data', (c) => this._onData(c));
              sock.setTimeout(0);
              resolve();
            } else {
              console.log('[mmsClient] Unexpected Session packet, expected 0x0e at offset ' + sOff);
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
