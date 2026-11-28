'use strict';
const net = require('net');

// ─── BER helpers ──────────────────────────────────────────────────────────────

function encLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x100) return Buffer.from([0x81, n]);
  return Buffer.from([0x82, (n >> 8) & 0xff, n & 0xff]);
}

function tlv(tag, ...bufs) {
  const v = Buffer.concat(bufs.map(b => Buffer.isBuffer(b) ? b : Buffer.from([b])));
  return Buffer.concat([Buffer.from([tag]), encLen(v.length), v]);
}

function readLen(b, off) {
  if (!(b[off] & 0x80)) return { n: b[off], sz: 1 };
  const c = b[off] & 0x7f; let n = 0;
  for (let i = 1; i <= c; i++) n = (n << 8) | b[off + i];
  return { n, sz: 1 + c };
}

function intBuf(v) {
  v = Math.round(v);
  if (v >= -128 && v <= 127) return Buffer.from([v & 0xff]);
  if (v >= -32768 && v <= 32767) return Buffer.from([(v >> 8) & 0xff, v & 0xff]);
  return Buffer.from([(v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
}

// ─── MMS PDU builders ─────────────────────────────────────────────────────────

function mmsData(type, value) {
  const t = (type || 'float').toLowerCase();
  if (t === 'boolean')     return tlv(0x83, Buffer.from([value ? 0xff : 0x00]));
  if (t === 'integer')     return tlv(0x85, intBuf(parseInt(value) || 0));
  if (t === 'unsigned')    return tlv(0x86, intBuf(parseInt(value) || 0));
  if (t === 'visiblestring') return tlv(0x9e, Buffer.from(String(value || '')));
  // default: float32
  const b = Buffer.allocUnsafe(5);
  b[0] = 8; b.writeFloatBE(parseFloat(value) || 0, 1);
  return tlv(0x8a, b);
}

// MMS Initiate-ResponsePDU [9] IMPLICIT SEQUENCE
function buildInitiateResp() {
  const svcs = Buffer.from([0x03, 0xf1, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  return tlv(0xa9,
    tlv(0x80, Buffer.from([0xfd, 0xe8])),  // localDetailCalling = 65000
    tlv(0x81, Buffer.from([0x00, 0x05])),  // maxServOutCalling = 5
    tlv(0x82, Buffer.from([0x00, 0x05])),  // maxServOutCalled = 5
    tlv(0xa4,
      tlv(0x80, Buffer.from([0x01])),
      tlv(0x81, Buffer.from([0x00])),
      tlv(0x82, svcs),
    ),
  );
}

// MMS ConfirmedResponsePDU [1] with GetNameList
function buildGetNameListResp(invokeId, names) {
  return tlv(0xa1,
    tlv(0x02, intBuf(invokeId)),
    tlv(0xa1,
      tlv(0xa0, Buffer.concat(names.map(n => tlv(0x1a, Buffer.from(n))))),
      tlv(0x81, Buffer.from([0x00])), // moreFollows = FALSE
    ),
  );
}

function buildReadResp(invokeId, results) {
  return tlv(0xa1,
    tlv(0x02, intBuf(invokeId)),
    tlv(0xa4,
      tlv(0xa0, Buffer.concat(results.map(r =>
        r.error !== undefined
          ? tlv(0xa1, tlv(0x85, intBuf(r.error)))
          : tlv(0xa0, mmsData(r.type, r.value))
      ))),
    ),
  );
}

function buildWriteResp(invokeId) {
  return tlv(0xa1,
    tlv(0x02, intBuf(invokeId)),
    tlv(0xa5, tlv(0xa0, Buffer.alloc(0))), // success
  );
}

function buildIdentifyResp(invokeId) {
  return tlv(0xa1,
    tlv(0x02, intBuf(invokeId)),
    tlv(0xa2,
      tlv(0x80, Buffer.from('AutomationStudio')),
      tlv(0x81, Buffer.from('IEC61850-Sim')),
      tlv(0x82, Buffer.from('1.0')),
    ),
  );
}

// ─── ISO stack wrappers ───────────────────────────────────────────────────────

function wrapTpkt(payload) {
  const len = payload.length + 4;
  return Buffer.concat([Buffer.from([0x03, 0x00, (len >> 8) & 0xff, len & 0xff]), payload]);
}

function wrapCotpDt(payload) {
  return Buffer.concat([Buffer.from([0x02, 0xf0, 0x80]), payload]);
}

// Wrap MMS PDU for data exchange: Session DT + Presentation Fully-Encoded-Data
function wrapMmsResponse(mmsPdu) {
  const pres = tlv(0x61,
    tlv(0x30,
      Buffer.from([0x02, 0x01, 0x03]), // context-id = 3 (MMS)
      tlv(0xa0, mmsPdu),
    )
  );
  return Buffer.concat([Buffer.from([0x01, 0x00]), pres]); // Session DT header
}

// MMS OID 1.0.9506.2.1
const MMS_OID = Buffer.from([0x28, 0xca, 0x22, 0x02, 0x01]);

// Build connection response: Session AC + ACSE AARE + MMS IR
function buildConnectResp(mmsInitResp) {
  const aare = tlv(0x61, // ACSE AARE [APPLICATION 1] CONSTRUCTED
    tlv(0xa1, tlv(0x06, MMS_OID)),                             // application-context-name [1]
    tlv(0xa2, tlv(0x02, Buffer.from([0x00]))),                 // result [2] = accepted
    tlv(0xa3, tlv(0xa1, tlv(0x02, Buffer.from([0x00])))),      // result-source-diagnostic [3]
    tlv(0xbe,                                                   // user-information [30] IMPLICIT
      tlv(0x28,                                                 // EXTERNAL [UNIVERSAL 8]
        Buffer.from([0x02, 0x01, 0x03]),                        // indirect-reference = 3 (MMS)
        tlv(0xa0, mmsInitResp),                                 // encoding: single-ASN1-type [0]
      )
    ),
  );
  const params = Buffer.concat([
    Buffer.from([0x13, 0x02, 0x00, 0x01]), // protocol version = 1
    Buffer.from([0x26, 0x02, 0x00, 0x00]), // session requirements = 0
  ]);
  // ISO 8327: Session AC SPDU length covers ALL parameter items including user-data PI (0xC1)
  const c1 = Buffer.concat([Buffer.from([0xc1]), encLen(aare.length), aare]);
  const spduContent = Buffer.concat([params, c1]);
  return Buffer.concat([
    Buffer.from([0x0e]),          // Session AC type
    encLen(spduContent.length),   // length covers params + C1 user-data block
    spduContent,
  ]);
}

// ─── MMS Connection handler ───────────────────────────────────────────────────

class MmsConn {
  constructor(socket, model) {
    this.socket = socket;
    this.model = model;
    this.buf = Buffer.alloc(0);
    this.state = 'IDLE';
    const remote = `${socket.remoteAddress}:${socket.remotePort}`;
    console.log('[mmsSim] New TCP connection from', remote);
    let firstData = true;
    socket.on('data', d => {
      if (firstData) {
        firstData = false;
        console.log('[mmsSim] First bytes from', remote, '(len=' + d.length + '):', d.slice(0, 32).toString('hex'));
      }
      this.buf = Buffer.concat([this.buf, d]); this._drain();
    });
    socket.on('error', (err) => { console.log('[mmsSim] Socket error from', remote, ':', err.message); });
    socket.on('close', () => { console.log('[mmsSim] Socket closed from', remote, '(state was', this.state + ')'); });
  }

  _drain() {
    while (this.buf.length >= 4) {
      if (this.buf[0] !== 0x03 || this.buf[1] !== 0x00) { this.socket.destroy(); return; }
      const len = (this.buf[2] << 8) | this.buf[3];
      if (this.buf.length < len) return;
      const pkt = this.buf.slice(0, len);
      this.buf = this.buf.slice(len);
      this._handleTpkt(pkt.slice(4));
    }
  }

  _handleTpkt(cotp) {
    if (cotp.length < 2) return;
    const type = cotp[1];
    if (type === 0xe0) { // COTP CR
      console.log('[mmsSim] COTP CR received, hex:', cotp.toString('hex'));
      const srcRef = cotp.length >= 6 ? (cotp[4] << 8) | cotp[5] : 1;
      // Parse CR parameters: c0=TPDU-size, c1=called-TSAP, c2=calling-TSAP
      let calledTsap = null, tpduSize = Buffer.from([0x0a]);
      let poff = 7; // LI(1)+type(1)+dst(2)+src(2)+class(1)
      while (poff + 1 < cotp.length) {
        const pid = cotp[poff++], plen = cotp[poff++];
        const pval = cotp.slice(poff, poff + plen); poff += plen;
        if (pid === 0xc1) calledTsap = pval;
        if (pid === 0xc0) tpduSize = pval;
      }
      // CC: echo called-TSAP (c1) and TPDU-size (c0) so TMW/Ignition validates correctly
      const ccFixed = Buffer.from([0xd0, (srcRef >> 8) & 0xff, srcRef & 0xff, 0x00, 0x01, 0x00]);
      const params = [Buffer.from([0xc0, tpduSize.length, ...tpduSize])];
      if (calledTsap) params.push(Buffer.from([0xc1, calledTsap.length, ...calledTsap]));
      const ccBody = Buffer.concat([ccFixed, ...params]);
      const cc = Buffer.concat([Buffer.from([ccBody.length]), ccBody]);
      console.log('[mmsSim] Sending COTP CC, hex:', cc.toString('hex'));
      this.socket.write(wrapTpkt(cc));
      this.state = 'COTP_CONN';
    } else if (type === 0xf0) { // COTP DT
      const hlen = cotp[0] + 1;
      this._handleDt(cotp.slice(hlen));
    }
  }

  _handleDt(payload) {
    if (this.state === 'COTP_CONN') {
      // Session CN + ACSE AARQ + MMS Initiate-Request → respond
      console.log('[mmsSim] COTP DT in COTP_CONN state, payload hex:', payload.toString('hex'));
      const resp = buildConnectResp(buildInitiateResp());
      console.log('[mmsSim] Sending Session AC+AARE, hex:', resp.toString('hex'));
      this.socket.write(wrapTpkt(wrapCotpDt(resp)));
      this.state = 'CONN';
      return;
    }
    if (this.state !== 'CONN') return;

    console.log('[mmsSim] CONN DT received, len:', payload.length, 'hex:', payload.slice(0, 32).toString('hex'));

    // Skip Session DT header (01 00)
    let off = payload[0] === 0x01 && payload[1] === 0x00 ? 2 : 0;

    // Navigate presentation wrapper to find MMS PDU
    // Expected: 61 [L] 30 [L] 02 01 03 a0 [L] [MMS PDU]
    if (off < payload.length && payload[off] === 0x61) {
      off += 1; const { n, sz } = readLen(payload, off); off += sz;
      if (payload[off] === 0x30) {
        off += 1; const { n: n2, sz: sz2 } = readLen(payload, off); off += sz2;
      }
      if (payload[off] === 0x02) { // context-id
        off += 1; const { n: n3, sz: sz3 } = readLen(payload, off); off += sz3 + n3;
      }
      if (payload[off] === 0xa0) { // single-ASN1-type
        off += 1; const { sz: sz4 } = readLen(payload, off); off += sz4;
      }
    }

    console.log('[mmsSim] MMS PDU offset:', off, 'first bytes:', payload.slice(off, off + 8).toString('hex'));
    this._handleMms(payload.slice(off));
  }

  _handleMms(buf) {
    if (!buf || buf.length < 4 || buf[0] !== 0xa0) {
      console.log('[mmsSim] _handleMms: invalid/empty MMS PDU, buf[0]=', buf && buf.length ? '0x' + buf[0].toString(16) : 'null');
      return;
    }
    const { n, sz } = readLen(buf, 1);
    const inner = buf.slice(1 + sz, 1 + sz + n);
    if (inner[0] !== 0x02) {
      console.log('[mmsSim] _handleMms: expected invokeID tag 0x02, got 0x' + inner[0].toString(16));
      return;
    }

    const { n: idLen, sz: idSz } = readLen(inner, 1);
    let invokeId = 0;
    for (let i = 0; i < idLen; i++) invokeId = (invokeId << 8) | inner[1 + idSz + i];

    const svc = inner.slice(1 + idSz + idLen);
    if (!svc.length) return;

    const svcNames = { 0xa1: 'getNameList', 0xa2: 'identify', 0xa4: 'read', 0xa5: 'write' };
    console.log('[mmsSim] MMS request: invokeId=' + invokeId + ' service=0x' + svc[0].toString(16) + ' (' + (svcNames[svc[0]] || 'unknown') + ')');

    let resp;
    switch (svc[0]) {
      case 0xa1: resp = this._getNameList(invokeId, svc); break;
      case 0xa2: resp = buildIdentifyResp(invokeId); break;
      case 0xa4: resp = this._read(invokeId, svc); break;
      case 0xa5: resp = buildWriteResp(invokeId); break;
      default:
        console.log('[mmsSim] Unknown MMS service tag 0x' + svc[0].toString(16));
        return;
    }
    if (resp) {
      console.log('[mmsSim] Sending MMS response, service=0x' + svc[0].toString(16) + ' len=' + resp.length);
      this.socket.write(wrapTpkt(wrapCotpDt(wrapMmsResponse(resp))));
    }
  }

  _getNameList(invokeId, svc) {
    const { n, sz } = readLen(svc, 1);
    const req = svc.slice(1 + sz, 1 + sz + n);

    let objectClass = -1;
    let scopeType = 'vmd';
    let scopeDomain = '';
    let off = 0;

    while (off < req.length) {
      const tag = req[off];
      if (off + 1 >= req.length) break;
      const { n: len, sz: lsz } = readLen(req, off + 1);
      const val = req.slice(off + 1 + lsz, off + 1 + lsz + len);
      off += 1 + lsz + len;

      if (tag === 0xa0 && val.length >= 2) { // extendedObjectClass [0]
        objectClass = val[0] === 0x80 ? val[1] : -1;
      } else if (tag === 0xa1 && val.length >= 1) { // objectScope [1]
        if (val[0] === 0x80) scopeType = 'vmd';
        else if (val[0] === 0x81) { // domainSpecific [1] IMPLICIT VisibleString
          const { n: dn, sz: dsz } = readLen(val, 1);
          scopeDomain = val.slice(1 + dsz, 1 + dsz + dn).toString();
          scopeType = 'domain';
        } else if (val[0] === 0xa1) { // domainSpecific as constructed
          const { n: dn, sz: dsz } = readLen(val, 1);
          const inner = val.slice(1 + dsz, 1 + dsz + dn);
          if (inner[0] === 0x1a) {
            const { n: sn, sz: ssz } = readLen(inner, 1);
            scopeDomain = inner.slice(1 + ssz, 1 + ssz + sn).toString();
          }
          scopeType = 'domain';
        }
      }
    }

    let names = [];
    if (objectClass === 9 || (objectClass === -1 && scopeType === 'vmd')) {
      names = [...new Set(Object.keys(this.model).map(k => k.split('/')[0]).filter(Boolean))];
    } else {
      if (scopeType === 'domain' && scopeDomain) {
        const prefix = scopeDomain + '/';
        // Return full variable names (MMXU1.PhV.phsA.cVal.mag.f, …) so the
        // client can build the full hierarchy without extra round-trips.
        names = Object.keys(this.model)
          .filter(k => k.startsWith(prefix))
          .map(k => k.slice(prefix.length));
      } else {
        names = Object.keys(this.model);
      }
    }
    return buildGetNameListResp(invokeId, names);
  }

  _read(invokeId, svc) {
    const { n, sz } = readLen(svc, 1);
    const req = svc.slice(1 + sz);
    if (!req.length || req[0] !== 0xa0) return buildReadResp(invokeId, [{ error: 1 }]);

    const { n: ln, sz: lsz } = readLen(req, 1);
    const listBuf = req.slice(1 + lsz, 1 + lsz + ln);
    const results = [];
    let voff = 0;

    while (voff < listBuf.length) {
      const vtag = listBuf[voff];
      const { n: vlen, sz: vsz } = readLen(listBuf, voff + 1);
      const varContent = listBuf.slice(voff + 1 + vsz, voff + 1 + vsz + vlen);
      voff += 1 + vsz + vlen;

      let path = null;
      if (varContent[0] === 0xa0) { // name [0] ObjectName
        const { n: on, sz: osz } = readLen(varContent, 1);
        const ob = varContent.slice(1 + osz, 1 + osz + on);

        if (ob[0] === 0xa1) { // domain-specific [1]
          const { n: dan, sz: dasz } = readLen(ob, 1);
          const da = ob.slice(1 + dasz, 1 + dasz + dan);
          let daoff = 0;
          if (da[daoff] === 0x1a) {
            const { n: dn, sz: dsz } = readLen(da, 1);
            const domainId = da.slice(1 + dsz, 1 + dsz + dn).toString();
            daoff = 1 + dsz + dn;
            if (da[daoff] === 0x1a) {
              const { n: idn, sz: idsz } = readLen(da, daoff + 1);
              const itemId = da.slice(daoff + 1 + idsz, daoff + 1 + idsz + idn).toString();
              path = `${domainId}/${itemId}`;
            }
          }
        } else if (ob[0] === 0x80) { // vmd-specific [0]
          const { n: vn, sz: vs } = readLen(ob, 1);
          path = ob.slice(1 + vs, 1 + vs + vn).toString();
        }
      }

      if (path && this.model[path]) {
        results.push({ type: this.model[path].type, value: this.model[path].value });
      } else {
        results.push({ error: 2 });
      }
    }

    return buildReadResp(invokeId, results.length ? results : [{ error: 1 }]);
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

class MmsServer {
  constructor(model) {
    this.model = model; // { [path]: { type, value } }
    this.server = null;
    this.conns = new Set();
  }

  start(port) {
    return new Promise((resolve, reject) => {
      this.server = net.createServer(s => {
        const c = new MmsConn(s, this.model);
        this.conns.add(c);
        s.on('close', () => this.conns.delete(c));
      });
      this.server.once('error', reject);
      this.server.listen(port, '0.0.0.0', resolve);
    });
  }

  stop() {
    return new Promise(resolve => {
      for (const c of this.conns) c.socket.destroy();
      this.conns.clear();
      if (this.server) this.server.close(() => resolve());
      else resolve();
    });
  }

  setValue(path, value) {
    if (this.model[path]) this.model[path].value = value;
  }
}

module.exports = { MmsServer };
